'use strict';
// Verify the nine UI themes in src/renderer/style.css define the exact
// same CSS variable set, and that every var(--x) used in the stylesheet
// is defined by the themes (runtime vars whitelisted).
// Run: node publish/check-themes.js  (exit 1 on mismatch)

const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'renderer', 'style.css'), 'utf8');

const RUNTIME_VARS = new Set(['--bg-dim', '--bg-custom-image']);
const THEMES = ['macos', 'darkpro', 'cream', 'swiss',
  'lavender', 'strawberry', 'matcha', 'honey', 'latte'];

function themeVars(name) {
  // Match the theme block: selector line containing data-ui-theme="name"
  // followed by { ... } with no nested braces.
  const re = new RegExp(
    `:root(?:\\[data-ui-theme="${name}"\\])[^,{]*\\{([^}]*)\\}`);
  const m = css.match(re);
  if (!m) return null;
  const vars = new Set();
  for (const v of m[1].matchAll(/(--[a-z0-9-]+)\s*:/g)) vars.add(v[1]);
  return vars;
}

let failed = false;
const sets = {};
for (const t of THEMES) {
  sets[t] = themeVars(t);
  if (!sets[t]) { console.error(`缺主题块: ${t}`); failed = true; }
}
if (!failed) {
  const base = new Set([...sets.macos].filter((v) => !RUNTIME_VARS.has(v)));
  for (const t of THEMES.slice(1)) {
    const missing = [...base].filter((v) => !sets[t].has(v));
    const extra = [...sets[t]].filter((v) => !base.has(v) && !RUNTIME_VARS.has(v));
    if (missing.length || extra.length) {
      failed = true;
      console.error(`${t}: 缺 ${missing.join(', ') || '-'}；多 ${extra.join(', ') || '-'}`);
    } else {
      console.log(`${t}: ${sets[t].size} 个变量，与 macos 一致`);
    }
  }
  console.log(`macos: ${base.size} 个主题变量（另有运行时变量 ${[...RUNTIME_VARS].join(', ')}）`);

  // Every var(--x) referenced anywhere must be theme- or runtime-defined.
  const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]));
  const undef = [...used].filter((v) => !base.has(v) && !RUNTIME_VARS.has(v));
  if (undef.length) {
    failed = true;
    console.error(`引用了未定义的变量: ${undef.join(', ')}`);
  } else {
    console.log(`全部 ${used.size} 个 var() 引用都有定义`);
  }
}
process.exit(failed ? 1 : 0);
