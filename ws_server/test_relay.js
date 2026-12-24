const assert = require("assert");
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { WebSocket } = require("ws");

// Run relay in --auth none mode for unit tests
process.env.RELAY_AUTH = "none";
const {
  httpServer,
  wss,
  AUTH_MODE,
  MAX_PAYLOAD_BYTES,
  MAX_PACKET_PAYLOAD_BYTES,
  MAX_PACKET_BASE64_LENGTH,
  RATE_LIMIT_MAX_MESSAGES,
  MAX_BUFFERED_AMOUNT,
  resolveDefaultHost,
} = require("./ws_relay_server");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function spawnRelay(env = {}, args = []) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, "ws_relay_server.js"), ...args], {
    env: {
      PATH: process.env.PATH,
      HOST: "127.0.0.1",
      PORT: String(port),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const onData = (chunk) => {
      output += String(chunk);
      if (output.includes("[relay] auth:")) resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => reject(new Error(`relay exited (${code}): ${output}`)));
  });
  return { child, port };
}

function requestHttp(port, reqPath, method = "GET", headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: reqPath, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function parseZipEntries(buf) {
  const entries = [];
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const data = buf.subarray(dataStart, dataStart + compSize);
    entries.push({ name, data });
    offset = dataStart + compSize;
  }
  return entries;
}

function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const queue = [];
    const waiters = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (waiters.length > 0) {
        waiters.shift()(msg);
      } else {
        queue.push(msg);
      }
    });
    ws.nextMsg = (timeoutMs = 3000) => {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error("Timed out waiting for WS message")), timeoutMs);
        waiters.push((msg) => {
          clearTimeout(timer);
          res(msg);
        });
      });
    };
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

