'use strict';
// Minimal ZIP writer/reader using the "store" (no compression) method.
// Enough for backup export/import without any third-party dependency.
// Format: local file headers + central directory + end record (no ZIP64;
// fine for account-data backups well under 4GB / 65535 files).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// files: [{ name: 'posix/style/path', data: Buffer }]
function buildZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x21, 12); // mod date (1980-01-01)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    chunks.push(local, nameBuf, f.data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); // central directory signature
    cen.writeUInt16LE(20, 4); // version made by
    cen.writeUInt16LE(20, 6); // version needed
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(f.data.length, 20);
    cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42); // local header offset
    central.push(cen, nameBuf);

    offset += 30 + nameBuf.length + f.data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

// Returns [{ name, data }] for store/deflate entries; throws otherwise.
function parseZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 30) {
    throw new Error('不是有效的备份文件（文件太小或已损坏）');
  }
  const files = [];
  let pos = 0;
  while (pos + 30 <= buf.length) {
    const sig = buf.readUInt32LE(pos);
    if (sig === 0x02014b50 || sig === 0x06054b50) break; // central dir / end
    if (sig !== 0x04034b50) throw new Error('不是有效的备份文件（zip 结构损坏）');
    const method = buf.readUInt16LE(pos + 8);
    const compSize = buf.readUInt32LE(pos + 18);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const name = buf.toString('utf8', pos + 30, pos + 30 + nameLen);
    const dataStart = pos + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw);
      } catch {
        throw new Error('zip 文件解压失败（已损坏）：' + name);
      }
    } else {
      throw new Error('zip 文件使用了不支持的压缩方式：' + name);
    }
    if (crc32(data) !== buf.readUInt32LE(pos + 14)) {
      throw new Error('zip 文件校验失败（CRC 不匹配）：' + name);
    }
    files.push({ name, data });
    pos = dataStart + compSize;
  }
  if (files.length === 0) throw new Error('不是有效的备份文件（没有可读条目）');
  return files;
}

// Collect files under dir (relative posix names), skipping unreadable ones.
function collectDir(dir, base) {
  const out = [];
  const skipped = [];
  const walk = (cur) => {
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      skipped.push(cur);
      return;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        try {
          out.push({
            name: path.relative(base, full).split(path.sep).join('/'),
            data: fs.readFileSync(full),
          });
        } catch {
          skipped.push(full);
        }
      }
    }
  };
  walk(dir);
  return { files: out, skipped };
}

module.exports = { crc32, buildZip, parseZip, collectDir };
