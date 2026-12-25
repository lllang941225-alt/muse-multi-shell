'use strict';
const COLORS = [
  '#e63946', '#f4845f', '#f2cc8f', '#81b29a', '#2a9d8f',
  '#457b9d', '#6d6875', '#b5838d', '#e5989b', '#4361ee',
];

let state = { accounts: [], activeId: null, splitId: null, locked: false, hasPassword: false };
const badges = new Set();
const sleeping = new Set();
const popped = new Set();
let overlayOpen = false;
let dismissedUpdateVersion = null; // v1.3.5: popup dismissed this run; remind next launch
let queuedUpdatePopup = null; // update found while another modal was open
let updatePopupVersion = null; // version shown in the open update popup, if any
let searchQuery = '';
const avatarCache = {}; // id -> {stamp, dataUrl}

const $ = (id) => document.getElementById(id);
const accountById = (id) => state.accounts.find((a) => a.id === id) || null;

// ---------- appearance (theme / background) ----------

const UI_THEMES = [
  ['macos', 'A · macOS 毛玻璃', '浅色毛玻璃侧边栏，软蓝强调'],
  ['darkpro', 'B · 深色专业', '深炭黑底，蓝紫渐变'],
  ['cream', 'C · 奶油橙', '暖奶油底，橙色强调，大圆角卡片'],
  ['swiss', 'D · 极简瑞士', '纯白底，细分隔线，红色强调，等宽数据字'],
  ['lavender', 'L · 薰衣草云朵', '淡紫粉彩，云朵大圆角，柔和梦幻'],
  ['strawberry', 'M · 草莓奶油', '象牙奶油底，草莓粉强调，烘焙甜感'],
  ['matcha', 'N · 抹茶奶油', '奶油白，抹茶绿强调，清新咖啡馆'],
  ['honey', 'O · 蜂蜜黄油', '暖奶油，蜂蜜琥珀黄，阳光感'],
  ['latte', 'P · 咖啡拿铁', '奶泡米，咖啡棕强调，温暖咖啡馆'],
];
const BG_PRESET_LABELS = [
  ['default', '默认'], ['ocean', '海蓝'], ['sunset', '晚霞'], ['forest', '森绿'],
  ['night', '暗夜'], ['white', '纯白'], ['black', '纯黑'], ['custom', '自定义'],
];
let bgImageCache = { stamp: null, dataUrl: null };

function applyAppearance() {
  const s = state.settings || {};
  document.documentElement.dataset.font = s.uiFontSize || 'medium';
  const sidebar = $('sidebar');
  if (sidebar) {
    const collapsed = !!s.sidebarCollapsed;
    sidebar.classList.toggle('collapsed', collapsed);
    const w = collapsed ? 68 : (s.sidebarWidth || 232);
    sidebar.style.width = w + 'px';
    sidebar.style.flexBasis = w + 'px';
    const handle = $('sidebar-resize');
    if (handle) handle.style.left = (w - 3) + 'px';
    const sortSel = $('account-sort');
    if (sortSel && sortSel.value !== (s.sortMode || 'manual')) {
      sortSel.value = s.sortMode || 'manual';
    }
  }
  const root = document.documentElement;
  // v1.3.1: nine UI themes; main migrates old light/dark users.
  root.dataset.uiTheme = UI_THEMES.some(([k]) => k === s.uiTheme)
    ? s.uiTheme : 'macos';
  root.style.setProperty('--bg-dim', String((s.bgDim || 0) / 100));
  const preset = s.bgPreset || 'default';
  if (preset !== 'custom') {
    root.dataset.bg = preset;
    return;
  }
  // Custom image: fetch once per stamp, fall back to default if missing
  // (e.g. settings restored from backup without the image file).
  if (bgImageCache.stamp === state.bgStamp) {
    if (bgImageCache.dataUrl) {
      root.style.setProperty('--bg-custom-image', `url("${bgImageCache.dataUrl}")`);
      root.dataset.bg = 'custom';
    } else {
      root.dataset.bg = 'default';
    }
    return;
  }
  root.dataset.bg = 'default';
  const stampAtFetch = state.bgStamp;
  window.shell.getBgImage().then((res) => {
    if (res && res.ok) {
      bgImageCache = { stamp: res.stamp, dataUrl: res.dataUrl };
      if ((state.settings || {}).bgPreset === 'custom') {
        root.style.setProperty('--bg-custom-image', `url("${res.dataUrl}")`);
        root.dataset.bg = 'custom';
      }
      const sw = document.querySelector('.bg-swatch[data-bg="custom"]');
      if (sw) sw.style.backgroundImage = `url("${res.dataUrl}")`;
    } else {
      bgImageCache = { stamp: stampAtFetch, dataUrl: null }; // don't refetch
    }
  }).catch(() => {
    bgImageCache = { stamp: stampAtFetch, dataUrl: null };
  });
}

// ---------- layout reporting (web views overlay the HTML) ----------

function reportLayout() {
  if (overlayOpen || state.locked) {
    window.shell.setLayout({ primary: null, secondary: null });
    return;
  }
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.x), y: Math.round(r.y),
      width: Math.round(r.width), height: Math.round(r.height),
    };
  };
  window.shell.setLayout({
    primary: state.activeId && !popped.has(state.activeId)
      ? rectOf($('body-primary')) : null,
    secondary: state.splitId && !popped.has(state.splitId)
      ? rectOf($('body-secondary')) : null,
  });
}
window.addEventListener('resize', reportLayout);

// ---------- rendering ----------

function expiryLabel(a) {
  const days = (state.loginExpiry || {})[a.id];
  if (days === null || days === undefined) return null;
  if (days < 0) return { text: '登录已过期，需重登', cls: 'expiry-bad' };
  if (days < 1) return { text: '登录剩不到 1 天', cls: 'expiry-bad' };
  if (days < 3) return { text: `登录剩 ${days} 天`, cls: 'expiry-warn' };
  return { text: `登录剩 ${days} 天`, cls: '' };
}

function resetLabel(a) {
  if (!a.resetAt) return null;
  const ms = Date.parse(a.resetAt) - Date.now();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return { text: '重置时间已到', cls: 'expiry-bad' };
  const mins = Math.ceil(ms / 60000);
  let text;
  if (mins < 60) text = `重置还有 ${mins} 分钟`;
  else if (mins < 1440) text = `重置还有 ${Math.floor(mins / 60)} 小时${mins % 60 ? ' ' + (mins % 60) + ' 分' : ''}`;
  else text = `重置还有 ${Math.floor(mins / 1440)} 天${Math.floor((mins % 1440) / 60) ? ' ' + Math.floor((mins % 1440) / 60) + ' 小时' : ''}`;
  return { text, cls: mins < 60 ? 'expiry-warn' : '' };
}

function avatarHtml(a) {
  const meta = (state.avatars || {})[a.id];
  const cached = avatarCache[a.id];
  if (meta && (!cached || cached.stamp !== meta.stamp)) {
    avatarCache[a.id] = { stamp: meta.stamp, dataUrl: cached ? cached.dataUrl : null };
    window.shell.getAvatarImage(a.id).then((res) => {
      if (res && res.ok) {
        avatarCache[a.id] = { stamp: res.stamp, dataUrl: res.dataUrl };
        renderAccounts();
      }
    }).catch(() => {});
  }
  const img = meta && avatarCache[a.id] && avatarCache[a.id].dataUrl
    ? `<img class="avatar-img" src="${avatarCache[a.id].dataUrl}" alt="">` : '';
  return `<div class="avatar" style="background:${a.color}">${img || escapeHtml(a.name.slice(0, 1))}
    ${badges.has(a.id) ? '<span class="badge"></span>' : ''}</div>`;
}

function visibleAccounts() {
  let list = state.accounts.slice();
  const q = searchQuery.trim().toLowerCase();
  if (q) list = list.filter((a) => a.name.toLowerCase().includes(q));
  const mode = (state.settings || {}).sortMode || 'manual';
  if (mode === 'recent') list.sort((x, y) => (y.lastUsedAt || 0) - (x.lastUsedAt || 0));
  else if (mode === 'name') list.sort((x, y) => x.name.localeCompare(y.name, 'zh-Hans-CN'));
  return list;
}

