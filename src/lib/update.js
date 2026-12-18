'use strict';
// Pure online-update logic (no Electron dependency, unit-testable).
// The update package is a zip of the app code directory (resources/app
// contents: main.js, package.json, renderer/, lib/, assets/) published
// as a GitHub Release asset named app-update.zip, with a companion
// app-update.zip.sha256 checksum file. User data lives in userData and
// is never touched by an update.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Default update source. The publisher changes this to their own
// GitHub repository ("owner/repo"); users can also override it in
// Settings. While it still contains the OWNER placeholder, update
// checks are skipped silently.
const UPDATE_REPO = 'lllang941225-alt/muse-multi-shell';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function isValidRepo(repo) {
  return typeof repo === 'string' && REPO_RE.test(repo.trim());
}

function isPlaceholderRepo(repo) {
  return !isValidRepo(repo) || repo.trim().startsWith('OWNER/');
}

// "v1.2.0" / "1.2" -> [1,2,0]; returns null when unparseable.
function parseVersion(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

// >0 when a is newer than b, <0 when older, 0 when equal/unparseable.
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// The .sha256 file may be a bare hex digest or sha256sum format
// ("<hex>  app-update.zip"). Returns true only on an exact match.
function verifySha256(buf, checksumText) {
  const m = String(checksumText || '').match(/[0-9a-fA-F]{64}/);
  if (!m) return false;
  const expected = Buffer.from(m[0].toLowerCase(), 'utf8');
  const actual = Buffer.from(sha256Hex(buf), 'utf8');
  return expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual);
}

// Extract update info from a GitHub "latest release" API response.
// Returns { ok:true, version, notes, zipUrl, shaUrl } or { ok:false, error }.
// Only https download URLs on github.com / *.githubusercontent.com pass.
function parseRelease(json, currentVersion) {
  if (!json || typeof json !== 'object') {
    return { ok: false, error: '更新服务器返回了无法识别的数据' };
  }
  const version = String(json.tag_name || '').replace(/^v/i, '');
  if (!parseVersion(version)) {
    return { ok: false, error: '最新发布没有有效的版本号标签' };
  }
  const assets = Array.isArray(json.assets) ? json.assets : [];
  const find = (name) => assets.find((a) => a && a.name === name);
  const zip = find('app-update.zip');
  const sha = find('app-update.zip.sha256');
  if (!zip || !sha) {
    return { ok: false, error: '最新发布缺少 app-update.zip 或校验文件' };
  }
  for (const asset of [zip, sha]) {
    let url;
    try { url = new URL(asset.browser_download_url); } catch {
      return { ok: false, error: '更新下载地址无效' };
    }
    const hostOk = url.hostname === 'github.com' ||
      url.hostname.endsWith('.githubusercontent.com');
    if (url.protocol !== 'https:' || !hostOk) {
      return { ok: false, error: '更新下载地址不是 GitHub 的 https 地址，已拒绝' };
    }
  }
  return {
    ok: true,
    version,
    hasUpdate: compareVersions(version, currentVersion) > 0,
    notes: String(json.body || '').slice(0, 2000),
    zipUrl: zip.browser_download_url,
    shaUrl: sha.browser_download_url,
    zipSize: Number(zip.size) || 0,
  };
}

// A zip entry is safe to write under the app dir only when it is a
// relative posix path with no drive letter, no backslashes, and no
// ".." segment.
function isSafeEntryName(name) {
  if (!name || typeof name !== 'string') return false;
  if (name.includes('\\') || name.includes('\0')) return false;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false;
  const parts = name.split('/');
  return parts.every((p) => p !== '..' && p !== '');
}

// Validate parsed zip entries as an app update for `expectedVersion`:
// safe paths only, must contain main.js + package.json, and the
// package.json version must match the release tag.
function validateUpdateEntries(entries, expectedVersion) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: false, error: '更新包是空的' };
  }
  for (const e of entries) {
    if (!isSafeEntryName(e.name)) {
      return { ok: false, error: `更新包含不安全的路径：${e.name}` };
    }
  }
  const names = new Set(entries.map((e) => e.name));
  if (!names.has('main.js') || !names.has('package.json')) {
    return { ok: false, error: '更新包缺少 main.js 或 package.json' };
  }
  let pkg;
  try {
    pkg = JSON.parse(entries.find((e) => e.name === 'package.json').data.toString('utf8'));
  } catch {
    return { ok: false, error: '更新包里的 package.json 无法解析' };
  }
  if (compareVersions(pkg.version, expectedVersion) !== 0) {
    return {
      ok: false,
      error: `更新包版本（${pkg.version}）与发布标签（${expectedVersion}）不一致`,
    };
  }
  return { ok: true };
}

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue; // dev-only, huge, not updated
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) copyDirSync(from, to);
    else if (e.isFile()) fs.copyFileSync(from, to);
  }
}

// Apply update entries over appDir: back the current code up to
// backupDir first, overwrite files, roll back from the backup on any
// failure. Returns { ok:true } or { ok:false, error }.
function applyUpdate(entries, appDir, backupDir) {
  // Caller validates version/shape first; re-check path safety here so
  // this function is safe to call on its own.
  for (const e of entries) {
    if (!isSafeEntryName(e.name)) {
      return { ok: false, error: `更新包含不安全的路径：${e.name}` };
    }
  }
  try {
    fs.rmSync(backupDir, { recursive: true, force: true });
    copyDirSync(appDir, backupDir);
  } catch (err) {
    return { ok: false, error: `备份当前版本失败，未更新：${err.message}` };
  }
  try {
    for (const e of entries) {
      const dest = path.join(appDir, ...e.name.split('/'));
      // Belt and braces on top of isSafeEntryName.
      const rel = path.relative(appDir, dest);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`不安全的路径：${e.name}`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, e.data);
    }
  } catch (err) {
    try { copyDirSync(backupDir, appDir); } catch { /* best effort */ }
    return { ok: false, error: `写入新版本失败，已回滚：${err.message}` };
  }
  return { ok: true };
}

module.exports = {
  UPDATE_REPO,
  isValidRepo,
  isPlaceholderRepo,
  parseVersion,
  compareVersions,
  sha256Hex,
  verifySha256,
  parseRelease,
  isSafeEntryName,
  validateUpdateEntries,
  applyUpdate,
};
