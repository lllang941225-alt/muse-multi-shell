'use strict';
// Same-exit conflict detection + batch node import parsing.
// Pure logic (no Electron dependency, unit-testable).

const { accountMode } = require('./accounts');
const { parseVlessLink } = require('./vless');

// The exit identity of an account, or null for direct accounts
// (direct accounts share the machine network by design; not a conflict
// we warn about). VLESS: node host. Proxy: host:port.
function exitKey(account) {
  if (!account) return null;
  const mode = accountMode(account);
  if (mode === 'vless') {
    const parsed = parseVlessLink(account.nodeLink || '');
    return parsed.ok ? `vless:${parsed.node.host.toLowerCase()}` : null;
  }
  if (mode === 'proxy' && account.proxy && account.proxy.host) {
    return `proxy:${String(account.proxy.host).toLowerCase()}:${account.proxy.port}`;
  }
  return null;
}

// Accounts (other than excludeId) sharing the candidate's exit.
function findConflicts(accounts, candidate, excludeId) {
  const key = exitKey(candidate);
  if (!key) return [];
  return accounts.filter((a) => a.id !== excludeId && exitKey(a) === key);
}

// Ids of all accounts that share an exit with at least one other.
function sharedExitIds(accounts) {
  const byKey = new Map();
  for (const a of accounts) {
    const key = exitKey(a);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(a.id);
  }
  const shared = new Set();
  for (const ids of byKey.values()) {
    if (ids.length > 1) ids.forEach((id) => shared.add(id));
  }
  return shared;
}

// Pull every vless:// link out of arbitrary pasted text (one per line,
// or buried in share text). Trailing punctuation/CJK brackets trimmed.
function extractVlessLinks(text) {
  const matches = String(text || '').match(/vless:\/\/[^\s"'<>]+/gi) || [];
  return matches.map((m) => m.replace(/[，。；、）】》]+$/, ''));
}

// Default account name for an imported node: the link's #remark when
// present, else the last two host segments (e.g. "116.207").
function defaultNodeName(node) {
  const remark = (node.remark || '').trim();
  if (remark) return remark.slice(0, 40);
  const parts = String(node.host).split('.');
  return parts.length >= 2 ? parts.slice(-2).join('.') : node.host;
}

// Parse pasted text into batch-import preview items.
// Each: { link, ok, error, host, name, summary, conflictWith:[names] }
// Duplicates inside the paste itself are flagged as conflicts too.
function parseBatchImport(text, existingAccounts) {
  const links = extractVlessLinks(text);
  const seenHosts = new Map(); // host -> first item name in this batch
  return links.map((link) => {
    const parsed = parseVlessLink(link);
    if (!parsed.ok) {
      return { link, ok: false, error: parsed.error, host: '', name: '', summary: '', conflictWith: [] };
    }
    const name = defaultNodeName(parsed.node);
    const conflictWith = findConflicts(
      existingAccounts || [],
      { proxyMode: 'vless', nodeLink: link },
      null,
    ).map((a) => a.name);
    const hostKey = parsed.node.host.toLowerCase();
    if (seenHosts.has(hostKey)) conflictWith.push(`（本批的「${seenHosts.get(hostKey)}」）`);
    else seenHosts.set(hostKey, name);
    return {
      link,
      ok: true,
      error: '',
      host: parsed.node.host,
      name,
      summary: parsed.summary,
      conflictWith,
    };
  });
}

module.exports = {
  exitKey,
  findConflicts,
  sharedExitIds,
  extractVlessLinks,
  defaultNodeName,
  parseBatchImport,
};