function accountEl(a) {
  const i = state.accounts.indexOf(a);
  const mode = (state.settings || {}).sortMode || 'manual';
  const el = document.createElement('div');
  el.className = 'account'
    + (a.id === state.activeId ? ' active' : '')
    + (sleeping.has(a.id) && a.id !== state.activeId ? ' sleeping' : '')
    + (badges.has(a.id) ? ' flash' : '');
  el.draggable = mode === 'manual' && !searchQuery;
  el.dataset.index = i;
  el.title = a.name;
  const shared = (state.sharedExit || []).includes(a.id);
  const expiry = expiryLabel(a);
  const reset = resetLabel(a);
  el.innerHTML = `
    ${avatarHtml(a)}
    <div class="account-meta">
      <div class="account-name">${escapeHtml(a.name)}${shared
        ? '<span class="warn-dot" title="与另一个账号共用同一出口，可能串 IP / 连坐">⚠</span>' : ''}</div>
      ${expiry ? `<div class="account-sub ${expiry.cls}">${escapeHtml(expiry.text)}</div>` : ''}
      ${reset ? `<div class="account-sub ${reset.cls}">⏰ ${escapeHtml(reset.text)}</div>` : ''}
    </div>
    ${i < 9 ? `<div class="account-key">⌃${i + 1}</div>` : ''}`;
  el.addEventListener('click', async () => {
    badges.delete(a.id);
    state = await window.shell.activateAccount(a.id);
    renderAll();
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showContextMenu(e.clientX, e.clientY, a);
  });
  el.addEventListener('dragstart', (e) => {
    el.classList.add('dragging');
    e.dataTransfer.setData('text/plain', String(i));
  });
  el.addEventListener('dragend', () => el.classList.remove('dragging'));
  el.addEventListener('dragover', (e) => e.preventDefault());
  el.addEventListener('drop', async (e) => {
    e.preventDefault();
    const from = parseInt(e.dataTransfer.getData('text/plain'), 10);
    if (!Number.isNaN(from) && from !== i) {
      state = await window.shell.reorderAccount(from, i);
      renderAll();
    }
  });
  return el;
}

function renderAccounts() {
  const list = $('account-list');
  list.innerHTML = '';
  const visible = visibleAccounts();
  const groups = (state.settings || {}).groups || [];
  const valid = new Set(groups.map((g) => g.id));
  const ungrouped = visible.filter((a) => !a.groupId || !valid.has(a.groupId));
  ungrouped.forEach((a) => list.appendChild(accountEl(a)));
  for (const g of groups) {
    const members = visible.filter((a) => a.groupId === g.id);
    if (!members.length && searchQuery) continue;
    const head = document.createElement('div');
    head.className = 'group-head';
    head.innerHTML = `<span>${g.collapsed ? '▸' : '▾'} ${escapeHtml(g.name)}</span>
      <span class="group-count">${members.length}</span>`;
    head.title = '点击折叠/展开，右键管理分组';
    head.addEventListener('click', async () => {
      const next = groups.map((x) => x.id === g.id ? { ...x, collapsed: !x.collapsed } : x);
      state = await window.shell.setGroups(next);
      renderAccounts();
    });
    head.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openGroupsModal();
    });
    list.appendChild(head);
    if (!g.collapsed) members.forEach((a) => list.appendChild(accountEl(a)));
  }
  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'account-sub';
    empty.style.padding = '10px';
    empty.textContent = searchQuery ? '没有匹配的账号' : '';
    list.appendChild(empty);
  }
}

function placeholderFor(id) {
  if (!id) {
    return `<div class="big">👋</div><div>还没有账号<br>点左侧「＋ 添加账号」，然后在官方页面登录即可<br>
      每个账号的登录态互相隔离，壳不碰你的密码</div>`;
  }
  if (popped.has(id)) {
    return `<div class="big">⧉</div><div>这个账号已在独立窗口打开<br>关掉那个窗口就会回到这里</div>`;
  }
  return '';
}

function renderMain() {
  $('btn-top').classList.toggle('on', !!(state.settings && state.settings.alwaysOnTop));
  const active = accountById(state.activeId);
  $('topbar-title').textContent = active ? active.name : '未选择账号';
  $('head-primary').textContent = active ? `${active.name} · muse.ai` : '';
  $('placeholder-primary').innerHTML = placeholderFor(state.activeId);

  const splitOn = !!state.splitId;
  $('slot-secondary').classList.toggle('hidden', !splitOn);
  $('btn-split').classList.toggle('on', splitOn);
  if (splitOn) {
    const picker = $('split-picker');
    picker.innerHTML = state.accounts
      .filter((a) => a.id !== state.activeId)
      .map((a) => `<option value="${a.id}" ${a.id === state.splitId ? 'selected' : ''}>${escapeHtml(a.name)}</option>`)
      .join('');
    $('placeholder-secondary').innerHTML = placeholderFor(state.splitId);
  }
  requestAnimationFrame(reportLayout);
}

function renderUpdateBanner() {
  const banner = $('update-banner');
  if (state.update) {
    banner.innerHTML =
      `⬆ 新版 v${escapeHtml(state.update.version)} 可更新<br>` +
      '<button id="banner-update">立即更新</button>';
    banner.classList.remove('hidden');
    $('banner-update').addEventListener('click', async () => {
      $('banner-update').disabled = true;
      $('banner-update').textContent = '更新中…';
      const res = await window.shell.applyUpdate();
      if (!res.ok) {
        showToast(res.error, true);
        $('banner-update').disabled = false;
        $('banner-update').textContent = '立即更新';
      }
    });
  } else {
    banner.classList.add('hidden');
    banner.innerHTML = '';
  }
}

// Release-notes summary for the update popup: strip markdown noise,
// keep the first few meaningful lines.
function updateNotesSummary(notes) {
  const lines = String(notes || '').split('\n')
    .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '· ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim())
    .filter(Boolean)
    .slice(0, 8);
  return lines.join('\n');
}

function openUpdatePopup(version, notes) {
  if (state.locked || !$('modal-backdrop').classList.contains('hidden')) {
    // Another modal (e.g. settings) is open: show after it closes.
    queuedUpdatePopup = { version, notes };
    return;
  }
  updatePopupVersion = version;
  const summary = updateNotesSummary(notes);
  openModal(`
    <h2>⬆ 发现新版本 v${escapeHtml(version)}</h2>
    <div class="note">当前版本 v${escapeHtml(state.appVersion || '')}。
    点「立即更新」自动下载、校验、替换并重启，账号和登录态不动。</div>
    ${summary ? `<div class="note" style="white-space:pre-wrap;margin-top:8px">${escapeHtml(summary)}</div>` : ''}
    <div class="note" id="upd-status"></div>
    <div class="modal-actions" style="margin-top:14px">
      <button class="ghost-btn" id="upd-later">稍后再说</button>
      <div class="spacer"></div>
      <button class="primary-btn" id="upd-apply">立即更新</button>
    </div>`);
  $('upd-later').addEventListener('click', () => {
    dismissedUpdateVersion = version; // no more popups this run
    closeModal();
  });
  $('upd-apply').addEventListener('click', async () => {
    $('upd-apply').disabled = true;
    $('upd-later').disabled = true;
    $('upd-apply').textContent = '更新中…';
    $('upd-status').textContent = '正在下载更新…';
    const res = await window.shell.applyUpdate();
    if (!res.ok) {
      $('upd-status').textContent = res.error;
      $('upd-apply').disabled = false;
      $('upd-later').disabled = false;
      $('upd-apply').textContent = '立即更新';
    }
    // On success the app relaunches itself.
  });
}

