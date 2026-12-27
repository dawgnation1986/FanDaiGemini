// FanDaiGemini 图片模型桥 - 弹窗
const $ = (id) => document.getElementById(id);

const CHIPS = [
  { name: '__Secure-1PSID', key: 'hasPsid', label: '主登录' },
  { name: 'OSID', key: 'hasOsid', label: 'gemini 专用' },
  { name: '__Secure-1PSIDTS', key: 'hasPsidTs', label: '续期' },
  { name: 'SAPISID', key: 'hasSapisid', label: '签名' },
];

function setPill(cls, text) {
  $('pill').className = 'pill ' + cls;
  $('pill-text').textContent = text;
}

function fmtTime(ts) {
  if (!ts) return '从未';
  const d = new Date(ts);
  const now = Date.now();
  const diff = Math.round((now - ts) / 1000);
  let ago;
  if (diff < 60) ago = `${Math.max(0, diff)} 秒前`;
  else if (diff < 3600) ago = `${Math.floor(diff / 60)} 分钟前`;
  else if (diff < 86400) ago = `${Math.floor(diff / 3600)} 小时前`;
  else ago = `${Math.floor(diff / 86400)} 天前`;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}（${ago}）`;
}

function render(state) {
  if (!state) return;
  const { settings, lastSync, live } = state;

  // 关键 cookie 实时探测
  $('chips').innerHTML = CHIPS.map((c) => {
    const has = !!live[c.key];
    return `<span class="chip ${has ? 'yes' : ''}" title="${c.label}"><span class="dot"></span>${c.name}</span>`;
  }).join('');
  const tip = $('live-tip');
  if (live.ready) {
    tip.className = 'tip ok';
    tip.textContent = `当前浏览器已具备 Gemini 登录态（共 ${live.cookieCount} 个相关 cookie）`;
  } else if (live.hasPsid && !live.hasOsid) {
    tip.className = 'tip';
    tip.textContent = '缺少 gemini.google.com 专用的 OSID：点下方按钮打开 gemini.google.com 后会自动补上并同步。';
  } else {
    tip.className = 'tip';
    tip.textContent = '当前浏览器还没登录 Gemini：点下方按钮打开 gemini.google.com 登录即可。';
  }

  $('server').textContent = settings.serverUrl;
  if (!lastSync) {
    setPill('warn', '等待同步');
    $('login').textContent = '-';
    $('last').textContent = '从未';
    $('count').textContent = '-';
    $('err').hidden = true;
  } else {
    $('last').textContent = fmtTime(lastSync.at);
    $('count').textContent = `${lastSync.cookieCount || 0} 个`;
    if (lastSync.ok && lastSync.ready) {
      setPill('ok', '已同步');
      $('login').textContent = '已就绪';
      $('err').hidden = true;
      if (lastSync.serverVersion) {
        $('server').textContent = `${settings.serverUrl}（v${lastSync.serverVersion}${lastSync.serverEngine === 'mock' ? ' / mock' : ''}）`;
      }
    } else if (lastSync.ok && !lastSync.ready) {
      setPill('warn', '缺少登录态');
      $('login').textContent = '缺少 cookie';
      $('err').hidden = false;
      const miss = [...(lastSync.missingCritical || []), ...(lastSync.missingRequired || [])].join('、');
      $('err').textContent = `已连上本地服务，但缺少关键 cookie：${miss || '未知'}。请打开 gemini.google.com 登录后等待自动同步。`;
    } else {
      setPill('bad', '服务未连接');
      $('login').textContent = '无法同步';
      $('err').hidden = false;
      $('err').textContent = lastSync.error || '无法连接本地服务，请确认已运行 start-server.bat。';
    }
  }

  $('server-input').value = settings.serverUrl;
  $('authuser').value = String(settings.authuser || 0);
}

async function refresh() {
  try {
    const st = await chrome.runtime.sendMessage({ type: 'get-state' });
    render(st);
  } catch (e) {
    setPill('bad', '后台未响应');
  }
}

$('btn-sync').addEventListener('click', async () => {
  const btn = $('btn-sync');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '同步中…';
  try {
    await chrome.runtime.sendMessage({ type: 'sync-now' });
    await refresh();
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
});

$('btn-open').addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://gemini.google.com/image' });
});

$('btn-console').addEventListener('click', async () => {
  const st = await chrome.runtime.sendMessage({ type: 'get-state' });
  const url = (st && st.settings && st.settings.serverUrl ? st.settings.serverUrl : 'http://127.0.0.1:8787') + '/';
  chrome.tabs.create({ url });
});

$('btn-save').addEventListener('click', async () => {
  const btn = $('btn-save');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    await chrome.runtime.sendMessage({
      type: 'save-settings',
      serverUrl: $('server-input').value,
      authuser: Number($('authuser').value),
    });
    await refresh();
  } finally {
    btn.disabled = false;
    btn.textContent = '保存并同步';
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.lastSync || changes.serverUrl || changes.authuser)) refresh();
});

refresh();
// 弹窗开着时每 3 秒刷新一次实时 cookie 状态（例如用户刚在另一个标签页登录完）
setInterval(refresh, 3000);