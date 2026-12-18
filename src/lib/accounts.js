'use strict';
// Pure account-list helpers (no Electron dependency, unit-testable).

const COLORS = [
  '#e63946', '#f4845f', '#f2cc8f', '#81b29a', '#2a9d8f',
  '#457b9d', '#6d6875', '#b5838d', '#e5989b', '#4361ee',
];

function newAccount(name, existingCount) {
  return {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    name: name || '新账号',
    color: COLORS[existingCount % COLORS.length],
    // 'direct' | 'proxy' (HTTP/SOCKS5 fields) | 'vless' (built-in node)
    proxyMode: 'direct',
    proxy: null, // { type: 'http'|'socks5', host, port, username, password }
    nodeLink: '', // vless:// share link (user's own node credential)
    nodeSummary: '', // parsed "host:port · tcp" for display
  };
}

// Effective connection mode, tolerant of pre-v1.1 accounts that only
// have the proxy field.
function accountMode(account) {
  if (!account) return 'direct';
  if (account.proxyMode === 'vless') return 'vless';
  if (account.proxyMode === 'proxy') return 'proxy';
  if (account.proxyMode === 'direct') return 'direct';
  return account.proxy && account.proxy.host ? 'proxy' : 'direct';
}

// Build the proxyRules string for Electron session.setProxy, or '' for direct.
function proxyRules(proxy) {
  if (!proxy || !proxy.host || !proxy.port) return '';
  const scheme = proxy.type === 'socks5' ? 'socks5' : 'http';
  return `${scheme}://${proxy.host}:${proxy.port}`;
}

function reorder(list, fromIndex, toIndex) {
  const copy = list.slice();
  if (fromIndex < 0 || fromIndex >= copy.length) return copy;
  const [item] = copy.splice(fromIndex, 1);
  const target = Math.max(0, Math.min(toIndex, copy.length));
  copy.splice(target, 0, item);
  return copy;
}

module.exports = { COLORS, newAccount, proxyRules, reorder, accountMode };