function renderAll() {
  applyAppearance();
  renderAccounts();
  renderMain();
  renderUpdateBanner();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ---------- context menu ----------

function showContextMenu(x, y, account) {
  const menu = $('context-menu');
  overlayOpen = true;
  reportLayout();
  menu.innerHTML = '';
  const items = [
    ['编辑账号 / 代理设置', () => openAccountModal(account)],
    ['弹出独立窗口', async () => { state = await window.shell.popOut(account.id); renderAll(); }],
    ['双开并排这个账号', async () => { state = await window.shell.setSplit(account.id); renderAll(); }],
    ['刷新页面', () => window.shell.reloadAccount(account.id)],
    ['检测出口 IP', async () => {
      showToast('正在检测出口 IP，稍等几秒…');
      await window.shell.checkExit(account.id); // result shown as native dialog
    }],
    ['克隆配置（不复制登录态）', async () => {
      state = await window.shell.cloneAccount(account.id);
      renderAll();
      showToast('已克隆配置，新账号需要重新登录');
    }],
    [account.noSleep ? '✓ 永不休眠（点击取消）' : '永不休眠', async () => {
      state = await window.shell.setNoSleep(account.id, !account.noSleep);
      renderAll();
      showToast(account.noSleep
        ? `「${account.name}」已恢复自动休眠`
        : `「${account.name}」设为永不休眠`);
    }],
    ['清缓存并重新加载（保留登录）', async () => {
      await window.shell.clearCache(account.id);
      showToast('缓存已清，页面重新加载中（登录态保留）');
    }],
    ['截这个账号的页面', () => window.shell.screenshot(account.id)],
    ['上传头像图片（覆盖自动同步）', async () => {
      const res = await window.shell.uploadAvatar(account.id);
      if (res.ok) { state = res.state; renderAccounts(); showToast('头像已更新'); }
      else if (!res.canceled) showToast(res.error || '上传失败', true);
    }],
    // Manual upload -> offer back to auto; auto -> re-sync (clears the
    // cached image and re-captures, for wrong grabs).
    ...(account.avatarMode === 'manual'
      ? [['恢复头像自动同步', async () => {
          state = await window.shell.resyncAvatar(account.id);
          renderAccounts();
          showToast('已恢复自动同步，正在重新抓取头像');
        }]]
      : [['重新同步头像', async () => {
          state = await window.shell.resyncAvatar(account.id);
          renderAccounts();
          showToast('已清掉旧头像，正在重新同步');
        }]]),
    ['清除登录态重新登录', () => openClearLoginModal(account)],
    ['删除账号（清登录态）', () => openDeleteModal(account), 'danger'],
  ];
  for (const [label, fn, cls] of items) {
    const b = document.createElement('button');
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener('click', () => { hideContextMenu(); fn(); });
    menu.appendChild(b);
  }
  menu.classList.remove('hidden');
  menu.style.left = Math.min(x, window.innerWidth - 230) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - menu.offsetHeight - 12) + 'px';
}
function hideContextMenu() {
  $('context-menu').classList.add('hidden');
  if ($('modal-backdrop').classList.contains('hidden')) {
    overlayOpen = false;
    reportLayout();
  }
}
document.addEventListener('click', (e) => {
  if (!$('context-menu').contains(e.target)) hideContextMenu();
});

// ---------- modals ----------

function openModal(html) {
  overlayOpen = true;
  reportLayout();
  $('modal').innerHTML = html;
  $('modal-backdrop').classList.remove('hidden');
}
function closeModal() {
  $('modal-backdrop').classList.add('hidden');
  overlayOpen = false;
  reportLayout();
  if (updatePopupVersion) {
    // Closed without updating (稍后再说 / backdrop click): stay quiet
    // for this version until the next launch.
    dismissedUpdateVersion = updatePopupVersion;
    updatePopupVersion = null;
  }
  if (queuedUpdatePopup && queuedUpdatePopup.version !== dismissedUpdateVersion) {
    const q = queuedUpdatePopup;
    queuedUpdatePopup = null;
    openUpdatePopup(q.version, q.notes);
  } else {
    queuedUpdatePopup = null;
  }
}
$('modal-backdrop').addEventListener('click', (e) => {
  if (e.target === $('modal-backdrop')) closeModal();
});

function accountModeOf(a) {
  if (a.proxyMode === 'vless' || a.proxyMode === 'proxy' || a.proxyMode === 'direct') {
    return a.proxyMode;
  }
  return a.proxy && a.proxy.host ? 'proxy' : 'direct';
}

