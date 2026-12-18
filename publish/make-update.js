'use strict';
// Build the online-update package from ../src:
//   publish/dist/app-update.zip        (app code, store-method zip)
//   publish/dist/app-update.zip.sha256 (checksum the shell verifies)
// Run: node publish/make-update.js
// Then create a GitHub Release tagged v<version> and upload both files.

const fs = require('fs');
const path = require('path');
const { buildZip, collectDir } = require('../src/lib/zipstore');
const { sha256Hex } = require('../src/lib/update');

const root = path.join(__dirname, '..');
const srcDir = path.join(root, 'src');
const distDir = path.join(__dirname, 'dist');

const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'));
const { files, skipped } = collectDir(srcDir, srcDir);
const entries = files.filter((f) => !f.name.startsWith('node_modules/'));
if (skipped.length) {
  console.warn('警告：以下文件读不到，已跳过：', skipped);
}
if (!entries.some((f) => f.name === 'main.js')) {
  console.error('错误：src 里没有 main.js，路径不对');
  process.exit(1);
}

fs.mkdirSync(distDir, { recursive: true });
const zip = buildZip(entries);
const zipPath = path.join(distDir, 'app-update.zip');
fs.writeFileSync(zipPath, zip);
const sha = sha256Hex(zip);
fs.writeFileSync(zipPath + '.sha256', `${sha}  app-update.zip\n`, 'utf8');

console.log(`版本 v${pkg.version}，${entries.length} 个文件，${(zip.length / 1024).toFixed(0)} KB`);
console.log(`已生成：${zipPath}`);
console.log(`已生成：${zipPath}.sha256`);
console.log('');
console.log('发布步骤：');
console.log(`1. 在 GitHub 仓库新建 Release，标签填 v${pkg.version}（必须和 package.json 版本一致）`);
console.log('2. 上传 app-update.zip 和 app-update.zip.sha256 两个文件');
console.log('3. 发布。用户壳里点「检查更新」或等启动自动检查，即可在线升级');
console.log('（首次发布前：把 src/lib/update.js 里的 UPDATE_REPO 改成你的仓库，');
console.log(' 或让用户在设置 → 在线更新里填 owner/repo）');
