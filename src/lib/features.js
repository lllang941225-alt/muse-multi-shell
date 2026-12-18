'use strict';
// Pure v1.3 helpers (no Electron dependency, unit-testable):
// groups, search/sort, reset countdown, snippet library, latency text.

const SORT_MODES = ['manual', 'recent', 'name'];
const FONT_SIZES = ['small', 'medium', 'large'];

function sanitizeGroups(groups) {
  if (!Array.isArray(groups)) return [];
  const seen = new Set();
  const out = [];
  for (const g of groups) {
    if (!g || typeof g.id !== 'string' || !g.id || seen.has(g.id)) continue;
    seen.add(g.id);
    out.push({
      id: g.id,
      name: String(g.name || '未命名分组').slice(0, 40) || '未命名分组',
      collapsed: !!g.collapsed,
    });
  }
  return out;
}

function newGroup(name) {
  return {
    id: 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    name: String(name || '新分组').slice(0, 40) || '新分组',
    collapsed: false,
  };
}

// Accounts whose groupId no longer exists fall back to ungrouped.
function groupAccounts(accounts, groups) {
  const valid = new Set(sanitizeGroups(groups).map((g) => g.id));
  const byGroup = new Map();
  const ungrouped = [];
  for (const a of accounts || []) {
    if (a.groupId && valid.has(a.groupId)) {
      if (!byGroup.has(a.groupId)) byGroup.set(a.groupId, []);
      byGroup.get(a.groupId).push(a);
    } else {
      ungrouped.push(a);
    }
  }
  return { ungrouped, byGroup };
}

function searchAccounts(accounts, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return (accounts || []).slice();
  return (accounts || []).filter((a) =>
    String(a.name || '').toLowerCase().includes(q));
}

function sortAccounts(accounts, mode) {
  const list = (accounts || []).slice();
  if (mode === 'recent') {
    list.sort((x, y) => (y.lastUsedAt || 0) - (x.lastUsedAt || 0));
  } else if (mode === 'name') {
    list.sort((x, y) =>
      String(x.name || '').localeCompare(String(y.name || ''), 'zh-Hans-CN'));
  }
  return list; // manual: original order
}

// Reset countdown. resetAt: ISO string / epoch ms / null.
// Returns { state:'none'|'pending'|'due', text, msLeft }
function resetCountdown(resetAt, now) {
  if (!resetAt) return { state: 'none', text: '', msLeft: null };
  const target = typeof resetAt === 'number' ? resetAt : Date.parse(resetAt);
  if (!Number.isFinite(target)) return { state: 'none', text: '', msLeft: null };
  const msLeft = target - (now || Date.now());
  if (msLeft <= 0) return { state: 'due', text: '重置时间已到', msLeft };
  const mins = Math.ceil(msLeft / 60000);
  let text;
  if (mins < 60) text = `重置还有 ${mins} 分钟`;
  else if (mins < 60 * 24) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    text = m ? `重置还有 ${h} 小时 ${m} 分` : `重置还有 ${h} 小时`;
  } else {
    const d = Math.floor(mins / (60 * 24));
    const h = Math.floor((mins % (60 * 24)) / 60);
    text = h ? `重置还有 ${d} 天 ${h} 小时` : `重置还有 ${d} 天`;
  }
  return { state: 'pending', text, msLeft };
}

function sanitizeSnippets(snippets) {
  if (!Array.isArray(snippets)) return [];
  const out = [];
  for (const s of snippets) {
    if (!s || typeof s.content !== 'string' || !s.content.trim()) continue;
    out.push({
      id: typeof s.id === 'string' && s.id
        ? s.id
        : 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      name: String(s.name || '未命名指令').slice(0, 60) || '未命名指令',
      content: s.content.slice(0, 20000),
    });
  }
  return out;
}

function formatLatency(ms) {
  if (ms === null || ms === undefined) return '';
  if (!Number.isFinite(ms) || ms < 0) return '超时';
  return `${Math.round(ms)}ms`;
}

function formatLastActive(ts, now) {
  if (!ts) return '—';
  const diff = (now || Date.now()) - ts;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

// Score avatar <img> candidates collected from the page chrome
// (header/nav/aside/fixed edge bars only — the collector never sends
// message-list images). v1.3.3: strict. Hard rejects for non-avatar
// imagery (file/document/calendar/attachment/icon...), and a candidate
// needs at least TWO independent positive signals to be accepted —
// better to keep the colour-block initial than grab a wrong image.
// Candidate: {src,width,height,x,y,viewportW,viewportH,alt,className,
// ariaLabel,parentLabel,context,inMain,radiusRatio}
const AVATAR_NEGATIVE = /file|document|calendar|attachment|attach|icon|logo|emoji|sticker|banner|cover|folder|upload|download|markdown|\.md\b|pdf|image-preview|thumbnail|media-card/i;
const AVATAR_KEYWORD = /avatar|profile|头像|个人资料/i;
const AVATAR_PARENT = /avatar|profile|account|settings|账号|账户|个人|设置|菜单|menu/i;

function scoreAvatarCandidate(c) {
  if (!c || typeof c.src !== 'string') return -1;
  const src = c.src.trim();
  if (!src) return -1;
  // Bitmap only: no SVG icons, no exotic schemes.
  if (/^data:image\/svg/i.test(src) || /\.svg(\?|#|$)/i.test(src)) return -1;
  if (!/^https?:\/\//i.test(src) && !/^data:image\/(png|jpe?g|webp|gif);/i.test(src)) return -1;
  // Zone gate: page chrome only, never the conversation area.
  if (c.inMain) return -1;
  if (!['nav', 'header', 'sidebar', 'chrome'].includes(c.context)) return -1;
  const w = c.width || 0;
  const h = c.height || 0;
  if (w < 20 || h < 20 || w > 96 || h > 96) return -1;
  const ratio = w / h;
  if (ratio < 0.8 || ratio > 1.25) return -1;
  const hay = `${c.alt || ''} ${c.className || ''} ${c.ariaLabel || ''} ${src}`;
  if (AVATAR_NEGATIVE.test(hay)) return -1;

  let score = 20; // chrome zone (gate, weak signal)
  let signals = 1;
  if (AVATAR_KEYWORD.test(hay)) { score += 40; signals += 1; }
  if ((c.radiusRatio || 0) >= 0.4) { score += 30; signals += 1; } // circular crop
  const vw = c.viewportW || 0;
  const vh = c.viewportH || 0;
  const x = c.x || 0;
  const y = c.y || 0;
  const corner =
    (y < 100 && vw && x > vw - 260) ||          // top-right account area
    (x < 340 && vh && y > vh - 180) ||          // bottom-left sidebar account
    (y < 100 && x < 340);                        // top-left of sidebar/header
  if (corner) { score += 25; signals += 1; }
  if (AVATAR_PARENT.test(String(c.parentLabel || ''))) { score += 30; signals += 1; }
  if (w >= 24 && w <= 64) score += 10;
  if (Math.abs(ratio - 1) < 0.1) score += 5;
  if (signals < 2 || score < 50) return -1;
  return score;
}

function pickAvatarCandidate(candidates) {
  let best = null;
  let bestScore = 0;
  for (const c of candidates || []) {
    const s = scoreAvatarCandidate(c);
    if (s > bestScore) { bestScore = s; best = c; }
  }
  return best;
}

module.exports = {
  SORT_MODES, FONT_SIZES,
  sanitizeGroups, newGroup, groupAccounts,
  searchAccounts, sortAccounts,
  resetCountdown, sanitizeSnippets,
  formatLatency, formatLastActive,
  scoreAvatarCandidate, pickAvatarCandidate,
};