function openAccountModal(account) {
  const isNew = !account;
  const a = account || { name: '', color: COLORS[state.accounts.length % COLORS.length], proxy: null };
  const p = a.proxy || { type: 'http', host: '', port: '', username: '', password: '' };
  let mode = accountModeOf(a);
  let vlessOk = false;
  let vlessSummary = a.nodeSummary || '';
  let vlessHost = '';
  let conflictConfirmed = false;
  openModal(`
    <h2>${isNew ? '添加账号' : '编辑账号'}</h2>
    <label>账号名称（自己起的备注名）</label>
    <input id="f-name" value="${escapeHtml(a.name)}" placeholder="例如：主号 / 新闻线">
    <label>头像颜色</label>
    <div class="color-row" id="f-colors">
      ${COLORS.map((c) => `<div class="color-dot ${c === a.color ? 'selected' : ''}" data-color="${c}" style="background:${c}"></div>`).join('')}
    </div>
    <h3>这个账号怎么联网</h3>
    <div class="segmented" id="f-mode">
      <button data-mode="direct">直连</button>
      <button data-mode="proxy">HTTP·SOCKS5 代理</button>
      <button data-mode="vless">VLESS 节点</button>
    </div>

    <div id="f-sec-direct" class="mode-sec">
      <div class="note">不走任何代理，跟随电脑本身的网络（开了全局 VPN/TUN 就走 VPN）。</div>
    </div>

    <div id="f-sec-proxy" class="mode-sec hidden">
      <div class="note">给这个账号单独绑一个出口代理。登录仍在 muse.ai 官方页面完成。</div>
      <div class="row">
        <div><label>类型</label>
          <select id="f-ptype">
            <option value="http" ${p.type === 'http' ? 'selected' : ''}>HTTP</option>
            <option value="socks5" ${p.type === 'socks5' ? 'selected' : ''}>SOCKS5</option>
          </select></div>
        <div style="flex:2"><label>主机</label><input id="f-phost" value="${escapeHtml(p.host || '')}" placeholder="127.0.0.1"></div>
        <div><label>端口</label><input id="f-pport" value="${escapeHtml(p.port || '')}" placeholder="7890"></div>
      </div>
      <div class="row">
        <div><label>代理用户名（可选）</label><input id="f-puser" value="${escapeHtml(p.username || '')}"></div>
        <div><label>代理密码（可选）</label><input id="f-ppass" type="password" value="${escapeHtml(p.password || '')}"></div>
      </div>
    </div>

    <div id="f-sec-vless" class="mode-sec hidden">
      <div class="note">粘贴完整的 vless:// 节点链接即可，壳内置了 xray 在后台隐形运行，
      不用开 v2rayN、不用记端口。这个账号只走这个节点出口。</div>
      <label>节点链接</label>
      <textarea id="f-node" rows="3" placeholder="vless://xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx@服务器:端口?encryption=none&type=tcp&security=none#备注">${escapeHtml(a.nodeLink || '')}</textarea>
      <div class="note" id="f-node-summary"></div>
    </div>

    <h3>分组与下载</h3>
    <label>所属分组</label>
    <select id="f-group">
      <option value="">（无分组）</option>
      ${((state.settings || {}).groups || []).map((g) =>
        `<option value="${g.id}" ${a.groupId === g.id ? 'selected' : ''}>${escapeHtml(g.name)}</option>`).join('')}
    </select>
    <label>这个账号的下载文件夹（留空用全局设置）</label>
    <div class="row" style="align-items:center">
      <div style="flex:3"><input id="f-dldir" readonly value="${escapeHtml(a.downloadDir || '')}" placeholder="使用全局下载文件夹"></div>
      <div><button class="ghost-btn" id="f-dlchoose" style="width:100%">选择</button></div>
      <div><button class="ghost-btn" id="f-dlclear" style="width:100%">清除</button></div>
    </div>
    <label>手动重置时间（额度重置提醒，留空不提醒）</label>
    <input id="f-reset" type="datetime-local" value="${a.resetAt ? escapeHtml(String(a.resetAt).slice(0, 16)) : ''}">
    <div class="error" id="f-error"></div>
    <div class="modal-actions">
      <div class="spacer"></div>
      <button class="ghost-btn" id="f-cancel">取消</button>
      <button class="primary-btn" id="f-save">${isNew ? '添加' : '保存'}</button>
    </div>`);
  let color = a.color;
  $('f-colors').addEventListener('click', (e) => {
    const dot = e.target.closest('.color-dot');
    if (!dot) return;
    color = dot.dataset.color;
    document.querySelectorAll('.color-dot').forEach((d) =>
      d.classList.toggle('selected', d === dot));
  });

  const renderMode = () => {
    document.querySelectorAll('#f-mode button').forEach((b) =>
      b.classList.toggle('on', b.dataset.mode === mode));
    for (const m of ['direct', 'proxy', 'vless']) {
      $(`f-sec-${m}`).classList.toggle('hidden', m !== mode);
    }
    $('f-error').textContent = '';
    $('f-save').disabled = mode === 'vless' && !vlessOk;
  };
  $('f-mode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (!b) return;
    mode = b.dataset.mode;
    renderMode();
  });

  let parseTimer = null;
  const checkNode = async () => {
    const link = $('f-node').value.trim();
    if (!link) {
      vlessOk = false;
      $('f-node-summary').textContent = '';
      renderMode();
      return;
    }
    const res = await window.shell.parseVless(link);
    vlessOk = res.ok;
    vlessSummary = res.ok ? res.summary : '';
    vlessHost = res.ok ? res.node.host.toLowerCase() : '';
    conflictConfirmed = false;
    const el = $('f-node-summary');
    el.textContent = res.ok ? `✓ 节点：${res.summary}` : `✗ ${res.error}`;
    el.classList.toggle('ok', res.ok);
    el.classList.toggle('bad', !res.ok);
    renderMode();
  };
  $('f-node').addEventListener('input', () => {
    clearTimeout(parseTimer);
    parseTimer = setTimeout(checkNode, 250);
  });

  $('f-dlchoose').addEventListener('click', async () => {
    const res = await window.shell.chooseAccountDownloadDir(a.id || '');
    if (res.ok) $('f-dldir').value = res.dir;
  });
  $('f-dlclear').addEventListener('click', () => { $('f-dldir').value = ''; });
  $('f-cancel').addEventListener('click', closeModal);
  $('f-save').addEventListener('click', async () => {
    const name = $('f-name').value.trim() || '新账号';
    let proxy = null;
    if (mode === 'proxy') {
      const host = $('f-phost').value.trim();
      const port = $('f-pport').value.trim();
      if (!host || !port) {
        $('f-error').textContent = '代理主机和端口都要填（不想用代理就切到「直连」）';
        return;
      }
      proxy = {
        type: $('f-ptype').value, host, port,
        username: $('f-puser').value.trim(),
        password: $('f-ppass').value,
      };
    } else if (a.proxy) {
      proxy = a.proxy; // keep old fields so switching back doesn't lose them
    }
    if (mode === 'vless' && !vlessOk) {
      $('f-error').textContent = '节点链接不正确，改好再保存';
      return;
    }
    // Same-exit conflict: warn once, second click saves anyway.
    if (!conflictConfirmed) {
      const others = state.accounts.filter((o) => o.id !== a.id);
      let clash = null;
      if (mode === 'vless' && vlessHost) {
        clash = others.find((o) => accountModeOf(o) === 'vless' &&
          (o.nodeSummary || '').toLowerCase().startsWith(vlessHost + ':'));
      } else if (mode === 'proxy' && proxy) {
        clash = others.find((o) => accountModeOf(o) === 'proxy' && o.proxy &&
          String(o.proxy.host).toLowerCase() === proxy.host.toLowerCase() &&
          String(o.proxy.port) === String(proxy.port));
      }
      if (clash) {
        conflictConfirmed = true;
        $('f-error').textContent =
          `⚠ 与账号「${clash.name}」共用同一出口，可能串 IP / 连坐。确认要这样保存，再点一次「${isNew ? '添加' : '保存'}」。`;
        return;
      }
    }
    const fields = {
      name, color, proxy,
      proxyMode: mode,
      nodeLink: $('f-node').value.trim(),
      nodeSummary: vlessSummary,
      groupId: $('f-group').value || null,
      downloadDir: $('f-dldir').value.trim() || null,
      resetAt: $('f-reset').value ? new Date($('f-reset').value).toISOString() : null,
    };
    if (isNew) {
      state = await window.shell.addAccount(name);
      const created = state.accounts[state.accounts.length - 1];
      state = await window.shell.updateAccount({ ...created, ...fields });
      state = await window.shell.activateAccount(created.id);
    } else {
      state = await window.shell.updateAccount({ id: a.id, ...fields });
    }
    closeModal();
    renderAll();
  });
  renderMode();
  if ($('f-node').value.trim()) checkNode();
  $('f-name').focus();
}

function openClearLoginModal(account) {
  openModal(`
    <h2>清除「${escapeHtml(account.name)}」的登录态？</h2>
    <div class="note">会清掉这个账号的 Cookie 和站点数据，页面回到登录界面，
    需要重新登录。账号配置（名称/节点/代理）保留。
    只是页面卡住的话，先试右键「清缓存并重新加载」，那个不清登录。</div>
    <div class="modal-actions">
      <div class="spacer"></div>
      <button class="ghost-btn" id="cl-cancel">取消</button>
      <button class="danger-btn" id="cl-ok">清除并重新登录</button>
    </div>`);
  $('cl-cancel').addEventListener('click', closeModal);
  $('cl-ok').addEventListener('click', async () => {
    await window.shell.clearLogin(account.id);
    closeModal();
    showToast('登录态已清除，请重新登录');
  });
}

function openDeleteModal(account) {
  openModal(`
    <h2>删除账号「${escapeHtml(account.name)}」？</h2>
    <div class="note">会同时清除这个账号在本机保存的登录态，之后要重新登录。
    不影响 Muse 账号本身和云端数据。</div>
    <div class="modal-actions">
      <div class="spacer"></div>
      <button class="ghost-btn" id="d-cancel">取消</button>
      <button class="danger-btn" id="d-ok">删除</button>
    </div>`);
  $('d-cancel').addEventListener('click', closeModal);
  $('d-ok').addEventListener('click', async () => {
    state = await window.shell.deleteAccount(account.id);
    badges.delete(account.id);
    closeModal();
    renderAll();
  });
}

function openBatchModal() {
  openModal(`
    <h2>批量导入节点</h2>
    <div class="note">粘贴多条 vless:// 链接（每行一条），或整段分享文本，
    程序会自动挑出链接。每个节点建一个账号并绑好，之后逐个登录即可。</div>
    <label>节点链接</label>
    <textarea id="b-text" rows="6" placeholder="vless://...#备注1&#10;vless://...#备注2"></textarea>
    <div class="modal-actions" style="margin-top:10px">
      <button class="ghost-btn" id="b-preview">解析预览</button>
    </div>
    <div id="b-list"></div>
    <div class="error" id="b-error"></div>
    <div class="modal-actions">
      <div class="spacer"></div>
      <button class="ghost-btn" id="b-cancel">取消</button>
      <button class="primary-btn" id="b-ok" disabled>导入选中</button>
    </div>`);
  let items = [];
  $('b-cancel').addEventListener('click', closeModal);
  $('b-preview').addEventListener('click', async () => {
    items = await window.shell.batchPreview($('b-text').value);
    $('b-error').textContent = items.length ? '' : '没找到 vless:// 链接';
    $('b-list').innerHTML = items.map((it, i) => {
      if (!it.ok) {
        return `<label class="check-row batch-row bad">
          <input type="checkbox" disabled> ✗ 解析失败：${escapeHtml(it.error)}
          <span class="batch-host">${escapeHtml(it.link.slice(0, 48))}…</span></label>`;
      }
      const clash = it.conflictWith.length > 0;
      return `<label class="check-row batch-row ${clash ? 'clash' : ''}">
        <input type="checkbox" data-batch="${i}" ${clash ? '' : 'checked'}>
        ${escapeHtml(it.name)}
        <span class="batch-host">${escapeHtml(it.summary)}</span>
        ${clash ? `<span class="batch-clash">⚠ 与 ${escapeHtml(it.conflictWith.join('、'))} 同出口</span>` : ''}
      </label>`;
    }).join('');
    $('b-ok').disabled = !items.some((it) => it.ok);
  });
  $('b-ok').addEventListener('click', async () => {
    const chosen = [...document.querySelectorAll('[data-batch]:checked')]
      .map((box) => items[Number(box.dataset.batch)])
      .filter(Boolean)
      .map((it) => ({ link: it.link, name: it.name }));
    if (!chosen.length) {
      $('b-error').textContent = '没有勾选任何节点';
      return;
    }
    const res = await window.shell.batchImport(chosen);
    if (res.ok) {
      state = res.state;
      closeModal();
      renderAll();
      showToast(`已导入 ${res.count} 个账号，逐个点开登录即可`);
    } else {
      $('b-error').textContent = '导入失败，链接可能已失效';
    }
  });
  $('b-text').focus();
}