async function run() {
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;
  let passed = 0;

  try {
    // 1. maxPayload, packet limits, default loopback host & auth mode configured
    assert.strictEqual(AUTH_MODE, "none");
    assert(MAX_PAYLOAD_BYTES >= 1024 * 1024);
    assert.strictEqual(wss.options.maxPayload, MAX_PAYLOAD_BYTES);
    assert(MAX_PACKET_PAYLOAD_BYTES >= 64 * 1024);
    assert(MAX_PACKET_BASE64_LENGTH > MAX_PACKET_PAYLOAD_BYTES);
    assert(RATE_LIMIT_MAX_MESSAGES >= 10);
    assert(MAX_BUFFERED_AMOUNT >= 256 * 1024);
    assert.strictEqual(resolveDefaultHost("none", ""), "127.0.0.1");
    assert.strictEqual(resolveDefaultHost("none", "0.0.0.0"), "0.0.0.0");
    assert.strictEqual(resolveDefaultHost("backend", ""), "0.0.0.0");
    passed++;

    // 2. /errors forbidden without RELAY_ADMIN_TOKEN
    delete process.env.RELAY_ADMIN_TOKEN;
    assert.strictEqual((await requestHttp(port, "/errors", "GET")).status, 403);
    assert.strictEqual((await requestHttp(port, "/errors", "DELETE")).status, 403);
    passed++;

    // 3. /errors and detailed /health allowed only with valid RELAY_ADMIN_TOKEN
    process.env.RELAY_ADMIN_TOKEN = "super-secret-test-token";
    assert.strictEqual(
      (await requestHttp(port, "/errors", "GET", { "x-relay-admin-token": "wrong" })).status,
      403
    );
    assert.strictEqual(
      (await requestHttp(port, "/errors", "GET", { "x-relay-admin-token": "super-secret-test-token" })).status,
      200
    );
    passed++;

    // 4. WebSocket room join, host role assignment, isolation, and /health privacy
    const hostA = await connectWs(port);
    const clientA = await connectWs(port);
    const hostB = await connectWs(port);

    hostA.send(JSON.stringify({ type: "join_room", room: "secret-room-alpha", role: "client", peer_name: "Alice" }));
    const wHostA = await hostA.nextMsg();
    assert.strictEqual(wHostA.type, "welcome");
    assert.strictEqual(wHostA.role, "host");
    assert.strictEqual(wHostA.auth, "none");

    clientA.send(JSON.stringify({ type: "join_room", room: "secret-room-alpha", role: "client", peer_name: "Bob" }));
    const wClientA = await clientA.nextMsg();
    assert.strictEqual(wClientA.type, "welcome");
    assert.strictEqual(wClientA.role, "client");
    const peerConnHostA = await hostA.nextMsg();
    assert.strictEqual(peerConnHostA.type, "peer_connected");

    hostB.send(JSON.stringify({ type: "join_room", room: "other-room-beta", role: "client", peer_name: "Eve" }));
    const wHostB = await hostB.nextMsg();
    assert.strictEqual(wHostB.type, "welcome");

    // Public /health must NOT leak room names or peer names
    const healthPublic = await requestHttp(port, "/health");
    assert.strictEqual(healthPublic.status, 200);
    const healthJson = JSON.parse(healthPublic.body.toString("utf8"));
    assert.strictEqual(healthJson.ok, true);
    assert.strictEqual(healthJson.rooms, 2);
    assert.strictEqual(healthJson.auth, "none");
    assert.strictEqual(healthJson.roomList, undefined);
    assert(!healthPublic.body.toString("utf8").includes("secret-room-alpha"));

    // Admin /health DOES include roomList when RELAY_ADMIN_TOKEN is provided
    const healthAdmin = await requestHttp(port, "/health", "GET", {
      "x-relay-admin-token": "super-secret-test-token",
    });
    const healthAdminJson = JSON.parse(healthAdmin.body.toString("utf8"));
    assert(Array.isArray(healthAdminJson.roomList));
    assert.strictEqual(healthAdminJson.roomList.length, 2);
    delete process.env.RELAY_ADMIN_TOKEN;
    passed++;

    // Packet relay stays isolated to room alpha
    const payloadB64 = Buffer.from("hello-godot").toString("base64");
    hostA.send(JSON.stringify({ type: "packet", target: 0, payload: payloadB64 }));
    const relayed = await clientA.nextMsg();
    assert.strictEqual(relayed.type, "packet");
    assert.strictEqual(relayed.sender_id, wHostA.peer_id);
    assert.strictEqual(relayed.payload, payloadB64);

    let leaked = false;
    await new Promise((resolve) => {
      const onMsg = () => { leaked = true; };
      hostB.once("message", onMsg);
      setTimeout(() => {
        hostB.off("message", onMsg);
        resolve();
      }, 100);
    });
    assert.strictEqual(leaked, false, "Packet leaked across rooms!");

    hostA.close();
    clientA.close();
    hostB.close();
    passed++;

    // 5. Invite page & invalid room rejection
    const joinHtml = await requestHttp(port, "/join/demo-room");
    assert.strictEqual(joinHtml.status, 200);
    assert(joinHtml.body.toString("utf8").includes("/join/demo-room/project.zip"));
    assert.strictEqual((await requestHttp(port, "/join/ab")).status, 400);
    assert.strictEqual((await requestHttp(port, "/join/bad%20room")).status, 400);
    passed++;

    // 6. Invite project ZIP structure & Godot Import folder entries (addons/godot_with_u/)
    const zipRes = await requestHttp(port, "/join/demo-room/project.zip");
    assert.strictEqual(zipRes.status, 200);
    assert.strictEqual(zipRes.headers["content-type"], "application/zip");
    const entries = parseZipEntries(zipRes.body);
    const names = entries.map((e) => e.name);

    assert(names.includes("addons/"), "ZIP missing addons/ dir entry");
    assert(names.includes("addons/godot_with_u/"), "ZIP missing plugin dir entry");
    assert(names.includes("addons/godot_with_u/actions/"), "ZIP missing actions/ dir entry");
    assert(names.includes("addons/godot_with_u/auth/"), "ZIP missing auth/ dir entry");
    assert(names.includes("project.godot"), "ZIP missing project.godot");
    assert(names.includes("addons/godot_with_u/plugin.cfg"), "ZIP missing plugin.cfg");
    assert(names.includes("addons/godot_with_u/godot_with_u.gd"), "ZIP missing godot_with_u.gd");

    const dirIdx = names.indexOf("addons/godot_with_u/actions/");
    const fileIdx = names.indexOf("addons/godot_with_u/actions/action_interceptor.gd");
    assert(dirIdx !== -1 && fileIdx !== -1 && dirIdx < fileIdx, "Dir entry must precede file entry");
    assert(!names.some((n) => n.includes("ws_server") || n.includes(".git") || n.includes("tests/")));

    const projEntry = entries.find((e) => e.name === "project.godot");
    const projText = projEntry.data.toString("utf8");
    assert(projText.includes('enabled=PackedStringArray("res://addons/godot_with_u/plugin.cfg")'));
    assert(projText.includes('room="demo-room"'));
    assert(projText.includes('server_url="ws://127.0.0.1:'));
    passed++;

    // 7. Standalone plugin ZIP
    const pluginZipRes = await requestHttp(port, "/plugin/godot_with_u.zip");
    assert.strictEqual(pluginZipRes.status, 200);
    const pluginNames = parseZipEntries(pluginZipRes.body).map((e) => e.name);
    assert(!pluginNames.includes("project.godot"));
    assert(pluginNames.includes("addons/godot_with_u/plugin.cfg"));
    passed++;

    // 8. Oversized packet payload rejected before fan-out
    const sender = await connectWs(port);
    const receiver = await connectWs(port);
    sender.send(JSON.stringify({ type: "join_room", room: "size-limit-room", role: "client", peer_name: "S" }));
    await sender.nextMsg();
    receiver.send(JSON.stringify({ type: "join_room", room: "size-limit-room", role: "client", peer_name: "R" }));
    await receiver.nextMsg();
    await sender.nextMsg(); // peer_connected
    const oversized = "A".repeat(MAX_PACKET_BASE64_LENGTH + 16);
    sender.send(JSON.stringify({ type: "packet", target: 0, payload: oversized }));
    const tooLargeErr = await sender.nextMsg();
    assert.strictEqual(tooLargeErr.type, "error");
    assert.strictEqual(tooLargeErr.code, "payload_too_large");
    sender.close();
    receiver.close();
    passed++;

    // 9. Concurrent join_room race across async authorization stays isolated to one room
    const delayedBackend = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/me") {
        setTimeout(() => {
          res.end(JSON.stringify({ user: { id: "u-race", email: "race@test.local", name: "Racer" } }));
        }, 80);
        return;
      }
      if (req.url === "/api/projects") {
        res.end(JSON.stringify({
          projects: [{ id: "race-room-a", name: "A" }, { id: "race-room-b", name: "B" }],
          sharedProjects: [],
        }));
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
    await new Promise((resolve) => delayedBackend.listen(0, "127.0.0.1", resolve));
    const backendUrl = `http://127.0.0.1:${delayedBackend.address().port}`;
    const raceRelay = await spawnRelay({
      RELAY_AUTH: "backend",
      BACKEND_BASE_URL: backendUrl,
      WS_RATE_LIMIT_MAX_MESSAGES: "12",
      WS_RATE_LIMIT_WINDOW_MS: "1000",
    });
    try {
      const racer = await connectWs(raceRelay.port);
      const bystander = await connectWs(raceRelay.port);
      bystander.send(JSON.stringify({ type: "join_room", room: "race-room-b", auth_token: "tok" }));
      const wBystander = await bystander.nextMsg();
      assert.strictEqual(wBystander.type, "welcome");

      // Fire two concurrent join_room messages before the first async auth resolves
      racer.send(JSON.stringify({ type: "join_room", room: "race-room-a", auth_token: "tok" }));
      racer.send(JSON.stringify({ type: "join_room", room: "race-room-b", auth_token: "tok" }));
      const m1 = await racer.nextMsg();
      const m2 = await racer.nextMsg();
      const types = [m1, m2];
      assert(types.some((m) => m.type === "error" && m.code === "join_in_progress"));
      const welcome = types.find((m) => m.type === "welcome");
      assert(welcome && welcome.room === "race-room-a");

      // Verify racer is NOT subscribed to race-room-b
      bystander.send(JSON.stringify({ type: "packet", target: 0, payload: Buffer.from("secret-b").toString("base64") }));
      let leakedCrossRoom = false;
      await new Promise((resolve) => {
        const onMsg = () => { leakedCrossRoom = true; };
        racer.once("message", onMsg);
        setTimeout(() => {
          racer.off("message", onMsg);
          resolve();
        }, 120);
      });
      assert.strictEqual(leakedCrossRoom, false, "Concurrent join leaked socket into second room!");
      passed++;

      // 10. Rate limiting blocks excessive message floods
      let gotRateLimited = false;
      for (let i = 0; i < 20; i += 1) {
        racer.send(JSON.stringify({ type: "ping" }));
      }
      for (let i = 0; i < 20; i += 1) {
        try {
          const msg = await racer.nextMsg(250);
          if (msg.type === "error" && msg.code === "rate_limited") {
            gotRateLimited = true;
            break;
          }
        } catch {
          break;
        }
      }
      assert.strictEqual(gotRateLimited, true, "Expected rate_limited error on message flood");
      racer.close();
      bystander.close();
      passed++;
    } finally {
      raceRelay.child.kill("SIGTERM");
      await new Promise((resolve) => delayedBackend.close(resolve));
    }


    // 11. Password auth mode rejects missing/wrong password and welcomes valid password
    const pwdRelay = await spawnRelay({ RELAY_AUTH: "password", RELAY_PASSWORD: "correct horse" });
    try {
      const noPwd = await connectWs(pwdRelay.port);
      noPwd.send(JSON.stringify({ type: "join_room", room: "pwd-room" }));
      const noPwdErr = await noPwd.nextMsg();
      assert.strictEqual(noPwdErr.code, "auth_required");
      noPwd.close();

      const badPwd = await connectWs(pwdRelay.port);
      badPwd.send(JSON.stringify({ type: "join_room", room: "pwd-room", auth_token: "wrong" }));
      const badPwdErr = await badPwd.nextMsg();
      assert.strictEqual(badPwdErr.code, "auth_invalid");
      badPwd.close();

      const okPwd = await connectWs(pwdRelay.port);
      okPwd.send(JSON.stringify({ type: "join_room", room: "pwd-room", auth_token: "correct horse" }));
      const okPwdWelcome = await okPwd.nextMsg();
      assert.strictEqual(okPwdWelcome.type, "welcome");
      assert.strictEqual(okPwdWelcome.auth, "password");
      okPwd.close();
      passed++;
    } finally {
      pwdRelay.child.kill("SIGTERM");
    }

    console.log(`ALL ${passed} relay tests passed.`);
  } finally {
    wss.close();
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

run().catch((err) => {
  console.error("Relay test failed:", err);
  process.exit(1);
});
