'use strict';
// Pure vless:// link parsing + xray config generation (no Electron
// dependency, unit-testable with plain node).

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const NETWORKS = ['tcp', 'ws', 'grpc', 'http', 'xhttp', 'kcp', 'quic'];
const SECURITIES = ['none', 'tls', 'reality'];

// Parse a vless:// share link.
// Returns { ok: true, node, summary } or { ok: false, error } (Chinese).
function parseVlessLink(link) {
  const raw = String(link || '').trim();
  if (!raw) return { ok: false, error: '请粘贴 vless:// 节点链接' };
  if (!/^vless:\/\//i.test(raw)) {
    return { ok: false, error: '链接必须以 vless:// 开头' };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: '链接格式不正确，解析失败' };
  }
  const uuid = decodeURIComponent(url.username || '');
  if (!UUID_RE.test(uuid)) {
    return { ok: false, error: '链接里的 UUID 不正确（应为 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx 格式）' };
  }
  const host = url.hostname;
  if (!host) return { ok: false, error: '链接里没有服务器地址' };
  const port = parseInt(url.port, 10);
  if (!port || port < 1 || port > 65535) {
    return { ok: false, error: '链接里没有有效端口' };
  }
  const q = url.searchParams;
  const get = (k) => (q.get(k) || '').trim();

  let network = (get('type') || get('network') || 'tcp').toLowerCase();
  if (network === 'raw') network = 'tcp'; // new xray name for plain TCP
  if (network === 'h2') network = 'http';
  if (!NETWORKS.includes(network)) {
    return { ok: false, error: `不支持的传输类型：${network}` };
  }
  const security = (get('security') || 'none').toLowerCase();
  if (!SECURITIES.includes(security)) {
    return { ok: false, error: `不支持的安全类型：${security}` };
  }
  const node = {
    uuid,
    host,
    port,
    encryption: get('encryption') || 'none',
    network,
    security,
    flow: get('flow'),
    sni: get('sni'),
    hostHeader: get('host'),
    path: get('path'),
    pbk: get('pbk'),
    sid: get('sid'),
    fp: get('fp'),
    alpn: get('alpn'),
    serviceName: get('serviceName'),
    headerType: (get('headerType') || 'none').toLowerCase(),
    remark: decodeURIComponent((url.hash || '').replace(/^#/, '')),
  };
  if (security === 'reality' && !node.pbk) {
    return { ok: false, error: 'Reality 节点链接缺少 pbk（公钥）参数' };
  }
  if (network === 'grpc' && !node.serviceName) node.serviceName = 'grpc';
  const summary =
    `${host}:${port} · ${network}` +
    (security !== 'none' ? ` · ${security}` : '') +
    (node.flow ? ` · ${node.flow}` : '');
  return { ok: true, node, summary };
}

// Build one xray VLESS outbound from a parsed node.
function vlessOutbound(tag, node) {
  const user = { id: node.uuid, encryption: node.encryption || 'none' };
  if (node.flow) user.flow = node.flow;
  const stream = { network: node.network, security: node.security };

  if (node.security === 'tls') {
    stream.tlsSettings = { serverName: node.sni || node.hostHeader || node.host };
    if (node.fp) stream.tlsSettings.fingerprint = node.fp;
    if (node.alpn) stream.tlsSettings.alpn = node.alpn.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (node.security === 'reality') {
    stream.realitySettings = {
      serverName: node.sni || node.host,
      publicKey: node.pbk,
      shortId: node.sid || '',
      fingerprint: node.fp || 'chrome',
    };
  }

  if (node.network === 'ws') {
    stream.wsSettings = { path: node.path || '/' };
    if (node.hostHeader) stream.wsSettings.host = node.hostHeader;
  } else if (node.network === 'grpc') {
    stream.grpcSettings = { serviceName: node.serviceName || 'grpc' };
  } else if (node.network === 'http') {
    stream.httpSettings = { path: node.path || '/' };
    if (node.hostHeader) stream.httpSettings.host = node.hostHeader.split(',').map((s) => s.trim());
  } else if (node.network === 'xhttp') {
    stream.xhttpSettings = { path: node.path || '/' };
    if (node.hostHeader) stream.xhttpSettings.host = node.hostHeader;
  } else if (node.network === 'tcp' && node.headerType === 'http') {
    stream.tcpSettings = {
      header: {
        type: 'http',
        request: {
          path: [node.path || '/'],
          headers: node.hostHeader ? { Host: [node.hostHeader] } : {},
        },
      },
    };
  }

  return {
    tag,
    protocol: 'vless',
    settings: { vnext: [{ address: node.host, port: node.port, users: [user] }] },
    streamSettings: stream,
  };
}

// Build a full xray config: one local SOCKS5 inbound per account, each
// routed to that account's own VLESS outbound (per-account exit IP,
// no failover to another account's node).
// entries: [{ id, port, node }]
function buildXrayConfig(entries) {
  const inbounds = [];
  const outbounds = [];
  const rules = [];
  for (const e of entries) {
    inbounds.push({
      tag: `in-${e.id}`,
      listen: '127.0.0.1',
      port: e.port,
      protocol: 'socks',
      settings: { auth: 'noauth', udp: true },
    });
    outbounds.push(vlessOutbound(`out-${e.id}`, e.node));
    rules.push({ type: 'field', inboundTag: [`in-${e.id}`], outboundTag: `out-${e.id}` });
  }
  return {
    log: { loglevel: 'warning' },
    inbounds,
    outbounds,
    routing: { domainStrategy: 'AsIs', rules },
  };
}

module.exports = { parseVlessLink, vlessOutbound, buildXrayConfig };