function openSettingsModal() {
  const s = state.settings || {};
  const toggle = (key, label, hint) => `
    <label class="check-row">
      <input type="checkbox" data-setting="${key}" ${s[key] ? 'checked' : ''}>
      ${label}
    </label>
    ${hint ? `<div class="note" style="margin:0 0 4px 26px">${hint}</div>` : ''}`;
  const uiTheme = s.uiTheme || 'macos';
  const bgPreset = s.bgPreset || 'default';
  const themeCards = UI_THEMES.map(([key, name, desc]) => `
    <button class="theme-card ${uiTheme === key ? 'selected' : ''}" data-ui-theme="${key}">
      <span class="theme-preview" data-ui-theme="${key}"></span>
      <span class="theme-name">${name}</span>
      <span class="theme-desc">${desc}</span>
    </button>`).join('');
  const swatches = BG_PRESET_LABELS.map(([key, label]) =>
    `<button class="bg-swatch ${bgPreset === key ? 'selected' : ''}" data-bg="${key}"
       ${key === 'custom' && bgImageCache.dataUrl
         ? `style="background-image:url(&quot;${bgImageCache.dataUrl}&quot;)"` : ''}
       title="${label}"><span>${label}</span></button>`).join('');
  openModal(`
    <h2>设置与备份</h2>
    <h3>外观</h3>
    <label>界面主题（点选即时切换，只换壳的界面，页面本身不变）</label>
    <div class="theme-grid" id="s-ui-theme">${themeCards}</div>
    <label>背景（叠加在主题之上；选「默认」用主题自带背景）</label>
    <div class="bg-swatches" id="s-bg">${swatches}</div>
    <div class="modal-actions" style="margin-top:10px">
      <button class="ghost-btn" id="s-bg-choose">选择背景图片…</button>
      <button class="ghost-btn" id="s-bg-clear">清除自定义背景</button>
    </div>
    <div class="note">自定义图片支持 png / jpg / webp，上限 15MB，复制到本机保存。
    纯白 / 纯黑背景可配合下面的遮罩调到看得清字。</div>
    <label>背景遮罩强度 <span id="s-bgdim-val">${s.bgDim || 0}%</span></label>
    <input type="range" id="s-bgdim" min="0" max="80" step="1" value="${s.bgDim || 0}">
    <div class="note">在背景上叠一层与主题同色系的半透明遮罩，图片太花时拉高一点文字更清楚。</div>
    <label>壳界面字号</label>
    <div class="segmented" id="s-font">
      ${[['small', '小'], ['medium', '中'], ['large', '大']].map(([v, label]) =>
        `<button data-font-size="${v}" class="${(s.uiFontSize || 'medium') === v ? 'on' : ''}">${label}</button>`).join('')}
    </div>
    <label>页面截图保存方式</label>
    <select id="s-shot">
      <option value="file" ${s.screenshotMode !== 'clipboard' ? 'selected' : ''}>存成图片文件到下载目录</option>
      <option value="clipboard" ${s.screenshotMode === 'clipboard' ? 'selected' : ''}>复制到剪贴板</option>
    </select>
    <div class="modal-actions" style="margin-top:12px">
      <button class="ghost-btn" id="s-groups">管理账号分组</button>
      <button class="ghost-btn" id="s-snippets">管理常用指令库</button>
    </div>
    <h3>通用</h3>
    ${toggle('closeToTray', '关闭窗口时最小化到托盘', '红按钮只是藏到右下角托盘，托盘图标右键「退出」才真退出；关掉此项红按钮直接退出。')}
    ${toggle('globalShortcut', '全局快捷键 Ctrl+Alt+M 显示/隐藏窗口')}
    ${toggle('openAtLogin', '开机自启')}
    ${toggle('alwaysOnTop', '窗口置顶')}
    ${toggle('externalInBrowser', '外部链接在系统浏览器打开', '页面里点非 muse.ai 的链接时；关掉则在壳内打开。登录弹窗不受影响。')}
    <h3>通知与休眠</h3>
    ${toggle('notifyReply', '后台账号有新回复时弹系统通知', '点击通知直接切到那个账号；正在看的账号不通知。')}
    ${toggle('notifySound', '通知带提示音')}
    ${toggle('notifyPopup', '新消息右下角弹窗', '哪个账号有新回复，窗口右下角弹卡片（头像+账号名+标题），点击直达，6 秒自动消失。')}
    ${toggle('hoverVideoAudio', '鼠标悬停视频预览时播放声音', '鼠标放到页面里的视频上自动取消静音播放，移开恢复静音。')}
    <label>账号休眠时长（没在看多久后休眠省内存，登录态不丢）</label>
    <select id="s-sleep">
      ${[[5, '5 分钟'], [10, '10 分钟'], [20, '20 分钟'], [30, '30 分钟'], [0, '永不休眠']]
        .map(([v, label]) => `<option value="${v}" ${s.sleepMinutes === v ? 'selected' : ''}>${label}</option>`).join('')}
    </select>
    <div class="note">单个账号可右键单独设「永不休眠」，不受这里影响。</div>
    <h3>在线更新</h3>
    <div class="note">当前版本 v${escapeHtml(state.appVersion || '')}。
    有新版时点「立即更新」自动下载替换并重启，账号和登录态不动。</div>
    ${toggle('updateCheck', '启动时自动检查更新')}
    ${toggle('updatePopup', '有新版时弹窗提醒', '打开软件检查到新版就弹窗，可点「立即更新」；关掉则只在侧边栏显示更新条。')}
    <label>更新源仓库（GitHub，格式 owner/repo）</label>
    <div class="row" style="align-items:center">
      <div style="flex:3"><input id="s-updaterepo" value="${escapeHtml(s.updateRepo || '')}" placeholder="owner/muse-multi-shell"></div>
      <div><button class="ghost-btn" id="s-updaterepo-save" style="width:100%">保存</button></div>
    </div>
    <div class="modal-actions" style="margin-top:12px">
      <button class="ghost-btn" id="s-check-update">检查更新</button>
      <button class="primary-btn hidden" id="s-apply-update">立即更新</button>
    </div>
    <div class="note" id="s-update-msg">${state.update
      ? `发现新版 v${escapeHtml(state.update.version)}` : ''}</div>
    <h3>启动密码</h3>
    <div class="note">${state.hasPassword
      ? '已设置启动密码，打开程序要先解锁。'
      : '未设置。设置后，打开程序要先输入密码才能看到账号。'}
      密码只以加盐哈希存在本机，忘了无法找回（只能删数据重来）。</div>
    ${state.hasPassword ? '<label>当前密码</label><input id="s-current" type="password">' : ''}
    <label>新密码（留空 = 取消启动密码）</label>
    <input id="s-next" type="password" placeholder="新密码">
    <div class="error" id="s-error"></div>
    <div class="modal-actions" style="margin-top:12px">
      <button class="ghost-btn" id="s-save-pw">保存密码设置</button>
    </div>
    <h3>下载保存位置</h3>
    <div class="note">所有账号下载的文件都存到这里。</div>
    <label>默认保存文件夹</label>
    <div class="row" style="align-items:center">
      <div style="flex:3"><input id="s-dldir" readonly value="${escapeHtml(state.downloadDir || '')}"></div>
      <div><button class="ghost-btn" id="s-dlchoose" style="width:100%">选择文件夹</button></div>
    </div>
    <label class="check-row">
      <input type="checkbox" id="s-dlask" ${state.downloadAsk ? 'checked' : ''}>
      每次下载都询问保存位置
    </label>
    <div class="note">关掉后直接存进上面的文件夹，同名文件自动加序号，不会覆盖。</div>
    <div class="modal-actions" style="margin-top:12px">
      <button class="ghost-btn" id="s-dlopen">打开下载文件夹</button>
    </div>
    <h3>账号数据备份</h3>
    <div class="note">导出包含各账号登录态的备份 zip，换电脑导入即可恢复。
    <b>备份文件等于你的登录凭证，务必私密保管，不要发给任何人。</b>
    导入后程序会自动重启。</div>
    <div class="modal-actions" style="margin-top:12px">
      <button class="ghost-btn" id="s-export">导出备份</button>
      <button class="ghost-btn" id="s-import">导入备份</button>
    </div>
    <div class="note">账号列表（JSON）只含名称/颜色/代理/节点设置，不含登录态，
    导入后每个账号要重新登录。<b>含节点链接凭证，同样要私密保管。</b></div>
    <div class="modal-actions" style="margin-top:12px">
      <button class="ghost-btn" id="s-export-list">导出账号列表</button>
      <button class="ghost-btn" id="s-import-list">导入账号列表</button>
      <div class="spacer"></div>
      <button class="primary-btn" id="s-close">完成</button>
    </div>
    <div class="note" id="s-msg"></div>`);
  $('s-close').addEventListener('click', closeModal);
  document.querySelectorAll('[data-font-size]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state = await window.shell.setSetting('uiFontSize', btn.dataset.fontSize);
      applyAppearance();
      document.querySelectorAll('[data-font-size]').forEach((b) =>
        b.classList.toggle('on', b === btn));
    });
  });
  $('s-shot').addEventListener('change', async (e) => {
    state = await window.shell.setSetting('screenshotMode', e.target.value);
  });
  $('s-groups').addEventListener('click', openGroupsModal);
  $('s-snippets').addEventListener('click', openSnippetsModal);
  document.querySelectorAll('[data-setting]').forEach((box) => {
    box.addEventListener('change', async () => {
      state = await window.shell.setSetting(box.dataset.setting, box.checked);
      renderMain();
    });
  });
  $('s-sleep').addEventListener('change', async (e) => {
    state = await window.shell.setSetting('sleepMinutes', Number(e.target.value));
    $('s-msg').textContent = '休眠时长已保存。';
  });
  const showUpdate = (version, notes) => {
    $('s-update-msg').textContent =
      `发现新版 v${version}${notes ? '：' + notes.split('\n').filter(Boolean).slice(0, 3).join(' ') : ''}`;
    $('s-apply-update').classList.remove('hidden');
    renderUpdateBanner();
  };
  if (state.update) showUpdate(state.update.version, state.update.notes);
  $('s-updaterepo-save').addEventListener('click', async () => {
    state = await window.shell.setSetting('updateRepo', $('s-updaterepo').value.trim());
    $('s-updaterepo').value = state.settings.updateRepo;
    $('s-update-msg').textContent = '更新源已保存。';
  });
  $('s-check-update').addEventListener('click', async () => {
    $('s-update-msg').textContent = '正在检查…';
    const res = await window.shell.checkUpdate();
    if (!res.ok) {
      $('s-update-msg').textContent = res.error;
      return;
    }
    if (res.hasUpdate) {
      state.update = { version: res.version, notes: res.notes };
      showUpdate(res.version, res.notes);
      // Manual check always pops the dialog, even if dismissed earlier.
      dismissedUpdateVersion = null;
      queuedUpdatePopup = null;
      updatePopupVersion = null;
      $('modal-backdrop').classList.add('hidden');
      openUpdatePopup(res.version, res.notes);
    } else {
      $('s-update-msg').textContent = `已是最新版（v${res.current}）。`;
      $('s-apply-update').classList.add('hidden');
      showToast(`已是最新版（v${res.current}）`);
    }
  });
  $('s-apply-update').addEventListener('click', async () => {
    $('s-apply-update').disabled = true;
    $('s-update-msg').textContent = '正在下载更新…';
    const res = await window.shell.applyUpdate();
    if (!res.ok) {
      $('s-update-msg').textContent = res.error;
      $('s-apply-update').disabled = false;
    }
    // On success the app relaunches itself.
  });
  // Appearance controls: apply immediately, keep the modal open.
  const markTheme = () => document.querySelectorAll('.theme-card').forEach((b) =>
    b.classList.toggle('selected', b.dataset.uiTheme === (state.settings || {}).uiTheme));
  const markBg = () => document.querySelectorAll('.bg-swatch').forEach((b) =>
    b.classList.toggle('selected', b.dataset.bg === (state.settings || {}).bgPreset));
  document.querySelectorAll('.theme-card').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state = await window.shell.setSetting('uiTheme', btn.dataset.uiTheme);
      applyAppearance();
      markTheme();
    });
  });
  document.querySelectorAll('.bg-swatch').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.dataset.bg === 'custom' && !state.bgStamp) {
        $('s-bg-choose').click(); // no custom image yet: pick one first
        return;
      }
      state = await window.shell.setSetting('bgPreset', btn.dataset.bg);
      applyAppearance();
      markBg();
    });
  });
  $('s-bg-choose').addEventListener('click', async () => {
    const res = await window.shell.chooseBgImage();
    if (res.ok) {
      state = res.state;
      bgImageCache = { stamp: null, dataUrl: null }; // force refetch
      applyAppearance();
      markBg();
      $('s-bgdim').value = state.settings.bgDim;
      $('s-bgdim-val').textContent = `${state.settings.bgDim}%`;
      $('s-msg').textContent = '背景图片已设置。';
    } else if (!res.canceled) {
      $('s-error').textContent = res.error || '设置背景图片失败';
    }
  });
  $('s-bg-clear').addEventListener('click', async () => {
    const res = await window.shell.clearBgImage();
    if (res.ok) {
      state = res.state;
      bgImageCache = { stamp: null, dataUrl: null };
      const sw = document.querySelector('.bg-swatch[data-bg="custom"]');
      if (sw) sw.style.backgroundImage = '';
      applyAppearance();
      markBg();
      $('s-msg').textContent = '自定义背景已清除。';
    }
  });
  $('s-bgdim').addEventListener('input', (e) => {
    $('s-bgdim-val').textContent = `${e.target.value}%`;
    document.documentElement.style.setProperty('--bg-dim', String(e.target.value / 100));
  });
  $('s-bgdim').addEventListener('change', async (e) => {
    state = await window.shell.setSetting('bgDim', Number(e.target.value));
    applyAppearance();
  });
  $('s-export-list').addEventListener('click', async () => {
    const res = await window.shell.exportAccountList();
    if (res.ok) $('s-msg').textContent = `已导出 ${res.count} 个账号配置到 ${res.filePath}`;
  });
  $('s-import-list').addEventListener('click', async () => {
    const res = await window.shell.importAccountList();
    if (res.ok) {
      state = res.state;
      renderAll();
      $('s-msg').textContent = `已导入 ${res.count} 个账号（追加在列表末尾，需逐个登录）`;
    } else if (!res.canceled) {
      $('s-error').textContent = res.error || '导入失败';
    }
  });
  $('s-dlchoose').addEventListener('click', async () => {
    state = await window.shell.chooseDownloadDir();
    $('s-dldir').value = state.downloadDir || '';
  });
  $('s-dlask').addEventListener('change', async (e) => {
    state = await window.shell.setDownloadAsk(e.target.checked);
  });
  $('s-dlopen').addEventListener('click', () => window.shell.openDownloadFolder());
  $('s-save-pw').addEventListener('click', async () => {
    const current = state.hasPassword ? $('s-current').value : '';
    const next = $('s-next').value;
    const res = await window.shell.setPassword(current, next || null);
    if (!res.ok) { $('s-error').textContent = res.error || '保存失败'; return; }
    state = res.state;
    $('s-error').textContent = '';
    $('s-msg').textContent = next ? '启动密码已设置。' : '启动密码已取消。';
  });
  $('s-export').addEventListener('click', async () => {
    const res = await window.shell.exportBackup();
    if (res.ok) {
      $('s-msg').textContent =
        `已导出 ${res.fileCount} 个文件到 ${res.filePath}` +
        (res.skipped ? `（${res.skipped} 个占用中的文件已跳过）` : '');
    }
  });
  $('s-import').addEventListener('click', async () => {
    const res = await window.shell.importBackup();
    if (res && !res.ok && !res.canceled) {
      $('s-error').textContent = res.error || '导入失败';
    }
  });
}


