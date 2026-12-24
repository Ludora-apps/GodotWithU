// Zero-dependency ZIP writer (STORE mode) for Godot starter projects & plugin archives.
// Includes explicit MS-DOS directory entries before files so Godot's "Import Project"
// dialog extracts nested folders reliably.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Valid MS-DOS date (2026-01-01 00:00) so extractors do not reject zero timestamps.
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

/**
 * Build a ZIP Buffer from [{ name: "path/in/zip", data: Buffer }].
 * Directory entries are emitted explicitly before file entries.
 */
function makeZip(files) {
  const dirs = [];
  for (const file of files) {
    const parts = file.name.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dirName = parts.slice(0, i).join("/") + "/";
      if (!dirs.includes(dirName)) {
        dirs.push(dirName);
      }
    }
  }

  const entries = [
    ...dirs.map((d) => ({ name: d, data: Buffer.alloc(0), dir: true })),
    ...files.map((f) => ({ name: f.name, data: f.data, dir: false })),
  ];

  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = entry.data;
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);   // local file header signature
    local.writeUInt16LE(20, 4);           // version needed to extract
    local.writeUInt16LE(0x0800, 6);       // UTF-8 filename flag
    local.writeUInt16LE(0, 8);            // compression method: STORE
    local.writeUInt16LE(0, 10);           // mod time
    local.writeUInt16LE(DOS_DATE, 12);    // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central file header signature
    central.writeUInt16LE(20, 4);         // version made by
    central.writeUInt16LE(20, 6);         // version needed
    central.writeUInt16LE(0x0800, 8);     // UTF-8 filename flag
    central.writeUInt16LE(0, 10);         // STORE
    central.writeUInt16LE(0, 12);         // mod time
    central.writeUInt16LE(DOS_DATE, 14);  // mod date
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(entry.dir ? 0x10 : 0, 38); // MS-DOS directory attr
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += 30 + nameBuf.length + dataBuf.length;
  }

  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);       // end of central directory signature
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, end]);
}

module.exports = { makeZip, crc32 };
