// Web invite endpoints for GodotWithU relay server (enabled in --auth none mode
// or when RELAY_ENABLE_INVITE_WEB=1):
//   GET /join/<room>              - invite HTML page with 3-step instructions
//   GET /join/<room>/project.zip  - ready-to-import Godot project ZIP with auto-join
//   GET /plugin/godot_with_u.zip  - standalone plugin archive

const fs = require("fs");
const path = require("path");
const { makeZip } = require("./zip");

const ROOM_RE = /^[A-Za-z0-9_-]{3,48}$/;
const EXCLUDED_DIRS = new Set([".git", "ws_server", "tests", "node_modules", ".godot"]);
const ALLOWED_PLUGIN_FILES = new Set(["plugin.cfg", "README.md", "LICENSE"]);

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeGodotString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function defaultAddonRoot() {
  const candidates = [
    path.resolve(__dirname, "..", "addons", "godot_with_u"),
    path.resolve(__dirname, "..", "engines", "godot", "addons", "commons", "godot_with_u"),
    path.resolve(__dirname, ".."),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "plugin.cfg"))) {
      return dir;
    }
  }
  return path.resolve(__dirname, "..");
}

function collectPluginFiles(rootDir = defaultAddonRoot()) {
  const out = [];

  function walk(currentDir, relPrefix) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) {
          continue;
        }
        walk(path.join(currentDir, entry.name), relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        if (!entry.name.endsWith(".gd") && !ALLOWED_PLUGIN_FILES.has(entry.name)) {
          continue;
        }
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        out.push({
          name: `addons/godot_with_u/${relPath}`,
          data: fs.readFileSync(path.join(currentDir, entry.name)),
        });
      }
    }
  }

  walk(rootDir, "");
  return out;
}

function resolvePublicWsUrl(request) {
  const configured = (process.env.PUBLIC_WS_URL || "").trim();
  if (configured) {
    return configured;
  }
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const isTls = forwardedProto === "https" || Boolean(request.socket && request.socket.encrypted);
  const hostHeader = String(request.headers.host || "127.0.0.1:7655").trim();
  const wsPath = (process.env.PUBLIC_WS_PATH || "").trim();
  return `${isTls ? "wss" : "ws"}://${hostHeader}${wsPath}`;
}

function buildProjectGodot(room, serverUrl) {
  const safeRoom = escapeGodotString(room);
  const safeUrl = escapeGodotString(serverUrl);
  return [
    "config_version=5",
    "",
    "[application]",
    "",
    `config/name="GodotWithU - ${safeRoom}"`,
    "",
    "[editor_plugins]",
    "",
    'enabled=PackedStringArray("res://addons/godot_with_u/plugin.cfg")',
    "",
    "[godot_with_u]",
    "",
    `room="${safeRoom}"`,
    `server_url="${safeUrl}"`,
    "",
  ].join("\n");
}

function buildProjectZip(room, serverUrl, pluginRoot) {
  const pluginFiles = collectPluginFiles(pluginRoot);
  return makeZip([
    { name: "project.godot", data: Buffer.from(buildProjectGodot(room, serverUrl), "utf8") },
    ...pluginFiles,
  ]);
}

function buildPluginZip(pluginRoot) {
  return makeZip(collectPluginFiles(pluginRoot));
}

function renderJoinPage(room, serverUrl) {
  const safeRoom = escapeHtml(room);
  const safeUrl = escapeHtml(serverUrl);
  const encodedRoom = encodeURIComponent(room);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Join GodotWithU room ${safeRoom}</title>
<style>
  :root { color-scheme: dark; --bg: #0b0e14; --panel: #121722; --line: #232b3b; --fg: #eef2f8; --muted: #9aa5b8; --accent: #58a6ff; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--fg); font: 16px/1.55 system-ui, -apple-system, Segoe UI, sans-serif; }
  .card { width: 100%; max-width: 500px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 30px; }
  h1 { margin: 0 0 8px; font-size: 24px; }
  .room { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 26px; font-weight: 700; color: var(--accent); margin: 12px 0 20px; word-break: break-all; }
  .btn { display: block; width: 100%; text-align: center; padding: 13px 18px; border-radius: 10px; background: var(--fg); color: #0b0e14; font-weight: 700; text-decoration: none; }
  .btn:hover { opacity: 0.92; }
  .sub { display: block; text-align: center; margin-top: 12px; color: var(--muted); font-size: 14px; text-decoration: none; }
  .sub:hover { color: var(--fg); }
  ol { margin: 22px 0 0; padding-left: 20px; color: var(--muted); }
  li { margin-bottom: 8px; }
  b { color: var(--fg); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; background: #1a2130; padding: 2px 6px; border-radius: 4px; color: var(--fg); }
  .meta { margin-top: 20px; font-size: 12px; color: var(--muted); word-break: break-all; }
</style>
</head>
<body>
  <main class="card">
    <h1>GodotWithU Invite</h1>
    <div class="room">${safeRoom}</div>
    <a class="btn" href="/join/${encodedRoom}/project.zip">Download ready-to-open Godot project (.zip)</a>
    <a class="sub" href="/plugin/godot_with_u.zip">Or download the plugin alone</a>
    <ol>
      <li><b>Download</b> the project ZIP above.</li>
      <li>Open Godot 4.4+, click <b>Import</b>, select the ZIP file and choose an empty folder.</li>
      <li>Open the imported project: <b>GodotWithU</b> connects to room <code>${safeRoom}</code> automatically and downloads the project files.</li>
    </ol>
    <div class="meta">Relay: <code>${safeUrl}</code></div>
  </main>
</body>
</html>`;
}

function handleWeb(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }
  const parsedUrl = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  const pathname = parsedUrl.pathname;

  if (pathname === "/plugin/godot_with_u.zip") {
    const zipBuf = buildPluginZip();
    response.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="godot_with_u.zip"',
      "Content-Length": String(zipBuf.length),
      "Cache-Control": "no-store",
    });
    response.end(request.method === "HEAD" ? undefined : zipBuf);
    return true;
  }

  const zipMatch = pathname.match(/^\/join\/([^/]+)\/project\.zip$/);
  if (zipMatch) {
    let room;
    try {
      room = decodeURIComponent(zipMatch[1]);
    } catch {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Invalid room name.\n");
      return true;
    }
    if (!ROOM_RE.test(room)) {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Invalid room name.\n");
      return true;
    }
    const wsUrl = resolvePublicWsUrl(request);
    const zipBuf = buildProjectZip(room, wsUrl);
    response.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="godot_with_u_${room}.zip"`,
      "Content-Length": String(zipBuf.length),
      "Cache-Control": "no-store",
    });
    response.end(request.method === "HEAD" ? undefined : zipBuf);
    return true;
  }

  const pageMatch = pathname.match(/^\/join\/([^/]+)\/?$/);
  if (pageMatch) {
    let room;
    try {
      room = decodeURIComponent(pageMatch[1]);
    } catch {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Invalid room name.\n");
      return true;
    }
    if (!ROOM_RE.test(room)) {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Invalid room name.\n");
      return true;
    }
    const wsUrl = resolvePublicWsUrl(request);
    const html = renderJoinPage(room, wsUrl);
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(request.method === "HEAD" ? undefined : html);
    return true;
  }

  return false;
}

module.exports = {
  ROOM_RE,
  handleWeb,
  defaultAddonRoot,
  collectPluginFiles,
  buildProjectGodot,
  buildProjectZip,
  buildPluginZip,
};