// ---------- v1.3: groups / snippets / broadcast ----------

function openGroupsModal() {
  const groups = ((state.settings || {}).groups || []).slice();
  openModal(`
    <h2>账号分组</h2>
    <div class="note">分组后侧边栏按组折叠显示；账号归入分组在右键「编辑账号」里选。
    删分组不会删账号，组内账号回到无分组。</div>
    <div id="g-list"></div>
    <div class="row" style="align-items:center;margin-top:12px">
      <div style="flex:3"><input id="g-new" placeholder="新分组名称，例如：新闻线"></div>
      <div><button class="ghost-btn" id="g-add" style="width:100%">＋ 新建分组</button></div>
    </div>
    <div class="modal-actions">
      <div class="spacer"></div>
      <button class="primary-btn" id="g-close">完成</button>
    </div>`);
  const renderList = () => {
    $('g-list').innerHTML = groups.length ? groups.map((g, i) => `
      <div class="row" style="align-items:center;margin-top:8px">
        <div style="flex:3"><input data-g-name="${i}" value="${escapeHtml(g.name)}"></div>
        <div><button class="ghost-btn" data-g-del="${i}" style="width:100%">删除</button></div>
      </div>`).join('') : '<div class="note">还没有分组。</div>';
    document.querySelectorAll('[data-g-name]').forEach((input) => {
      input.addEventListener('change', async () => {
        groups[Number(input.dataset.gName)].name = input.value.trim() || '未命名分组';
        state = await window.shell.setGroups(groups);
        renderAccounts();
      });
    });
    document.querySelectorAll('[data-g-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        groups.splice(Number(btn.dataset.gDel), 1);
        state = await window.shell.setGroups(groups);
        renderList();
        renderAccounts();
      });
    });
  };
  renderList();
  $('g-add').addEventListener('click', async () => {
    const name = $('g-new').value.trim();
    if (!name) return;
    groups.push({
      id: 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      name, collapsed: false,
    });
    $('g-new').value = '';
    state = await window.shell.setGroups(groups);
    renderList();
    renderAccounts();
  });
  $('g-close').addEventListener('click', closeModal);
}

