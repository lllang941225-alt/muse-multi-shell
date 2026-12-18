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

// Score avatar <img> candidates collected from the page. Higher wins;
// <=0 means reject. Candidate: {src,width,height,naturalWidth,naturalHeight,
// x,y,alt,className,context} where context hints where it was found.
function scoreAvatarCandidate(c) {
  if (!c || typeof c.src !== 'string') return -1;
  const src = c.src.trim();
  if (!src || src.startsWith('data:image/svg')) return -1;
  if (!/^https?:\/\//i.test(src) && !src.startsWith('data:image/')) return -1;
  const w = c.width || 0;
  const h = c.height || 0;
  if (w < 18 || h < 18 || w > 160 || h > 160) return -1;
  const ratio = w / h;
  if (ratio < 0.6 || ratio > 1.7) return -1;
  let score = 10;
  const hay = `${c.alt || ''} ${c.className || ''} ${src}`.toLowerCase();
  if (/avatar|profile|user|account|头像/.test(hay)) score += 40;
  if (c.context === 'nav' || c.context === 'header' || c.context === 'sidebar') score += 25;
  if (c.context === 'button') score += 10;
  // Avatars usually sit near the top or left edge of the app shell.
  if ((c.y || 0) < 120) score += 10;
  if ((c.x || 0) < 320) score += 5;
  if (Math.abs(ratio - 1) < 0.15) score += 10;
  if (w >= 24 && w <= 72) score += 10;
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
