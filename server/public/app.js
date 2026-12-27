/* FanDaiGemini 控制台脚本：侧边栏视图切换、状态轮询、在线生图/改图、一键复制 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const VIEWS = ['overview', 'generate', 'edit', 'api', 'jobs', 'status'];

  const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));

  const fmtTime = (ts) => {
    if (!ts) return '-';
    const d = new Date(ts);
    return d.toTimeString().slice(0, 8);
  };

  const fmtDateTime = (iso) => {
    if (!iso) return '-';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
  };

  // ---------------- 主题（浅色 / 跟随系统 / 深色） ----------------

  const THEME_KEY = 'fd-theme';

  function applyTheme(v) {
    const root = document.documentElement;
    if (v === 'light' || v === 'dark') root.dataset.theme = v;
    else delete root.dataset.theme;
    const sel = $('theme');
    if (sel) sel.value = v;
  }

  let theme = 'system';
  try { theme = localStorage.getItem(THEME_KEY) || 'system'; } catch (e) { /* ignore */ }
  applyTheme(theme);

  $('theme').addEventListener('change', (e) => {
    const v = e.target.value;
    try { localStorage.setItem(THEME_KEY, v); } catch (err) { /* ignore */ }
    applyTheme(v);
  });

  // ---------------- 侧边栏路由 ----------------

  function showView(name) {
    if (!VIEWS.includes(name)) name = 'overview';
    for (const v of VIEWS) {
      const el = $('view-' + v);
      if (el) el.hidden = v !== name;
      const link = document.querySelector('.nav a[data-view="' + v + '"]');
      if (link) {
        if (v === name) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
    }
    const active = $('view-' + name);
    const title = active ? (active.dataset.title || '') : '';
    $('view-title').textContent = title;
    document.title = (title ? title + ' · ' : '') + 'FanDaiGemini 本地图片模型桥';
  }

  window.addEventListener('hashchange', () => {
    showView((location.hash || '#overview').slice(1));
  });
  showView((location.hash || '#overview').slice(1));

  // ---------------- 复制 ----------------

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) { /* 回退 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'clip-fallback';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-copy-target]');
    if (!btn) return;
    const target = $(btn.dataset.copyTarget);
    if (!target) return;
    const text = (target.dataset.copyText || target.textContent || '').trim();
    copyText(text).then((ok) => {
      const old = btn.textContent;
      btn.textContent = ok ? '已复制' : '复制失败';
      btn.classList.toggle('is-copied', ok);
      clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(() => {
        btn.textContent = old;
        btn.classList.remove('is-copied');
      }, 1500);
    });
  });

  // ---------------- 小工具 ----------------

  function setPill(el, cls, text) {
    if (!el) return;
    el.className = 'pill ' + cls;
    el.innerHTML = '<span class="dot"></span><span></span>';
    el.lastElementChild.textContent = text;
  }

  function setNote(el, cls, text) {
    if (!el) return;
    el.className = 'note' + (cls ? ' ' + cls : '');
    el.textContent = text;
  }

  function shotsHtml(items) {
    return (items || []).map((d, i) => {
      const url = escapeHtml(d.url || '');
      return '<div class="shot">' +
        '<a href="' + url + '" target="_blank" rel="noopener"><img src="' + url + '" alt="生成图 ' + (i + 1) + '" loading="lazy"></a>' +
        '<div class="shot-meta"><span>图 ' + (i + 1) + '</span><a href="' + url + '" target="_blank" rel="noopener">打开原图</a></div>' +
        '</div>';
    }).join('');
  }

  // 把文档里的 __ORIGIN__ 占位换成当前页面地址（localhost / 127.0.0.1 / 自定义端口都能对上）
  function fillOrigin() {
    const origin = location.origin;
    document.querySelectorAll('pre.code, #api-base-url').forEach((el) => {
      if (el.textContent.includes('__ORIGIN__')) el.textContent = el.textContent.replace(/__ORIGIN__/g, origin);
    });
  }

  fillOrigin();

  // ---------------- 状态轮询 ----------------

  let lastStatus = null;

  function renderStatus(s) {
    const ck = s.cookie || {};
    const relay = s.relay || {};
    const q = s.queue || {};

    // 顶栏状态胶囊
    if (s.mock) setPill($('pill-engine'), 'info', '离线自检模式');
    else if (s.connected) setPill($('pill-engine'), 'ok', '引擎已连接');
    else setPill($('pill-engine'), 'neutral', '引擎待命');

    if (relay.online) setPill($('pill-relay'), 'ok', '中继在线');
    else setPill($('pill-relay'), 'warn', '中继离线');

    if (ck.ready) setPill($('pill-cookie'), 'ok', '登录态已就绪');
    else setPill($('pill-cookie'), 'warn', '等待扩展同步登录态');

    // 概览卡片
    if (ck.ready) {
      $('c-cookie').textContent = '已就绪';
      $('c-cookie-d').textContent = (ck.cookieCount || 0) + ' 个 cookie · 最近同步 ' + fmtDateTime(ck.savedAtIso);
      if (ck.stale) $('c-cookie-d').textContent += '（超过 ' + ck.staleHours + ' 小时未同步，可能已过期）';
    } else {
      $('c-cookie').textContent = '未就绪';
      const miss = [...(ck.missingCritical || []), ...(ck.missingRequired || [])].join('、');
      $('c-cookie-d').textContent = ck.cookieCount ? ('缺少：' + miss) : '请加载 extension 目录的扩展并登录 gemini.google.com';
    }

    if (s.mock) {
      $('c-engine').textContent = 'mock';
      $('c-engine-d').textContent = '离线自检，不访问 Gemini';
    } else {
      $('c-engine').textContent = 'gemini-web';
      $('c-engine-d').textContent = s.connected ? '已连接 Gemini 网页会话' : '首次调用时初始化';
    }

    $('c-relay').textContent = relay.online ? '在线' : '离线';
    $('c-relay-d').textContent = '任务 ' + (relay.jobs || 0) + ' · 成功 ' + (relay.ok || 0) + ' · 失败 ' + (relay.failed || 0) + ' · 超时 ' + (relay.timeouts || 0);

    $('c-queue').textContent = q.active > 0 ? ('进行中 ' + q.active + ' · 排队 ' + q.pending) : (q.pending > 0 ? '排队 ' + q.pending : '空闲');
    $('c-queue-d').textContent = '累计成功 ' + (q.totalOk || 0) + ' · 失败 ' + (q.totalFailed || 0);

    // 概览：Base URL / 鉴权 / 横幅
    $('base-url').textContent = location.origin + '/v1';
    $('auth-state').textContent = s.config && s.config.apiKeyRequired ? 'Bearer API Key（已设置）' : '本机免密';
    const banner = $('overview-banner');
    if (!relay.online) {
      banner.className = 'banner warn';
      banner.textContent = '扩展中继离线：确认 Edge 开着、扩展已启用，并保留一个已登录的 gemini.google.com 标签页。';
    } else if (!ck.ready) {
      banner.className = 'banner warn';
      banner.textContent = '登录态未就绪：在 Edge 里登录 gemini.google.com，扩展会自动同步。';
    } else {
      banner.className = 'banner ok';
      banner.textContent = '一切就绪：扩展中继在线，Gemini 登录态已同步。';
    }

    if (s.version) $('ver').textContent = 'v' + s.version;
  }

  function renderJobs(s) {
    const tb = $('jobs');
    const jobs = s.jobs || [];
    if (!jobs.length) {
      tb.innerHTML = '<tr><td colspan="7" class="note">还没有任务</td></tr>';
      return;
    }
    tb.innerHTML = jobs.map((j) => {
      const stateText = j.state === 'succeeded' ? '成功' : j.state === 'failed' ? '失败' : (j.state === 'running' ? '进行中' : '排队');
      const stateCls = j.state === 'succeeded' ? 'ok' : j.state === 'failed' ? 'bad' : 'info';
      const dur = j.durationMs ? (j.durationMs / 1000).toFixed(1) + 's' : '-';
      let out = '';
      if (j.state === 'succeeded' && j.images && j.images.length) {
        out = j.images.map((im, i) =>
          '<a href="' + escapeHtml(im.urlPath) + '" target="_blank" rel="noopener">图' + (i + 1) + ' ' + (im.width || '?') + 'x' + (im.height || '?') + '</a>'
        ).join(' ');
      } else if (j.state === 'failed') {
        out = escapeHtml(j.error ? j.error.message : '失败');
      } else {
        out = escapeHtml(j.stage || '');
      }
      return '<tr>' +
        '<td>' + fmtTime(j.createdAt) + '</td>' +
        '<td>' + (j.kind === 'edit' ? '改图' : '文生图') + '</td>' +
        '<td><span class="pill ' + stateCls + '">' + stateText + '</span></td>' +
        '<td>' + dur + '</td>' +
        '<td>' + escapeHtml(j.aspectRatio || '自动') + '</td>' +
        '<td class="prompt">' + escapeHtml(j.promptPreview || '') + '</td>' +
        '<td class="' + (j.state === 'failed' ? 'err' : '') + '">' + out + '</td>' +
        '</tr>';
    }).join('');
  }

  function renderRecent(s) {
    const box = $('recent-shots');
    if (!box) return;
    const images = [];
    for (const j of (s.jobs || [])) {
      if (j.state !== 'succeeded' || !j.images || !j.images.length) continue;
      for (const im of j.images) {
        images.push({ url: im.urlPath, w: im.width, h: im.height });
        if (images.length >= 4) break;
      }
      if (images.length >= 4) break;
    }
    if (!images.length) {
      box.innerHTML = '<p class="note">还没有生成记录，去「生图」页试一张。</p>';
      return;
    }
    box.innerHTML = images.map((im, i) => {
      const url = escapeHtml(im.url);
      return '<div class="shot">' +
        '<a href="' + url + '" target="_blank" rel="noopener"><img src="' + url + '" alt="最近生成 ' + (i + 1) + '" loading="lazy"></a>' +
        '<div class="shot-meta"><span>' + (im.w || '?') + 'x' + (im.h || '?') + '</span><a href="' + url + '" target="_blank" rel="noopener">打开原图</a></div>' +
        '</div>';
    }).join('');
  }

  function renderStatusPage(s) {
    const ck = s.cookie || {};
    const relay = s.relay || {};
    const q = s.queue || {};
    const cfg = s.config || {};
    const miss = [
      ...(ck.missingCritical || []).map((n) => n + '（关键）'),
      ...(ck.missingRequired || []).map((n) => n + '（必需）'),
      ...(ck.missingRecommended || []).map((n) => n),
    ];

    $('st-cookie-ready').textContent = ck.ready ? '是' : '否';
    $('st-cookie-count').textContent = String(ck.cookieCount || 0);
    $('st-cookie-time').textContent = fmtDateTime(ck.savedAtIso) + (ck.stale ? '（可能过期）' : '');
    $('st-cookie-fp').textContent = ck.fingerprint || '-';
    $('st-cookie-missing').textContent = miss.length ? miss.join('、') : '无';
    $('st-cookie-sync').textContent = String(ck.syncCount || 0);

    $('st-relay-online').textContent = relay.online ? '在线' : '离线';
    $('st-relay-poll').textContent = relay.lastPollAgoSec == null ? '-' : (relay.lastPollAgoSec + ' 秒前');
    $('st-relay-stats').textContent = [relay.jobs || 0, relay.ok || 0, relay.failed || 0, relay.timeouts || 0].join(' / ');
    $('st-relay-err').textContent = relay.lastError || '无';
    $('st-queue').textContent = '进行中 ' + (q.active || 0) + ' · 排队 ' + (q.pending || 0) + ' · 成功 ' + (q.totalOk || 0) + ' · 失败 ' + (q.totalFailed || 0);

    $('st-host').textContent = (cfg.host || '-') + ':' + (cfg.port || '-');
    $('st-relaymode').textContent = cfg.relayMode || '-';
    $('st-temp').textContent = cfg.temporaryChat ? '开启（临时对话）' : '关闭';
    $('st-timeout').textContent = (cfg.jobTimeoutMs || 0) + ' ms';
    $('st-max').textContent = String(cfg.maxImagesPerRequest || '-');
    $('st-apikey').textContent = cfg.apiKeyRequired ? '已设置' : '未设置（本机免密）';
    $('st-origins').textContent = cfg.allowAllOrigins ? '允许任意来源' : '仅本机 / 扩展';
    $('st-version').textContent = 'v' + (s.version || '-') + ' · ' + (s.uptimeSec || 0) + ' 秒';

    const mb = $('st-models');
    if (mb) {
      const models = s.models || [];
      mb.innerHTML = models.length
        ? models.map((m) => '<tr><td class="mono">' + escapeHtml(m.id) + '</td><td>' + escapeHtml(m.description || '') + '</td></tr>').join('')
        : '<tr><td colspan="2" class="note">没有模型信息</td></tr>';
    }
  }

  async function refresh() {
    try {
      const r = await fetch('/admin/status', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const s = await r.json();
      lastStatus = s;
      renderStatus(s);
      renderJobs(s);
      renderRecent(s);
      renderStatusPage(s);
    } catch (e) {
      setPill($('pill-engine'), 'bad', '无法连接本地服务');
      setPill($('pill-relay'), 'bad', '中继未知');
      setPill($('pill-cookie'), 'bad', '登录态未知');
    }
  }

  $('jobs-refresh').addEventListener('click', () => { refresh(); });

  // ---------------- 生图 ----------------

  $('gen-go').addEventListener('click', async () => {
    const prompt = $('gen-prompt').value.trim();
    const note = $('gen-note');
    if (!prompt) { setNote(note, 'bad', '请先填写提示词'); return; }
    const btn = $('gen-go');
    btn.disabled = true;
    btn.textContent = '生成中…';
    setNote(note, '', '正在请求 Gemini 生图，请稍候…');
    $('gen-shots').innerHTML = '';
    const body = { model: 'gemini-image', prompt, n: Number($('gen-count').value), response_format: 'url' };
    const ratio = $('gen-ratio').value;
    if (ratio) body.aspect_ratio = ratio;
    const t0 = Date.now();
    try {
      const r = await fetch('/v1/images/generations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + r.status));
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      setNote(note, 'ok', '完成：' + data.data.length + ' 张，尺寸 ' + data.size + '，用时 ' + secs + ' 秒' + (data.backend_model ? '，后端模型 ' + data.backend_model : ''));
      $('gen-shots').innerHTML = shotsHtml(data.data);
    } catch (e) {
      setNote(note, 'bad', '失败：' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '生成图片';
      refresh();
    }
  });

  // ---------------- 改图 ----------------

  let editFiles = [];
  let editPreviews = [];

  function renderEditFiles() {
    const box = $('edit-file-list');
    for (const u of editPreviews) { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } }
    editPreviews = [];
    box.innerHTML = '';
    for (const f of editFiles) {
      const u = URL.createObjectURL(f);
      editPreviews.push(u);
      const chip = document.createElement('div');
      chip.className = 'file-chip';
      const img = document.createElement('img');
      img.className = 'file-thumb';
      img.src = u;
      img.alt = '';
      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = f.name;
      chip.appendChild(img);
      chip.appendChild(name);
      box.appendChild(chip);
    }
    if (!editFiles.length) {
      const empty = document.createElement('p');
      empty.className = 'note';
      empty.textContent = '还没有选择参考图。';
      box.appendChild(empty);
    }
  }

  $('edit-files').addEventListener('change', (e) => {
    const picked = [...(e.target.files || [])];
    const ok = picked.filter((f) => {
      if (f.size > 20 * 1024 * 1024) {
        setNote($('edit-note'), 'bad', '已忽略超过 20MB 的文件：' + f.name);
        return false;
      }
      return true;
    });
    editFiles = ok.slice(0, 4);
    if (picked.length > 4) setNote($('edit-note'), '', '最多 4 张参考图，已保留前 4 张。');
    renderEditFiles();
  });

  $('edit-clear').addEventListener('click', () => {
    editFiles = [];
    $('edit-files').value = '';
    renderEditFiles();
  });

  $('edit-go').addEventListener('click', async () => {
    const prompt = $('edit-prompt').value.trim();
    const note = $('edit-note');
    if (!editFiles.length) { setNote(note, 'bad', '请先选择至少 1 张参考图'); return; }
    if (!prompt) { setNote(note, 'bad', '请填写提示词'); return; }
    const btn = $('edit-go');
    btn.disabled = true;
    btn.textContent = '改图中…';
    setNote(note, '', '正在请求 Gemini 改图，请稍候…');
    $('edit-shots').innerHTML = '';
    const fd = new FormData();
    for (const f of editFiles) fd.append('image', f, f.name);
    fd.append('model', 'gemini-image');
    fd.append('prompt', prompt);
    fd.append('n', $('edit-count').value);
    fd.append('response_format', 'url');
    const ratio = $('edit-ratio').value;
    if (ratio) fd.append('aspect_ratio', ratio);
    const t0 = Date.now();
    try {
      const r = await fetch('/v1/images/edits', { method: 'POST', body: fd });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + r.status));
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      setNote(note, 'ok', '完成：' + data.data.length + ' 张，尺寸 ' + data.size + '，用时 ' + secs + ' 秒');
      $('edit-shots').innerHTML = shotsHtml(data.data);
    } catch (e) {
      setNote(note, 'bad', '失败：' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '开始改图';
      refresh();
    }
  });

  // ---------------- 启动 ----------------

  renderEditFiles();
  refresh();
  setInterval(() => {
    if (document.visibilityState === 'visible') refresh();
  }, 4000);
})();