function openSnippetsModal() {
  let snippets = ((state.settings || {}).snippets || []).slice();
  openModal(`
    <h2>常用指令库</h2>
    <div class="note">点「插入」把指令填进当前账号的输入框（只填不发送，
    你确认后再按回车）。找不到输入框时会复制到剪贴板，手动粘贴即可。</div>
    <div id="sn-list"></div>
    <h3>新增 / 编辑</h3>
    <label>名称</label>
    <input id="sn-name" placeholder="例如：突发新闻要求">
    <label>内容</label>
    <textarea id="sn-content" rows="4" placeholder="指令全文…"></textarea>
    <div class="error" id="sn-error"></div>
    <div class="modal-actions">
      <button class="ghost-btn" id="sn-save">保存指令</button>
      <div class="spacer"></div>
      <button class="primary-btn" id="sn-close">完成</button>
    </div>`);
  let editingId = null;
  const renderList = () => {
    $('sn-list').innerHTML = snippets.length ? snippets.map((sn, i) => `
      <div class="snippet-row">
        <div class="snippet-meta">
          <div class="account-name">${escapeHtml(sn.name)}</div>
          <div class="account-sub">${escapeHtml(sn.content.slice(0, 60))}${sn.content.length > 60 ? '…' : ''}</div>
        </div>
        <button class="ghost-btn" data-sn-insert="${i}">插入</button>
        <button class="ghost-btn" data-sn-edit="${i}">编辑</button>
        <button class="ghost-btn" data-sn-del="${i}">删除</button>
      </div>`).join('') : '<div class="note">还没有指令，在下面新增。</div>';
    document.querySelectorAll('[data-sn-insert]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sn = snippets[Number(btn.dataset.snInsert)];
        if (!state.activeId) { $('sn-error').textContent = '先选一个账号'; return; }
        btn.disabled = true;
        const res = await window.shell.insertSnippet(state.activeId, sn.content);
        btn.disabled = false;
        if (res.ok) {
          closeModal();
          showToast('已填入输入框，确认后按回车发送');
        } else {
          $('sn-error').textContent = res.error || '插入失败';
        }
      });
    });
    document.querySelectorAll('[data-sn-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sn = snippets[Number(btn.dataset.snEdit)];
        editingId = sn.id;
        $('sn-name').value = sn.name;
        $('sn-content').value = sn.content;
        $('sn-name').focus();
      });
    });
    document.querySelectorAll('[data-sn-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        snippets.splice(Number(btn.dataset.snDel), 1);
        state = await window.shell.setSnippets(snippets);
        snippets = (state.settings || {}).snippets || [];
        renderList();
      });
    });
  };
  renderList();
  $('sn-save').addEventListener('click', async () => {
    const name = $('sn-name').value.trim();
    const content = $('sn-content').value;
    if (!content.trim()) { $('sn-error').textContent = '内容不能为空'; return; }
    if (editingId) {
      const i = snippets.findIndex((x) => x.id === editingId);
      if (i >= 0) snippets[i] = { id: editingId, name: name || '未命名指令', content };
      editingId = null;
    } else {
      snippets.push({
        id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        name: name || '未命名指令', content,
      });
    }
    state = await window.shell.setSnippets(snippets);
    snippets = (state.settings || {}).snippets || [];
    $('sn-name').value = '';
    $('sn-content').value = '';
    $('sn-error').textContent = '';
    renderList();
  });
  $('sn-close').addEventListener('click', closeModal);
}

function openBroadcastModal() {
  openModal(`
    <h2>半自动广播</h2>
    <div class="note">把一句话逐个填进所选账号的输入框（<b>不发送</b>），
    你切过去逐个确认按回车。休眠账号会自动唤醒填入。</div>
    <label>广播内容</label>
    <textarea id="bc-text" rows="3" placeholder="要发给多个账号的话…"></textarea>
    <label>填入哪些账号</label>
    <div id="bc-list">
      ${state.accounts.map((a) => `
        <label class="check-row">
          <input type="checkbox" data-bc="${a.id}" checked> ${escapeHtml(a.name)}
        </label>`).join('') || '<div class="note">还没有账号。</div>'}
    </div>
    <div class="error" id="bc-error"></div>
    <div class="note" id="bc-msg"></div>
    <div class="modal-actions">
      <div class="spacer"></div>
      <button class="ghost-btn" id="bc-cancel">取消</button>
      <button class="primary-btn" id="bc-ok">逐个填入</button>
    </div>`);
  $('bc-cancel').addEventListener('click', closeModal);
  $('bc-ok').addEventListener('click', async () => {
    const text = $('bc-text').value;
    const ids = [...document.querySelectorAll('[data-bc]:checked')]
      .map((b) => b.dataset.bc);
    if (!text.trim()) { $('bc-error').textContent = '内容不能为空'; return; }
    if (!ids.length) { $('bc-error').textContent = '没有勾选账号'; return; }
    $('bc-ok').disabled = true;
    $('bc-msg').textContent = '正在逐个填入（休眠账号唤醒需要几秒）…';
    const res = await window.shell.broadcastFill(ids, text);
    $('bc-ok').disabled = false;
    const okNames = res.results.filter((r) => r.ok).map((r) => r.name);
    const bad = res.results.filter((r) => !r.ok);
    $('bc-msg').textContent =
      (okNames.length ? `✓ 已填入：${okNames.join('、')}。切过去逐个确认发送。` : '') +
      (bad.length ? ` ✗ 失败：${bad.map((r) => `${r.name}（${r.error || '未知'}）`).join('；')}` : '');
    state = await window.shell.getState();
    renderAccounts();
  });
  $('bc-text').focus();
}

