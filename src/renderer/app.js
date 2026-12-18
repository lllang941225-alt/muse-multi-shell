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

const $ = (id) => document.getElementById(id);
const accountById = (id) => state.accounts.find((a) => a.id === id) || null;

// ---------- appearance (theme / background) ----------

const BG_PRESET_LABELS = [
  ['default', '默认'], ['ocean', '海蓝'], ['sunset', '晚霞'], ['forest', '森绿'],
  ['night', '暗夜'], ['white', '纯白'], ['black', '纯黑'], ['custom', '自定义'],
];
let bgImageCache = { stamp: null, dataUrl: null };

function applyAppearance() {
  const s = state.settings || {};
  const root = document.documentElement;
  if (s.theme === 'light' || s.theme === 'dark') root.dataset.theme = s.theme;
  else delete root.dataset.theme; // follow system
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

function subLabel(a) {
  const parts = [];
  if (popped.has(a.id)) parts.push('独立窗口中');
  else if (sleeping.has(a.id) && a.id !== state.activeId && a.id !== state.splitId) {
    parts.push('已休眠');
  }
  if (a.proxyMode === 'vless') {
    parts.push(a.nodeSummary ? `节点 ${a.nodeSummary}` : 'VLESS 节点');
  } else if (a.proxy && a.proxy.host && a.proxyMode !== 'direct') {
    parts.push(`代理 ${a.proxy.host}:${a.proxy.port}`);
  }
  return parts.join(' · ') || 'muse.ai';
}

function renderAccounts() {
  const list = $('account-list');
  list.innerHTML = '';
  state.accounts.forEach((a, i) => {
    const el = document.createElement('div');
    el.className = 'account'
      + (a.id === state.activeId ? ' active' : '')
      + (sleeping.has(a.id) && a.id !== state.activeId ? ' sleeping' : '')
      + (badges.has(a.id) ? ' flash' : '');
    el.draggable = true;
    el.dataset.index = i;
    const shared = (state.sharedExit || []).includes(a.id);
    const expiry = expiryLabel(a);
    el.innerHTML = `
      <div class="avatar" style="background:${a.color}">${escapeHtml(a.name.slice(0, 1))}
        ${badges.has(a.id) ? '<span class="badge"></span>' : ''}
      </div>
      <div class="account-meta">
        <div class="account-name">${escapeHtml(a.name)}${shared
          ? '<span class="warn-dot" title="与另一个账号共用同一出口，可能串 IP / 连坐">⚠</span>' : ''}</div>
        <div class="account-sub">${escapeHtml(subLabel(a))}</div>
        ${expiry ? `<div class="account-sub ${expiry.cls}">${escapeHtml(expiry.text)}</div>` : ''}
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
    list.appendChild(el);
  });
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
  const themeMode = s.theme || 'system';
  const bgPreset = s.bgPreset || 'default';
  const themeBtn = (mode, label) =>
    `<button data-theme-mode="${mode}" class="${themeMode === mode ? 'on' : ''}">${label}</button>`;
  const swatches = BG_PRESET_LABELS.map(([key, label]) =>
    `<button class="bg-swatch ${bgPreset === key ? 'selected' : ''}" data-bg="${key}"
       ${key === 'custom' && bgImageCache.dataUrl
         ? `style="background-image:url(&quot;${bgImageCache.dataUrl}&quot;)"` : ''}
       title="${label}"><span>${label}</span></button>`).join('');
  openModal(`
    <h2>设置与备份</h2>
    <h3>外观</h3>
    <label>主题</label>
    <div class="segmented" id="s-theme">
      ${themeBtn('system', '跟随系统')}${themeBtn('light', '浅色')}${themeBtn('dark', '深色')}
    </div>
    <label>背景</label>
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
    <h3>通用</h3>
    ${toggle('closeToTray', '关闭窗口时最小化到托盘', '红按钮只是藏到右下角托盘，托盘图标右键「退出」才真退出；关掉此项红按钮直接退出。')}
    ${toggle('globalShortcut', '全局快捷键 Ctrl+Alt+M 显示/隐藏窗口')}
    ${toggle('openAtLogin', '开机自启')}
    ${toggle('alwaysOnTop', '窗口置顶')}
    ${toggle('externalInBrowser', '外部链接在系统浏览器打开', '页面里点非 muse.ai 的链接时；关掉则在壳内打开。登录弹窗不受影响。')}
    <h3>通知与休眠</h3>
    ${toggle('notifyReply', '后台账号有新回复时弹系统通知', '点击通知直接切到那个账号；正在看的账号不通知。')}
    ${toggle('notifySound', '通知带提示音')}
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
    } else {
      $('s-update-msg').textContent = `已是最新版（v${res.current}）。`;
      $('s-apply-update').classList.add('hidden');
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
  const markTheme = () => document.querySelectorAll('[data-theme-mode]').forEach((b) =>
    b.classList.toggle('on', b.dataset.themeMode === (state.settings || {}).theme));
  const markBg = () => document.querySelectorAll('.bg-swatch').forEach((b) =>
    b.classList.toggle('selected', b.dataset.bg === (state.settings || {}).bgPreset));
  document.querySelectorAll('[data-theme-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state = await window.shell.setSetting('theme', btn.dataset.themeMode);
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

// ---------- wire up ----------

$('btn-close').addEventListener('click', () => window.shell.close());
$('btn-min').addEventListener('click', () => window.shell.minimize());
$('btn-max').addEventListener('click', () => window.shell.toggleMaximize());
$('btn-add').addEventListener('click', () => openAccountModal(null));
$('btn-batch').addEventListener('click', openBatchModal);
$('btn-settings').addEventListener('click', openSettingsModal);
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
window.shell.onLoginExpiry((expiry) => {
  state.loginExpiry = expiry;
  renderAccounts();
});
window.shell.onUpdateAvailable(({ version, notes }) => {
  state.update = { version, notes };
  renderUpdateBanner();
  showToast(`发现新版 v${version}，点侧边栏「立即更新」升级`);
});
window.shell.onUpdateProgress(({ phase }) => {
  const btn = $('banner-update');
  if (btn) btn.textContent = phase;
  const msg = $('s-update-msg');
  if (msg) msg.textContent = phase;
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