// ---------- wire up ----------

$('btn-close').addEventListener('click', () => window.shell.close());
$('btn-min').addEventListener('click', () => window.shell.minimize());
$('btn-max').addEventListener('click', () => window.shell.toggleMaximize());
$('btn-add').addEventListener('click', () => openAccountModal(null));
$('btn-batch').addEventListener('click', openBatchModal);
$('btn-settings').addEventListener('click', openSettingsModal);
$('btn-snippets').addEventListener('click', openSnippetsModal);
$('btn-broadcast').addEventListener('click', openBroadcastModal);
$('btn-sleep-all').addEventListener('click', async () => {
  state = await window.shell.sleepAll();
  renderAll();
});
$('btn-wake-all').addEventListener('click', async () => {
  state = await window.shell.wakeAll();
  renderAll();
});
$('btn-shot').addEventListener('click', () => {
  if (state.activeId) window.shell.screenshot(state.activeId);
});
$('account-search').addEventListener('input', (e) => {
  searchQuery = e.target.value;
  renderAccounts();
});
$('account-sort').addEventListener('change', async (e) => {
  state = await window.shell.setSetting('sortMode', e.target.value);
  renderAccounts();
});
async function toggleSidebar() {
  const collapsed = !(state.settings || {}).sidebarCollapsed;
  state = await window.shell.setSetting('sidebarCollapsed', collapsed);
  applyAppearance();
  requestAnimationFrame(reportLayout);
}
$('btn-collapse').addEventListener('click', toggleSidebar);
window.shell.onSidebarToggle(toggleSidebar);
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    toggleSidebar();
  }
});
// Drag the sidebar's right edge to resize (persisted on release).
(() => {
  const handle = $('sidebar-resize');
  let dragging = false;
  handle.addEventListener('mousedown', (e) => {
    if ((state.settings || {}).sidebarCollapsed) return;
    dragging = true;
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const w = Math.min(420, Math.max(180, e.clientX));
    const sidebar = $('sidebar');
    sidebar.style.width = w + 'px';
    sidebar.style.flexBasis = w + 'px';
    handle.style.left = (w - 3) + 'px';
    reportLayout();
  });
  document.addEventListener('mouseup', async (e) => {
    if (!dragging) return;
    dragging = false;
    const w = Math.min(420, Math.max(180, e.clientX));
    state = await window.shell.setSetting('sidebarWidth', w);
    applyAppearance();
    requestAnimationFrame(reportLayout);
  });
})();
$('btn-reload').addEventListener('click', () => {
  if (state.activeId) window.shell.reloadAccount(state.activeId);
});
$('btn-popout').addEventListener('click', async () => {
  if (!state.activeId) return;
  state = await window.shell.popOut(state.activeId);
  renderAll();
});
$('btn-split').addEventListener('click', async () => {
  if (state.splitId) {
    state = await window.shell.setSplit(null);
  } else {
    const other = state.accounts.find((a) => a.id !== state.activeId);
    if (!other) return;
    state = await window.shell.setSplit(other.id);
  }
  renderAll();
});
$('btn-split-close').addEventListener('click', async () => {
  state = await window.shell.setSplit(null);
  renderAll();
});
$('split-picker').addEventListener('change', async (e) => {
  state = await window.shell.setSplit(e.target.value);
  renderAll();
});
$('btn-top').addEventListener('click', async () => {
  state = await window.shell.toggleTop();
  renderMain();
});

// ---------- in-page find (Ctrl+F) ----------

function openFindBar() {
  $('findbar').classList.remove('hidden');
  requestAnimationFrame(reportLayout);
  $('find-input').focus();
  $('find-input').select();
  if ($('find-input').value) window.shell.findStart($('find-input').value, true);
}
function closeFindBar() {
  $('findbar').classList.add('hidden');
  $('find-count').textContent = '';
  window.shell.findStop();
  requestAnimationFrame(reportLayout);
}
let findTimer = null;
$('find-input').addEventListener('input', () => {
  clearTimeout(findTimer);
  findTimer = setTimeout(() => {
    const text = $('find-input').value;
    if (text) window.shell.findStart(text, true);
    else { $('find-count').textContent = ''; window.shell.findStop(); }
  }, 200);
});
$('find-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    window.shell.findStart($('find-input').value, !e.shiftKey);
  } else if (e.key === 'Escape') {
    closeFindBar();
  }
});
$('find-next').addEventListener('click', () =>
  window.shell.findStart($('find-input').value, true));
$('find-prev').addEventListener('click', () =>
  window.shell.findStart($('find-input').value, false));
$('find-close').addEventListener('click', closeFindBar);
window.shell.onFindOpen(openFindBar);
window.shell.onFindResult(({ active, total }) => {
  $('find-count').textContent = total ? `${active} / ${total}` : '无结果';
});

window.shell.onBadge(({ id, has }) => {
  if (has) badges.add(id); else badges.delete(id);
  renderAccounts();
});
window.shell.onSleeping(({ id, sleeping: isSleeping }) => {
  if (isSleeping) sleeping.add(id); else sleeping.delete(id);
  renderAccounts();
});
window.shell.onPopped(({ id, popped: isPopped }) => {
  if (isPopped) popped.add(id); else popped.delete(id);
  renderAll();
});
window.shell.onActivated(async () => {
  state = await window.shell.getState();
  badges.delete(state.activeId);
  renderAll();
});

let toastTimer = null;
function showToast(message, isError, ms) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', !!isError);
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms || (isError ? 12000 : 5000));
}
window.shell.onXrayNotice(({ level, message }) => {
  showToast(message, level === 'error');
});
window.shell.onToast(({ level, message }) => {
  showToast(message, level === 'error');
});
window.shell.onAvatar((avatars) => {
  state.avatars = avatars;
  renderAccounts();
});
window.shell.onExit(({ id, ip }) => {
  const a = accountById(id);
  if (a) a.exitIp = ip;
});
setInterval(renderAccounts, 60 * 1000); // reset countdowns tick
window.shell.onLoginExpiry((expiry) => {
  state.loginExpiry = expiry;
  renderAccounts();
});
window.shell.onUpdateAvailable(({ version, notes, popup }) => {
  state.update = { version, notes };
  renderUpdateBanner();
  if (popup && version !== dismissedUpdateVersion) {
    openUpdatePopup(version, notes);
  } else if (!popup) {
    showToast(`发现新版 v${version}，点侧边栏「立即更新」升级`);
  }
});
window.shell.onUpdateProgress(({ phase }) => {
  const btn = $('banner-update');
  if (btn) btn.textContent = phase;
  const msg = $('s-update-msg');
  if (msg) msg.textContent = phase;
  const updStatus = $('upd-status');
  if (updStatus) updStatus.textContent = phase;
});

// ---------- lock screen / boot ----------

async function tryUnlock() {
  const res = await window.shell.unlock($('lock-input').value);
  if (!res.ok) {
    $('lock-error').textContent = '密码不正确';
    $('lock-input').select();
    return;
  }
  state = res.state;
  $('lock-screen').classList.add('hidden');
  renderAll();
  if (queuedUpdatePopup && queuedUpdatePopup.version !== dismissedUpdateVersion) {
    const q = queuedUpdatePopup;
    queuedUpdatePopup = null;
    openUpdatePopup(q.version, q.notes);
  }
}
$('lock-btn').addEventListener('click', tryUnlock);
$('lock-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') tryUnlock();
});

(async () => {
  state = await window.shell.getState();
  (state.sleeping || []).forEach((id) => sleeping.add(id));
  (state.popped || []).forEach((id) => popped.add(id));
  if (state.locked) {
    $('lock-screen').classList.remove('hidden');
    $('lock-input').focus();
  }
  renderAll();
  if (state.xrayError) showToast(state.xrayError, true);
})();
