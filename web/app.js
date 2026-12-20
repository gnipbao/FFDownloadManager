import { api, isDesktop, onDesktopEvent } from './api.js';
import { initWorkbench } from './workbench.js';

const $ = (selector) => document.querySelector(selector);
const icons = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  'check-circle': '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3v.2"/>',
  spark: '<path d="m12 2 2.8 7.2L22 12l-7.2 2.8L12 22l-2.8-7.2L2 12l7.2-2.8z"/>',
  'arrow-right': '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  folder: '<path d="M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>',
  external: '<path d="M14 3h7v7m0-7L11 13m-1-9H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-5"/>',
  home: '<path d="m3 10 9-7 9 7v10H3zM9 20v-7h6v7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  play: '<path d="m8 4 12 8-12 8z"/>',
  shield: '<path d="m12 3 8 3v6c0 4-4 7-8 9-4-2-8-5-8-9V6z"/><path d="m8 12 3 3 5-6"/>',
  x: '<path d="m6 6 12 12M6 18 18 6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  file: '<path d="M14 2H5v20h14V7zM14 2v5h5M8 12h8M8 16h5"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  retry: '<path d="M3 4v6h6m-6 0a9 9 0 1 1 1 8"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V3H3v13h5"/>',
};
const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${icons[name] || icons.file}</svg>`;
document.querySelectorAll('[data-icon]').forEach((el) => { el.innerHTML = icon(el.dataset.icon); });
const escape = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const active = (task) => ['queued', 'connecting', 'downloading', 'pausing', 'verifying', 'merging'].includes(task.state);
const stateLabels = {queued:'排队中', connecting:'正在连接', downloading:'下载中', pausing:'正在保存进度', paused:'已暂停', verifying:'正在校验文件', merging:'正在合并音视频', completed:'已完成', error:'下载失败'};
const filterLabels = {all:'全部下载', active:'正在下载', paused:'已暂停', completed:'已完成', error:'需要处理'};
let snapshot = {tasks:[], download_directory:'', can_reveal:false, max_active:2};
let desktopPlatform = 'macos';
let connected = false;
let filter = 'all';
let selectedId = null;
let samples = [];
let refreshing = null;
const pending = new Set();
let filenameVersion = 0;
let filenameTimer = null;
let filenameSuggestion = null;
let filenameEdited = false;
let filenameRequest = null;
let mediaPreview = null;
let mediaRequest = null;
let mediaSite = null;
let submitting = false;
let authorizationTarget = null;
let authorizationVersion = 0;
let authorizing = false;

function bytes(n) {
  if (n === null || n === undefined) return '待获取';
  if (n < 1024) return `${n} B`;
  const units = ['KiB','MiB','GiB','TiB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return `${n >= 100 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`;
}
function speed(n) {
  if (n === 0) return ['0', 'MB/s'];
  if (n < 1e6) return [(n / 1000).toFixed(n < 1e5 ? 1 : 0), 'KB/s'];
  return [(n / 1e6).toFixed(n < 1e8 ? 2 : 1), 'MB/s'];
}
function eta(seconds) {
  if (seconds == null) return '';
  if (seconds < 60) return `剩余 ${seconds} 秒`;
  if (seconds < 3600) return `剩余 ${Math.ceil(seconds / 60)} 分钟`;
  return `剩余 ${(seconds / 3600).toFixed(1)} 小时`;
}
function hostname(task) {
  if (task.demo) return '本机回环 · 不代表公网速度';
  try { return new URL(task.url).hostname; } catch { return '未知来源'; }
}
function displayUrl(task) {
  try { const url = new URL(task.url); return `${url.origin}${url.pathname}${url.search ? '?…' : ''}`; } catch { return task.url; }
}
function percentage(task) { return task.total_bytes ? Math.min(100, task.completed_bytes / task.total_bytes * 100) : 0; }
function toast(message, error = false) {
  const node = document.createElement('div');
  node.className = `toast${error ? ' error' : ''}`;
  node.textContent = message;
  $('#toast-container').append(node);
  setTimeout(() => node.remove(), error ? 7000 : 4200);
}
function replacePreservingFocus(element, html) {
  const key = element.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  if (element.innerHTML !== html) element.innerHTML = html;
  if (key) [...element.querySelectorAll('[data-focus-key]')].find((el) => el.dataset.focusKey === key)?.focus({preventScroll:true});
}
function chart() {
  const now = Date.now();
  samples = samples.filter((p) => p.time >= now - 60000);
  const peak = Math.max(1, ...samples.map((p) => p.value));
  const points = samples.map((p) => [Math.max(0, (p.time - now + 60000) / 100), 77 - p.value / peak * 66]);
  const path = points.length ? points.map(([x,y],i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ') : 'M0 77 H600';
  $('#chart-line').setAttribute('d', path);
  $('#chart-area').setAttribute('d', points.length ? `${path} L${points.at(-1)[0]} 80 L${points[0][0]} 80 Z` : '');
  const value = speed(peak === 1 ? 0 : peak);
  $('#chart-scale').textContent = `峰值 ${value.join(' ')}`;
}
function renderOverview() {
  const tasks = snapshot.tasks;
  const running = tasks.filter(active);
  const completed = tasks.filter((t) => t.state === 'completed');
  const currentSpeed = connected ? tasks.reduce((n,t) => n + t.speed_bytes, 0) : 0;
  const [number, unit] = speed(currentSpeed);
  $('#speed-number').textContent = number;
  $('#speed-unit').textContent = unit;
  $('.speed-value').title = `${(currentSpeed * 8 / 1e6).toFixed(2)} Mbps`;
  const connections = tasks.reduce((n,t) => n + t.active_connections, 0);
  $('#speed-caption').textContent = !connected ? '服务未连接，正在自动重试…' : running.length ? `${running.length} 个进行中任务 · ${connections} 个活跃连接${running.some(t => t.demo) ? ' · 含本地体验任务' : ''}` : '内核已就绪，随时开始下一次下载';
  $('#stat-active').textContent = running.length;
  const queued = tasks.filter((t) => t.state === 'queued').length;
  $('#stat-queued').textContent = queued ? `${queued} 项排队 · 最多同时下载 ${snapshot.max_active} 项` : running.length ? '下载正在这台电脑上进行' : '等待新的下载';
  $('#stat-completed').textContent = completed.length;
  $('#stat-size').textContent = `已下载 ${bytes(completed.reduce((n,t) => n + t.completed_bytes, 0))}`;
  $('#pause-all').disabled = !connected || !running.some(t => !['pausing','verifying'].includes(t.state)) || pending.has('all');
  $('#sidebar-folder').disabled = !connected || !snapshot.can_reveal;
  $('#connection-pill').classList.toggle('offline', !connected);
  $('#connection-pill span').textContent = connected ? 'Rust 内核已连接' : '本地服务未连接';
  $('#save-location').textContent = snapshot.download_directory || '等待本地服务连接';
  $('#save-location').title = snapshot.download_directory;
  $('#list-footer-text').textContent = snapshot.download_directory ? `保存到 ${snapshot.download_directory}` : '文件直接保存到你的电脑';
  $('#list-footer-text').title = snapshot.download_directory;
  for (const type of Object.keys(filterLabels)) {
    $(`#count-${type}`).textContent = type === 'all' ? tasks.length : type === 'active' ? running.length : tasks.filter((t) => t.state === type).length;
  }
  chart();
}
function authorizationNeeded(task) {
  return !task.media && (task.authorization_needed || task.state === 'error'
    && /\b(?:401|403)\b/.test(task.error || ''));
}
function actionButton(task) {
  let action, name, label;
  if (['queued','connecting','downloading','merging'].includes(task.state)) { action = 'pause'; name = 'pause'; label = '暂停下载'; }
  else if (task.state === 'paused') { action = authorizationNeeded(task) ? 'authorize' : 'resume'; name = 'play'; label = action === 'authorize' ? '授权后继续' : '继续下载'; }
  else if (task.state === 'error') {
    const reparse = task.media && /\b(?:403|410)\b|媒体地址已失效/.test(task.error || '');
    action = authorizationNeeded(task) ? 'authorize' : reparse ? 'reparse' : 'resume'; name = 'retry'; label = action === 'authorize' ? '授权后重试' : reparse ? '重新解析链接' : '重试下载';
  }
  else if (task.state === 'completed') {
    if (!snapshot.can_reveal) return `<a class="icon-button active-action" href="/api/tasks/${encodeURIComponent(task.id)}/file" download="${escape(task.filename)}" title="保存副本" aria-label="保存副本">${icon('download')}</a>`;
    action = 'reveal'; name = 'folder'; label = desktopPlatform === 'windows' ? '在资源管理器中显示' : '在 Finder 中显示';
  } else { return `<button class="icon-button active-action" disabled title="正在保存或校验文件">${icon('pause')}</button>`; }
  return `<button class="icon-button active-action" data-action="${action}" data-id="${escape(task.id)}" data-focus-key="${escape(task.id)}-${action}" title="${label}" aria-label="${label}：${escape(task.filename)}" ${pending.has(task.id) || !connected ? 'disabled' : ''}>${icon(name)}</button>`;
}
function row(task) {
  const ext = hasExtension(task.filename) ? task.filename.split('.').at(-1).toUpperCase().slice(0,7) : 'FILE';
  const kind = task.demo ? 'demo' : /^(ZIP|RAR|GZ|XZ|7Z|DMG|TAR)$/.test(ext) ? 'archive' : /^(MP4|MOV|MKV|WEBM)$/.test(ext) ? 'video' : '';
  const progress = percentage(task);
  const speedText = task.speed_bytes && connected ? speed(task.speed_bytes).join(' ') : '—';
  return `<article class="task-row" data-task-id="${escape(task.id)}">
    <div class="task-file"><div class="file-type ${kind}">${icon('file')}<span>${escape(ext)}</span></div><div class="file-info"><button class="file-name" data-action="detail" data-id="${escape(task.id)}" data-focus-key="${escape(task.id)}-name" title="${escape(task.filename)}">${escape(task.filename)}</button><div class="file-meta">${task.demo ? '<b class="demo-tag">本地体验</b>' : ''}<span title="${escape(hostname(task))}">${escape(hostname(task))}</span></div></div></div>
    <div class="task-size">${bytes(task.total_bytes)}</div>
    <div class="task-progress"><div class="progress-label"><span class="${task.state}">${stateLabels[task.state] || task.state}</span><span>${task.state === 'completed' ? '100%' : task.total_bytes ? `${progress.toFixed(1)}%` : '—'}</span></div><div class="progress-track ${task.state}"><i data-progress="${progress.toFixed(2)}"></i></div></div>
    <div class="task-speed">${speedText}<small>${task.state === 'downloading' ? eta(task.eta_seconds) : task.state === 'completed' ? '保存在本机' : bytes(task.completed_bytes)}</small></div>
    <div class="row-actions">${actionButton(task)}<button class="icon-button" data-action="detail" data-id="${escape(task.id)}" data-focus-key="${escape(task.id)}-detail" title="任务详情" aria-label="任务详情：${escape(task.filename)}">${icon('more')}</button></div>
  </article>`;
}
function renderTasks() {
  let tasks = snapshot.tasks.filter((t) => filter === 'all' || (filter === 'active' ? active(t) : t.state === filter));
  const query = $('#search').value.toLowerCase().trim();
  if (query) tasks = tasks.filter((t) => `${t.filename} ${hostname(t)}`.toLowerCase().includes(query));
  if ($('#sort').value === 'old') tasks.sort((a,b) => a.created_at - b.created_at);
  if ($('#sort').value === 'name') tasks.sort((a,b) => a.filename.localeCompare(b.filename, 'zh-CN'));
  $('#list-title').textContent = filterLabels[filter];
  $('#list-count').textContent = tasks.length;
  replacePreservingFocus($('#task-list'), tasks.map(row).join(''));
  $('#task-list').querySelectorAll('[data-progress]').forEach((el) => { el.style.width = `${el.dataset.progress}%`; });
  $('#empty-state').hidden = tasks.length > 0;
  const initial = !snapshot.tasks.length && !query;
  $('#empty-title').textContent = query ? '没有找到匹配的文件' : initial ? '暂无下载任务' : `还没有${filterLabels[filter]}的任务`;
  $('#empty-description').textContent = query ? '换一个文件名或下载来源试试。' : initial ? '添加下载链接，文件将保存在本机。' : '切换左侧分类，或添加一个新的下载。';
  $('#empty-actions').hidden = !initial;
  $('#empty-actions').style.display = initial ? '' : 'none';
  if ($('#detail-dialog').open) renderDetail();
}
function render() { renderOverview(); renderTasks(); }

async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const previous = new Map(snapshot.tasks.map((t) => [t.id,t.state]));
      snapshot = await api.snapshot();
      connected = true;
      for (const task of snapshot.tasks) {
        if (previous.has(task.id) && previous.get(task.id) !== 'completed' && task.state === 'completed') toast(`下载完成 · ${task.filename}`);
      }
      const time = Date.now();
      const value = snapshot.tasks.reduce((n,t) => n + t.speed_bytes, 0);
      if (!samples.length || time - samples.at(-1).time >= 800) samples.push({time,value});
    } catch {
      connected = false;
    }
    render();
  })();
  try { await refreshing; } finally { refreshing = null; }
}
async function poll() { await refresh(); setTimeout(poll, 1000); }

function newDialog(url = '') {
  if ($('#authorization-dialog').open) $('#authorization-dialog').close();
  $('#new-form').reset();
  $('#download-authorization').open = false;
  filenameEdited = false;
  $('#form-error').hidden = true;
  $('#download-url').value = url;
  $('#new-dialog').showModal();
  $('#download-url').focus();
  suggestName();
}
function hasExtension(name) {
  const match = name.match(/^.+\.([a-z0-9]{1,12})$/i);
  return !!match && /[a-z]/i.test(match[1]);
}
function completeFilenameInput() {
  const field = $('#download-filename');
  const name = field.value.trim();
  if (name && !hasExtension(name) && filenameSuggestion?.extension) {
    field.value = `${name}.${filenameSuggestion.extension}`;
  }
}
async function resolveFilename(url, version) {
  if (filenameRequest?.version === version) return filenameRequest.promise;
  const promise = (async () => {
    try {
      const info = await api.filename(url);
      if (version !== filenameVersion || !$('#new-dialog').open) return;
      filenameSuggestion = info;
      if (!filenameEdited || !$('#download-filename').value.trim()) {
        $('#download-filename').value = info.filename;
        filenameEdited = false;
      } else if (document.activeElement !== $('#download-filename')) {
        completeFilenameInput();
      }
      $('#filename-hint').textContent = info.extension
        ? `已识别 .${info.extension} · 只填写名称时自动补全后缀`
        : '未能识别文件格式，可手动填写后缀。';
    } catch {
      if (version === filenameVersion && $('#new-dialog').open) {
        $('#filename-hint').textContent = '暂未获取到文件名，可手动填写或直接开始下载。';
      }
    }
  })();
  filenameRequest = {version, promise};
  return promise;
}
function suggestName() {
  clearTimeout(filenameTimer);
  $('#download-cookie').value = '';
  $('#download-headers').value = '';
  $('#platform-cookie').value = '';
  const version = ++filenameVersion;
  filenameSuggestion = null;
  filenameRequest = null;
  mediaPreview = null;
  mediaRequest = null;
  showArticleControls(false);
  mediaSite = mediaPlatform($('#download-url').value, $('#download-mode').value);
  $('#download-authorization').hidden = !!mediaSite;
  $('#download-cookie-origin').textContent = 'Cookie 或请求 Header 仅发送到当前链接的 HTTPS 源站。';
  $('#media-panel').hidden = true;
  $('#media-source').hidden = !mediaSite;
  $('#platform-auth').hidden = !['视频号', '小红书', 'YouTube'].includes(mediaSite);
  $('#youtube-cookie-help').hidden = mediaSite !== 'YouTube';
  if (mediaSite === '视频号') {
    $('#platform-cookie-label').textContent = '元宝登录 Cookie（普通视频号分享链接需要）';
    $('#platform-cookie-hint').textContent = '若链接已包含 token 和 eid，可留空。仅用于本次向元宝请求播放页，不保存。';
  } else if (mediaSite === '小红书') {
    $('#platform-cookie-label').textContent = '小红书网页 Cookie（页面要求登录时填写）';
    $('#platform-cookie-hint').textContent = '仅用于本次向小红书请求笔记页，不保存。请使用刚复制的完整分享链接。';
  } else if (mediaSite === 'YouTube') {
    $('#platform-cookie-label').textContent = 'YouTube 网页 Cookie（可选，提示登录或验证时填写）';
    $('#platform-cookie-hint').textContent = '仅用于本次向 YouTube 解析，不保存、不发送给视频 CDN。请在浏览器中先确认此视频可播放；无需填写账号密码。';
  }
  $('#form-error').hidden = true;
  $('#parse-video').disabled = false;
  const audioLink = isMusicPlatform(mediaSite);
  const genericLink = mediaSite === '网页资源';
  $('#parse-video').textContent = audioLink ? '解析音频' : genericLink ? '解析资源' : '解析视频';
  $('#media-panel').setAttribute('aria-label', audioLink ? '音频解析结果' : genericLink ? '资源解析结果' : '视频解析结果');
  $('#media-panel .media-eyebrow').textContent = audioLink ? '音频信息' : genericLink ? '资源信息' : '视频信息';
  updateSubmitButton();
  const field = $('#download-filename');
  if (!filenameEdited) field.value = '';
  field.placeholder = '粘贴链接后自动识别文件名和后缀';
  $('#filename-hint').textContent = '后缀会根据下载文件自动补全。';
  if (mediaSite) {
    $('#media-source-label').textContent = genericLink ? '网页媒体或文件资源链接' : `${mediaSite} ${audioLink ? '音频' : '视频'}链接`;
    field.placeholder = audioLink ? '解析后自动填写音频名称' : genericLink ? '解析后自动填写资源名称' : '解析后自动填写视频名称';
    $('#filename-hint').textContent = audioLink ? '自动读取网页播放音频并识别文件格式。' : genericLink ? '识别网页中的视频、音频或直接文件，再选择下载格式。' : '解析视频后选择清晰度和文件格式。';
    return;
  }
  const raw = videoUrl($('#download-url').value);
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return;
    $('#download-cookie-origin').textContent = url.protocol === 'https:'
      ? `Cookie 或请求 Header 仅发送到 ${url.origin}。`
      : '下载授权仅支持 HTTPS 链接，HTTP 下载不能附带 Cookie 或请求 Header。';
    field.placeholder = decodeURIComponent(url.pathname.split('/').at(-1)) || '正在识别文件名…';
    $('#filename-hint').textContent = '正在识别文件名和格式…';
    filenameTimer = setTimeout(() => resolveFilename(raw, version), 450);
  } catch { /* The download form reports invalid URLs on submission. */ }
}

function videoPlatform(raw) {
  try {
    const url = new URL(videoUrl(raw));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const host = url.hostname;
    const path = url.pathname;
    if (path.toLowerCase().endsWith('.m3u8')) return 'HLS';
    const main = (...domains) => domains.some(domain => [domain, `www.${domain}`, `m.${domain}`].includes(host));
    const short = /^\/[a-zA-Z0-9_-]+\/?$/;
    if (url.protocol === 'https:' && url.hostname === 'music.douyin.com' && url.pathname === '/qishui/share/track') return '汽水音乐';
    if (url.protocol === 'https:' && ['suno.com', 'www.suno.com'].includes(host)
      && /^\/song\/[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}\/?$/.test(path)) return 'Suno';
    if ((main('youtube.com') || host === 'music.youtube.com') && (path === '/watch' && url.searchParams.getAll('v').some(Boolean) || /^\/(?:shorts|embed|live)\/[\w-]+\/?$/.test(path))
      || ['youtu.be', 'www.youtu.be'].includes(host) && short.test(path)
      || ['youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(host) && /^\/embed\/[\w-]+\/?$/.test(path)) return 'YouTube';
    if (main('bilibili.com') && /^\/(?:video|bangumi\/play)\/[\w-]+\/?$/.test(path)
      || ['b23.tv', 'www.b23.tv'].includes(host) && short.test(path)
      || ['bilibili.tv', 'www.bilibili.tv'].includes(host) && /^\/(?:[a-z]{2}\/)?video\/[\w-]+\/?$/.test(path)) return 'Bilibili';
    if (main('douyin.com') && (/^\/video\/\d+\/?$/.test(path) || url.searchParams.getAll('modal_id').some(id => /^\d+$/.test(id)))
      || ['iesdouyin.com', 'www.iesdouyin.com'].includes(host) && /^\/share\/video\/\d+\/?$/.test(path)
      || host === 'v.douyin.com' && short.test(path)) return '抖音';
    if (main('xiaohongshu.com') && /^\/(?:explore|discovery\/item)\/[\w-]+\/?$/.test(path)
      || ['xhslink.com', 'www.xhslink.com', 'xhslink.cn', 'www.xhslink.cn'].includes(host) && /^\/(?:[ao]\/)?[\w-]+\/?$/.test(path)) return '小红书';
    if (host === 'weixin.qq.com' && /^\/sph\/[\w-]+\/?$/.test(path)
      || host === 'channels.weixin.qq.com' && path.startsWith('/finder-preview/pages/')) return '视频号';
    if (main('tiktok.com') && (/^\/@[^/]+\/video\/\d+\/?$/.test(path) || /^\/t\/[\w-]+\/?$/.test(path))
      || ['vm.tiktok.com', 'vt.tiktok.com'].includes(host) && short.test(path)) return 'TikTok';
    if (main('instagram.com') && /^\/(?:p|reel|reels|tv)\/[\w-]+\/?$/.test(path)) return 'Instagram';
    if ((main('x.com', 'twitter.com') || ['mobile.x.com', 'mobile.twitter.com'].includes(host))
      && (/^\/(?:[^/]+\/status|i\/web\/status|i\/status)\/\d+(?:\/(?:video|photo)\/\d+)?\/?$/.test(path)
        || /^\/i\/article\/\d{1,20}\/?$/.test(path))) return 'X';
    if ((main('reddit.com') || ['old.reddit.com', 'new.reddit.com'].includes(host)) && /^\/(?:r\/[^/]+\/)?comments\/[\w-]+(?:\/|$)/.test(path)
      || ['redd.it', 'www.redd.it'].includes(host) && short.test(path)) return 'Reddit';
    if (((main('kuaishou.com', 'chenzhongtech.com') || host === 'v.m.chenzhongtech.com') && /^\/(?:short-video|photo|video|fw\/photo)\/[\w-]+\/?$/.test(path))
      || host === 'v.kuaishou.com' && short.test(path)) return '快手';
    if (host === 'm.weibo.cn' && /^\/(?:status|detail)\/[\w-]+\/?$/.test(path)
      || ['weibo.com', 'www.weibo.com'].includes(host) && (/^\/\d+\/[\w-]+\/?$/.test(path) || /^\/tv\/show\/\d+:[a-fA-F0-9]+\/?$/.test(path))
      || host === 'video.weibo.com' && /^\/show\/?$/.test(path) && url.searchParams.getAll('fid').some(id => /^\d+:[a-fA-F0-9]+$/.test(id))) return '微博';
    if (main('acfun.cn') && /^\/v\/ac\d+(?:_\d+)?\/?$/.test(path)) return 'AcFun';
    if (['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'].includes(host) && /^\/(?:\d+(?:\/[a-fA-F0-9]{10})?|video\/\d+|channels\/[\w-]+\/\d+|groups\/[\w-]+\/videos\/\d+)\/?$/.test(path)) return 'Vimeo';
    if (['dailymotion.com', 'www.dailymotion.com'].includes(host) && /^\/(?:video|embed\/video)\/[\w-]+\/?$/.test(path)
      || host === 'dai.ly' && short.test(path)) return 'Dailymotion';
    if (['streamable.com', 'www.streamable.com'].includes(host) && /^\/(?:[es]\/)?[\w-]+\/?$/.test(path)
      || ['streamable.com', 'www.streamable.com'].includes(host) && /^\/s\/[\w-]+\/[\w-]+\/?$/.test(path)) return 'Streamable';
    if (main('imgur.com') && /^\/(?:[^/]+-)?[a-zA-Z0-9]{5,10}(?:\.(?:gifv|mp4))?\/?$/.test(path)
      || host === 'i.imgur.com' && /^\/[a-zA-Z0-9]{5,10}\.gifv$/.test(path)) return 'Imgur';
    if (['cctv.com','cntv.cn','cntv.com'].some(domain => host === domain || host.endsWith(`.${domain}`)) && /\.(?:shtml|html)$/.test(path)) return '央视网';
    if (main('ixigua.com') && /^\/(?:video\/)?\d+\/?$/.test(path)) return '西瓜视频';
    if (['pearvideo.com','www.pearvideo.com'].includes(host) && /^\/video_\d+\/?$/.test(path)) return '梨视频';
    if (['archive.org','www.archive.org'].includes(host) && /^\/(?:details|embed)\/[\w-]+(?:\/|$)/.test(path)) return 'Archive.org';
    if (['ted.com','www.ted.com','embed.ted.com','embed-ssl.ted.com'].includes(host) && /^\/talks\/(?:lang\/[^/]+\/)?[\w-]+\/?$/.test(path)) return 'TED';
    if (host === 'commons.wikimedia.org') {
      const title = path.startsWith('/wiki/') ? decodeURIComponent(path.slice(6)) : path === '/w/index.php' ? url.searchParams.get('title') || '' : '';
      if (/^File:.+\.(?:mp4|webm|ogv|ogg|oga|wav|flac|mp3|m4a|opus|mov|avi|mpeg|mpg)$/i.test(title)) return 'Wikimedia Commons';
    }
    if (['bsky.app','www.bsky.app','main.bsky.dev'].includes(host) && /^\/profile\/[^/]+\/post\/[\w-]+\/?$/.test(path)) return 'Bluesky';
    if (['framatube.org','video.blender.org','peertube.tv','peertube2.cpy.re','tilvids.com','diode.zone','makertube.net','media.fsfe.org','peertube.debian.social'].includes(host)
      && /^\/(?:w|videos\/(?:watch|embed))\/(?:[a-zA-Z0-9]{22}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})\/?$/.test(path)) return 'PeerTube';
    if (['medal.tv', 'www.medal.tv'].includes(host) && /^\/games\/[a-zA-Z0-9_-]{1,128}\/clips\/[a-zA-Z0-9_-]{1,128}\/?$/.test(path)) return 'Medal';
    if (['9gag.com', 'www.9gag.com'].includes(host) && /^\/gag\/[a-zA-Z0-9_-]{1,128}\/?$/.test(path)) return '9GAG';
    if (tumblrPost(url)) return 'Tumblr';
    if (['mastodon.social','mastodon.online','mstdn.social','mas.to','fosstodon.org','infosec.exchange','tech.lgbt'].includes(host) && mastodonPost(url)) return 'Mastodon';
    if (bandcampTrack(url)) return 'Bandcamp';
    if (['soundcloud.com','www.soundcloud.com','m.soundcloud.com'].includes(host)
      && /^\/[a-zA-Z0-9_-]{1,200}\/[a-zA-Z0-9_-]{1,200}\/?$/.test(path)
      && !['search','discover','you','stations','settings'].includes(path.split('/')[1])
      && !['tracks','sets','albums','reposts','likes','spotlight','comments'].includes(path.split('/')[2])
      && !url.searchParams.has('secret_token') && !url.searchParams.has('oauth_token')) return 'SoundCloud';
    if (sohuPage(url)) return '搜狐视频';
    if (host === 'haokan.baidu.com' && /^\/v\/?$/.test(path) && url.searchParams.getAll('vid').some(id => /^\d{1,24}$/.test(id))) return '好看视频';
    if (['clyp.it','www.clyp.it'].includes(host) && /^\/[a-z0-9]{8}\/?$/.test(path)) return 'Clyp';
    if (['audioboom.com','www.audioboom.com'].includes(host) && /^\/(?:posts|boos)\/\d{1,20}(?:-[^/]*|\.mp3)?\/?$/.test(path)) return 'AudioBoom';
    if (['audius.co','www.audius.co'].includes(host) && audiusTrack(url)) return 'Audius';
    if (['huya.com','www.huya.com'].includes(host) && /^\/video\/play\/\d{1,24}\.html\/?$/.test(path)) return '虎牙点播';
    if (['163.com','www.163.com','m.163.com'].includes(host) && /^\/v\/video\/V[a-zA-Z0-9]{1,31}\.html\/?$/.test(path)) return '网易新闻';
    if (['rumble.com','www.rumble.com'].includes(host) && (/^\/v[a-z0-9]+(?:-[a-zA-Z0-9_.-]+)?\.html\/?$/.test(path)
      || /^\/embed\/(?:[a-z0-9]+\.)?[a-z0-9]{1,24}\/?$/.test(path))) return 'Rumble';
    if (['odysee.com','www.odysee.com','lbry.tv','www.lbry.tv'].includes(host) && odyseePage(url)) return 'Odysee';
    if (['ok.ru','www.ok.ru','m.ok.ru','odnoklassniki.ru','www.odnoklassniki.ru'].includes(host)
      && /^\/(?:video|videoembed|web-api\/video\/moviePlayer)\/\d+(?:-\d+)?\/?$/.test(path)
      && path.replace(/\/$/, '').split('/').at(-1).length <= 40) return 'OK.ru';
    return null;
  } catch { return null; }
}

function mastodonPost(url) {
  const path = decodeURIComponent(url.pathname);
  return /^\/@[a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]+)?\/\d{1,32}\/?$/.test(path)
    || /^\/users\/[a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]+)?\/statuses\/\d{1,32}\/?$/.test(path);
}

function tumblrPost(url) {
  const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
  let blog, id;
  if (['tumblr.com','www.tumblr.com'].includes(url.hostname)) {
    if (parts[0] === 'blog' && parts[1] === 'view') [, , blog, id] = parts;
    else if (parts[0] === 'video') [, blog, id] = parts;
    else [blog, id] = parts;
  } else if (url.hostname.endsWith('.tumblr.com')) {
    blog = url.hostname.slice(0, -11);
    if (['media','assets','api','va','vtt','www'].includes(blog) || !['post','video'].includes(parts[0])) return false;
    id = parts[1];
  } else return false;
  return /^[a-zA-Z0-9-]{1,63}$/.test(blog || '') && /^\d{1,32}$/.test(id || '');
}

function isMusicPlatform(site) {
  return ['汽水音乐', 'Suno', 'Bandcamp', 'SoundCloud', 'Clyp', 'AudioBoom', 'Audius'].includes(site);
}

function audiusTrack(url) {
  const parts = url.pathname.replace(/^\/|\/$/g, '').split('/');
  if (parts.length !== 2 || !/^[a-zA-Z0-9_-]{1,100}$/.test(parts[0])) return false;
  const slug = decodeURIComponent(parts[1]);
  return slug.length > 0 && new TextEncoder().encode(slug).length <= 500
    && !['album','playlist'].includes(slug) && !/[\x00-\x1f\x7f-\x9f/\\]/.test(slug);
}

function odyseePage(url) {
  const parts = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, '').split('/');
  const valid = (raw, channel = false) => {
    const match = raw.match(/^(.*?)(?::([a-fA-F0-9]{1,40}))?$/);
    return !!match && match[1].length > 0 && new TextEncoder().encode(match[1]).length <= 300
      && match[1].startsWith('@') === channel && !/[\x00-\x1f\x7f-\x9f/$:#?&]/.test(match[1]);
  };
  if (parts[0] === '$') return parts.length === 4 && ['embed','download'].includes(parts[1]) && valid(`${parts[2]}:${parts[3]}`);
  if (parts[0].startsWith('@') && !valid(parts.shift(), true)) return false;
  return parts.length === 1 && valid(parts[0]);
}

function bandcampTrack(url) {
  const artist = url.hostname.endsWith('.bandcamp.com') ? url.hostname.slice(0, -13) : '';
  if (!/^[a-zA-Z0-9-]{1,63}$/.test(artist) || ['www','daily','discover'].includes(artist)) return false;
  const match = url.pathname.match(/^\/track\/([^/]{1,400})\/?$/);
  if (!match) return false;
  const slug = decodeURIComponent(match[1]);
  return !slug.includes('/') && !/[\u0000-\u001f\u007f-\u009f]/.test(slug);
}

function sohuPage(url) {
  if (!['tv.sohu.com','my.tv.sohu.com'].includes(url.hostname)) return false;
  let path = url.pathname.slice(1), mytv = url.hostname === 'my.tv.sohu.com';
  if (url.hostname === 'tv.sohu.com' && path.startsWith('v/')) {
    const match = path.match(/^v\/([a-zA-Z0-9_=\-]{1,512})\.html$/);
    if (!match) return false;
    try { path = atob(match[1].replace(/-/g,'+').replace(/_/g,'/')); } catch { return false; }
    mytv = path.startsWith('us/') || path.startsWith('pl/');
  }
  return mytv ? /^(?:us|pl)\/\d{1,24}\/\d{1,24}\.shtml$/.test(path) : /^\d{8}\/n\d{1,24}\.shtml$/.test(path);
}

function videoUrl(raw) {
  const text = raw.trim();
  // A complete URL may legitimately end in parentheses, a semicolon or a signature.
  if (/^https?:\/\/[^\s<>]+$/i.test(text)) return text;
  const match = text.match(/https?:\/\/[^\s<>"']+/i);
  let url = (match?.[0] || text).replace(/[，。；！]+$/, '');
  for (const [open, close] of [['(', ')'], ['（', '）'], ['[', ']'], ['【', '】']]) {
    while (url.endsWith(close) && url.split(close).length > url.split(open).length) url = url.slice(0, -1);
  }
  return url;
}

function mediaPlatform(raw, mode) {
  if (mode === 'direct') return null;
  const detected = videoPlatform(raw);
  if (detected || mode !== 'media') return detected;
  try {
    const url = new URL(videoUrl(raw));
    const sites = {
      Bilibili: ['bilibili.com', 'www.bilibili.com', 'm.bilibili.com', 'b23.tv', 'www.b23.tv', 'bilibili.tv', 'www.bilibili.tv'],
      YouTube: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com'],
      抖音: ['douyin.com', 'www.douyin.com', 'm.douyin.com', 'v.douyin.com', 'iesdouyin.com', 'www.iesdouyin.com'],
      小红书: ['xiaohongshu.com', 'www.xiaohongshu.com', 'm.xiaohongshu.com', 'xhslink.com', 'www.xhslink.com', 'xhslink.cn', 'www.xhslink.cn'],
      视频号: ['weixin.qq.com', 'channels.weixin.qq.com'],
      TikTok: ['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'],
      Instagram: ['instagram.com', 'www.instagram.com', 'm.instagram.com'],
      X: ['x.com', 'www.x.com', 'm.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'm.twitter.com', 'mobile.twitter.com'],
      Reddit: ['reddit.com', 'www.reddit.com', 'm.reddit.com', 'old.reddit.com', 'new.reddit.com', 'redd.it', 'www.redd.it'],
      快手: ['kuaishou.com', 'www.kuaishou.com', 'm.kuaishou.com', 'v.kuaishou.com', 'chenzhongtech.com', 'www.chenzhongtech.com', 'v.m.chenzhongtech.com'],
      微博: ['weibo.com', 'www.weibo.com', 'm.weibo.cn', 'video.weibo.com'],
      AcFun: ['acfun.cn', 'www.acfun.cn', 'm.acfun.cn'],
      Vimeo: ['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'],
      Dailymotion: ['dailymotion.com', 'www.dailymotion.com', 'dai.ly'],
      Streamable: ['streamable.com', 'www.streamable.com'],
      Imgur: ['imgur.com', 'www.imgur.com', 'm.imgur.com', ...(url.pathname.endsWith('.gifv') ? ['i.imgur.com'] : [])],
      西瓜视频: ['ixigua.com', 'www.ixigua.com', 'm.ixigua.com'],
      梨视频: ['pearvideo.com', 'www.pearvideo.com'],
      'Archive.org': ['archive.org', 'www.archive.org'],
      TED: ['ted.com', 'www.ted.com', 'embed.ted.com', 'embed-ssl.ted.com'],
      'Wikimedia Commons': ['commons.wikimedia.org'],
      Bluesky: ['bsky.app', 'www.bsky.app', 'main.bsky.dev'],
      PeerTube: ['framatube.org','video.blender.org','peertube.tv','peertube2.cpy.re','tilvids.com','diode.zone','makertube.net','media.fsfe.org','peertube.debian.social'],
      Medal: ['medal.tv','www.medal.tv'],
      '9GAG': ['9gag.com','www.9gag.com'],
      Mastodon: ['mastodon.social','mastodon.online','mstdn.social','mas.to','fosstodon.org','infosec.exchange','tech.lgbt'],
      SoundCloud: ['soundcloud.com','www.soundcloud.com','m.soundcloud.com'],
      '搜狐视频': ['tv.sohu.com','my.tv.sohu.com'],
      '好看视频': ['haokan.baidu.com'],
      Clyp: ['clyp.it','www.clyp.it'],
      AudioBoom: ['audioboom.com','www.audioboom.com'],
      Audius: ['audius.co','www.audius.co'],
      '虎牙点播': ['huya.com','www.huya.com'],
      '网易新闻': ['163.com','www.163.com','m.163.com'],
      Rumble: ['rumble.com','www.rumble.com'],
      Odysee: ['odysee.com','www.odysee.com','lbry.tv','www.lbry.tv'],
      'OK.ru': ['ok.ru','www.ok.ru','m.ok.ru','odnoklassniki.ru','www.odnoklassniki.ru'],
    };
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return Object.entries(sites).find(([, hosts]) => hosts.includes(url.hostname))?.[0] || '网页资源';
  } catch { /* The parser reports invalid URLs when explicitly requested. */ }
  return '网页资源';
}

function cookieForDownload(raw, value) {
  const cookie = value.replace(/^ +| +$/g, '');
  if (!cookie) return undefined;
  let url;
  try { url = new URL(raw); } catch { throw new Error('请先填写有效的 HTTPS 文件直链，再添加网站授权。'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('下载授权仅支持 HTTPS 文件直链，请勿通过 HTTP 发送 Cookie 或请求 Header。');
  if (/[\r\n]/.test(cookie)) throw new Error('请只粘贴 Request Headers 中 Cookie 字段的单行值，不要复制整段请求头。');
  if (/[^\x20-\x7e]/.test(cookie)) throw new Error('Cookie 只能包含 ASCII 可见字符和空格。');
  return cookie;
}

function authorizationForDownload(raw, cookieValue, headerText) {
  const cookie = cookieForDownload(raw, cookieValue);
  const headers = [];
  const names = new Set(cookie ? ['cookie'] : []);
  const forbidden = new Set(['host', 'range', 'if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'accept-encoding']);
  let total = cookie ? 'cookie'.length + cookie.length : 0;
  const lines = headerText.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (/^ *$/.test(line)) continue;
    const colon = line.indexOf(':');
    const name = colon > 0 ? line.slice(0, colon).replace(/^ +| +$/g, '') : '';
    const value = colon > 0 ? line.slice(colon + 1).replace(/^ +| +$/g, '') : '';
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error(`自定义 Header 第 ${index + 1} 行格式无效，请按 Name: Value 填写。`);
    const lower = name.toLowerCase();
    if (forbidden.has(lower) || lower.startsWith('proxy-')) throw new Error(`自定义 Header 第 ${index + 1} 行包含由下载器管理的字段，请移除该行。`);
    if (names.has(lower)) throw new Error(lower === 'cookie' && cookie ? 'Cookie 便捷输入与自定义 Header 中的 Cookie 不能同时填写。' : `自定义 Header 第 ${index + 1} 行的字段重复，请合并后填写。`);
    if (/[^\x20-\x7e]/.test(value)) throw new Error(`自定义 Header 第 ${index + 1} 行的值只能包含 ASCII 可见字符和空格。`);
    names.add(lower);
    headers.push([name, value]);
    total += name.length + value.length;
  }
  if (names.size > 48 || total > 16384) throw new Error('Cookie 与自定义 Header 合计最多 48 条、16 KiB，请减少后重试。');
  if (!cookie && !headers.length) return undefined;
  let url;
  try { url = new URL(raw); } catch { throw new Error('请先填写有效的 HTTPS 文件直链，再添加下载授权。'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('下载授权仅支持 HTTPS 文件直链，请勿通过 HTTP 发送 Cookie 或请求 Header。');
  return {...(cookie ? {cookie} : {}), ...(headers.length ? {headers} : {})};
}

function downloadAuthorizationChanged() {
  clearTimeout(filenameTimer);
  filenameVersion++;
  filenameSuggestion = null;
  filenameRequest = null;
  if (!filenameEdited) $('#download-filename').value = '';
  $('#filename-hint').textContent = $('#download-cookie').value || $('#download-headers').value
    ? '开始下载时将携带授权识别文件名和格式，可手动填写。'
    : '后缀会根据下载文件自动补全。';
}

function showArticleControls(show) {
  $('#article-selection').hidden = !show;
  $('#single-format').hidden = show;
  $('#single-filename').hidden = show;
  $('#single-checksum').hidden = show;
  $('#download-sha').disabled = show;
  if (!show) $('#article-videos').innerHTML = '';
}

function articleVideos(result) {
  if (result.platform !== 'X' || !result.formats.length ||
      !result.formats.every(f => Number.isInteger(f.article_video) && f.article_video > 0)) return null;
  const groups = new Map();
  for (const format of result.formats) {
    const index = format.article_video;
    if (!groups.has(index)) groups.set(index, {index, formats:[], selected:true, formatId:format.id});
    groups.get(index).formats.push(format);
  }
  return [...groups.values()].sort((a, b) => a.index - b.index);
}

function renderArticleVideos() {
  const clips = mediaPreview.articleVideos;
  $('#article-videos').innerHTML = clips.map(clip => {
    const name = `视频 ${String(clip.index).padStart(2, '0')}`;
    const options = clip.formats.map(f => {
      const label = f.label.replace(/^视频 \d+ · /, '');
      return `<option value="${escape(f.id)}" ${f.id === clip.formatId ? 'selected' : ''}>${escape(label)}</option>`;
    }).join('');
    return `<div class="article-video"><label title="${escape(clip.formats[0].filename)}"><input type="checkbox" data-clip="${clip.index}" ${clip.selected ? 'checked' : ''}> ${name}</label><select class="field-input" aria-label="${name} 清晰度" data-quality="${clip.index}" ${clip.selected ? '' : 'disabled'}>${options}</select></div>`;
  }).join('');
  updateSubmitButton();
}

function updateSubmitButton() {
  const busy = mediaRequest?.version === filenameVersion;
  const unavailable = mediaPreview && !mediaPreview.formats.some(f => !f.needs_merge || mediaPreview.ffmpeg_available);
  $('#submit-download').disabled = submitting || busy || unavailable;
  const clips = mediaPreview?.articleVideos;
  if (clips) {
    const count = clips.filter(clip => clip.selected).length;
    const all = count === clips.length;
    $('#article-all').checked = all;
    $('#article-all').indeterminate = count > 0 && !all;
    $('#article-count').textContent = `已选 ${count} / ${clips.length} 个视频`;
    $('#submit-download').disabled = submitting || busy || !count;
    $('#submit-download').innerHTML = icon('download') + (all ? `全部下载（${count}）` : count ? `下载所选（${count}）` : '请选择视频');
    return;
  }
  const noun = isMusicPlatform(mediaSite) ? '音频' : mediaSite === '网页资源' ? '资源' : '视频';
  $('#submit-download').innerHTML = busy ? `正在解析${noun}…` : mediaSite && !mediaPreview ? `${icon('search')}解析${noun}` : `${icon('download')}开始下载`;
}

function applyMediaFormat() {
  const format = mediaPreview?.formats.find(f => f.id === $('#media-format').value);
  if (!format) return;
  const previousExtension = filenameSuggestion?.extension;
  filenameSuggestion = {filename:format.filename, extension:format.extension};
  const field = $('#download-filename');
  if (!filenameEdited || !field.value.trim()) field.value = format.filename;
  else {
    if (previousExtension && field.value.toLowerCase().endsWith(`.${previousExtension}`)) {
      field.value = field.value.slice(0, -(previousExtension.length + 1)) + `.${format.extension}`;
    }
    completeFilenameInput();
  }
  $('#filename-hint').textContent = `已识别 .${format.extension} · 与所选下载格式一致`;
  const sourceInfo = mediaPreview.platform === 'Xiaohongshu'
    ? format.id === 'xhs-original' ? '原始文件直接保存，不转码'
      : mediaPreview.formats.some(f => f.id === 'xhs-original')
        ? '网页播放版可能含平台水印，建议选择原始文件'
        : '未取得可用原始文件，当前版本可能含平台水印'
    : mediaPreview.platform === 'Qishui Music' ? '网页播放音频直接保存，不转码'
    : mediaPreview.platform === 'WikimediaCommons' ? '源站限制下载速率，使用单连接' : null;
  if (mediaPreview.platform === 'WikimediaCommons') $('#download-connections').value = '1';
  $('#media-format-info').textContent = [format.total_bytes ? bytes(format.total_bytes) : '大小以下载时为准', format.needs_merge ? format.audio_only ? '下载完成后自动封装音频' : '下载完成后自动封装音视频' : format.audio_only ? '保存音频文件' : mediaPreview.platform === 'Direct File' ? '保存完整文件' : '保存视频文件', sourceInfo].filter(Boolean).join(' · ');
}

async function parseVideo(retryFormat = null) {
  const version = filenameVersion;
  if (mediaRequest?.version === version) return mediaRequest.promise;
  const url = videoUrl($('#download-url').value.trim());
  mediaPreview = null;
  showArticleControls(false);
  $('#media-panel').hidden = true;
  $('#form-error').hidden = true;
  $('#parse-video').disabled = true;
  $('#parse-video').textContent = '解析中…';
  const request = {version, promise:null};
  mediaRequest = request;
  const promise = (async () => {
    try {
      if (!connected) throw new Error('本地服务尚未连接，请稍后重试。');
      const cookie = ['视频号', '小红书', 'YouTube'].includes(mediaSite) ? $('#platform-cookie').value.trim() || null : null;
      $('#platform-cookie').value = '';
      const result = await api.resolveMedia(url, cookie);
      if (version !== filenameVersion || !$('#new-dialog').open) return;
      mediaPreview = result;
      result.articleVideos = articleVideos(result);
      $('#media-panel .media-eyebrow').textContent = result.platform === 'Direct File' ? '文件信息' : result.formats.every(f => f.audio_only) ? '音频信息' : '视频信息';
      $('#media-title').textContent = result.title;
      if (result.articleVideos) {
        // Retrying one failed task must never submit the whole article.
        if (typeof retryFormat === 'string') {
          const original = result.formats.find(f => f.id === retryFormat);
          for (const clip of result.articleVideos) {
            clip.selected = clip.index === original?.article_video;
            if (clip.selected) clip.formatId = original.id;
          }
          if (!original) {
            $('#form-error').textContent = '原视频格式已变化，请重新勾选需要下载的视频。';
            $('#form-error').hidden = false;
          }
        }
        showArticleControls(true);
        $('#media-panel .media-eyebrow').textContent = 'X 文章';
        $('#media-meta').textContent = `正文中有 ${result.articleVideos.length} 个可下载视频`;
        $('#media-panel').hidden = false;
        renderArticleVideos();
        return;
      }
      const duration = result.duration_seconds ? `${Math.floor(result.duration_seconds / 60)}:${String(result.duration_seconds % 60).padStart(2, '0')}` : '';
      const platformLabel = {'Generic':'网页媒体', 'Direct File':'文件直链', 'CCTV':'央视网', 'Ixigua':'西瓜视频', 'PearVideo':'梨视频', 'WikimediaCommons':'Wikimedia Commons', 'Sohu':'搜狐视频', 'Haokan':'好看视频', 'HuyaVideo':'虎牙点播', 'NetEaseNews':'网易新闻'}[result.platform] || result.platform;
      $('#media-meta').textContent = [platformLabel, duration, `${result.formats.length} 个下载格式`].filter(Boolean).join(' · ');
      $('#media-format').innerHTML = result.formats.map(f => `<option value="${escape(f.id)}" ${f.needs_merge && !result.ffmpeg_available ? 'disabled' : ''}>${escape(f.label)}${f.needs_merge && !result.ffmpeg_available ? '（需要 FFmpeg）' : ''}</option>`).join('');
      const preferred = result.formats.find(f => !f.audio_only && (!f.needs_merge || result.ffmpeg_available)) || result.formats.find(f => !f.needs_merge || result.ffmpeg_available);
      if (preferred) $('#media-format').value = preferred.id;
      $('#media-panel').hidden = false;
      applyMediaFormat();
      if (!preferred) throw new Error('这些格式都需要合并音视频。请安装 FFmpeg 并重启服务后继续。');
    } catch (error) {
      if (version === filenameVersion && $('#new-dialog').open) {
        $('#form-error').textContent = error.name === 'TimeoutError' ? '解析超时，请检查网络后重试。' : error.message;
        $('#form-error').hidden = false;
      }
    } finally {
      if (version === filenameVersion) {
        mediaRequest = null;
        $('#parse-video').disabled = false;
        $('#parse-video').textContent = mediaPreview ? '重新解析' : '重新尝试';
        updateSubmitButton();
      }
    }
  })();
  request.promise = promise;
  updateSubmitButton();
  return promise;
}

$('#parse-video').addEventListener('click', () => parseVideo());
$('#article-all').addEventListener('change', event => {
  if (!mediaPreview?.articleVideos || submitting) return;
  for (const clip of mediaPreview.articleVideos) clip.selected = event.target.checked;
  renderArticleVideos();
});
$('#article-videos').addEventListener('change', event => {
  const {clip, quality} = event.target.dataset;
  const item = mediaPreview?.articleVideos?.find(v => v.index === Number(clip || quality));
  if (!item || submitting) return;
  if (clip) {
    item.selected = event.target.checked;
    $(`[data-quality="${item.index}"]`).disabled = !item.selected;
  } else if (item.formats.some(f => f.id === event.target.value)) {
    item.formatId = event.target.value;
  }
  updateSubmitButton();
});
$('#media-format').addEventListener('change', applyMediaFormat);
document.querySelectorAll('[data-new]').forEach((button) => button.addEventListener('click', () => newDialog()));
document.querySelectorAll('.close-dialog').forEach((button) => button.addEventListener('click', () => button.closest('dialog').close()));
document.querySelectorAll('dialog').forEach((dialog) => dialog.addEventListener('click', (event) => {
  if (event.target === dialog) {
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  }
}));
$('#download-url').addEventListener('input', suggestName);
$('#download-mode').addEventListener('change', suggestName);
$('#download-filename').addEventListener('input', () => { filenameEdited = true; });
$('#download-filename').addEventListener('blur', completeFilenameInput);
$('#download-cookie').addEventListener('input', downloadAuthorizationChanged);
$('#download-headers').addEventListener('input', downloadAuthorizationChanged);
$('#new-dialog').addEventListener('close', () => { clearTimeout(filenameTimer); filenameVersion++; $('#platform-cookie').value = ''; $('#download-cookie').value = ''; $('#download-headers').value = ''; });
$('#new-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitting) return;
  if (mediaSite && !mediaPreview) { await parseVideo(); return; }
  submitting = true;
  const button = $('#submit-download');
  button.disabled = true;
  $('#form-error').hidden = true;
  let authorizationSent = false;
  try {
    if (!connected) throw new Error('本地服务尚未连接，请确认 FFDownload 服务正在运行。');
    clearTimeout(filenameTimer);
    if (mediaPreview?.articleVideos) {
      const format_ids = mediaPreview.articleVideos.filter(clip => clip.selected).map(clip => clip.formatId);
      if (!format_ids.length) throw new Error('请至少选择一个视频。');
      const version = filenameVersion;
      button.textContent = '正在添加…';
      const tasks = await api.createArticleTasks({
        preview_id:mediaPreview.id, format_ids, connections:Number($('#download-connections').value),
      });
      if (version === filenameVersion && $('#new-dialog').open) $('#new-dialog').close();
      setFilter('all');
      $('#search').value = '';
      toast(`已添加 ${tasks.length} 个文章视频`);
      await refresh();
      return;
    }
    const url = videoUrl($('#download-url').value);
    const authorization = mediaSite ? undefined : authorizationForDownload(url, $('#download-cookie').value, $('#download-headers').value);
    const version = filenameVersion;
    if (!mediaSite && !filenameSuggestion && !authorization) {
      button.textContent = '正在识别文件…';
      await resolveFilename(url, version);
    }
    if (!$('#new-dialog').open || version !== filenameVersion) return;
    completeFilenameInput();
    button.textContent = '正在添加…';
    const input = {
      url,
      filename: $('#download-filename').value.trim() || null,
      connections: Number($('#download-connections').value),
      sha256: $('#download-sha').value.trim() || null,
      direct: $('#download-mode').value === 'direct',
    };
    authorizationSent = !!authorization;
    const task = mediaSite
      ? await api.createMedia({...input, preview_id:mediaPreview.id, format_id:$('#media-format').value})
      : await api.create(authorization ? {...input, ...authorization} : input);
    $('#download-cookie').value = '';
    $('#download-headers').value = '';
    $('#new-dialog').close();
    setFilter('all');
    $('#search').value = '';
    toast(`已添加 · ${task.filename}`);
    await refresh();
  } catch (error) {
    $('#form-error').textContent = authorizationSent
      ? '授权下载未能启动。请确认 Cookie 或请求 Header 来自此文件的实际下载请求且尚未过期，然后重试。'
      : error.message;
    $('#form-error').hidden = false;
  } finally { submitting = false; updateSubmitButton(); }
});
function setFilter(next) {
  filter = next;
  document.querySelectorAll('[data-filter]').forEach((el) => {
    el.classList.toggle('selected', el.dataset.filter === filter);
    el.setAttribute('aria-current', el.dataset.filter === filter ? 'page' : 'false');
  });
  renderTasks();
}
$('#navigation').addEventListener('click', (event) => {
  const button = event.target.closest('[data-filter]');
  if (button) setFilter(button.dataset.filter);
});
$('#search').addEventListener('input', renderTasks);
$('#sort').addEventListener('change', renderTasks);

function openAuthorizationDialog(id) {
  const task = snapshot.tasks.find(t => t.id === id);
  if (!task || task.media || pending.has(id)) return;
  let url;
  try { url = new URL(task.url); } catch { toast('任务链接无效，请重新添加下载。', true); return; }
  if (url.protocol !== 'https:' || url.username || url.password) {
    toast('网站登录授权仅支持 HTTPS 文件直链，请重新获取 HTTPS 下载链接。', true);
    return;
  }
  if ($('#detail-dialog').open) $('#detail-dialog').close();
  authorizationTarget = {id:task.id, url:task.url};
  authorizationVersion++;
  $('#authorization-cookie').value = '';
  $('#authorization-headers').value = '';
  $('#authorization-error').hidden = true;
  $('#authorization-origin').textContent = url.origin;
  $('#submit-authorization').disabled = authorizing;
  $('#authorization-dialog').showModal();
  $('#authorization-cookie').focus();
}
$('#authorization-dialog').addEventListener('close', () => {
  authorizationTarget = null;
  authorizationVersion++;
  $('#authorization-cookie').value = '';
  $('#authorization-headers').value = '';
  $('#authorization-error').hidden = true;
});
$('#authorization-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (authorizing || !authorizationTarget) return;
  const target = authorizationTarget;
  const version = authorizationVersion;
  let sent = false;
  authorizing = true;
  $('#submit-authorization').disabled = true;
  $('#authorization-error').hidden = true;
  try {
    if (!connected) throw new Error('本地服务未连接，请稍后重试。');
    const task = snapshot.tasks.find(t => t.id === target.id);
    if (!task || task.media || task.url !== target.url) throw new Error('任务链接已改变，请关闭后重新打开授权窗口。');
    const authorization = authorizationForDownload(target.url, $('#authorization-cookie').value, $('#authorization-headers').value);
    if (!authorization) throw new Error('请填写下载请求的 Cookie 或请求 Header。');
    pending.add(target.id); render();
    sent = true;
    await api.resume(target.id, authorization);
    if (version === authorizationVersion) {
      $('#authorization-cookie').value = '';
      $('#authorization-headers').value = '';
      $('#authorization-dialog').close();
    }
    toast('已补充授权，任务已加入下载队列');
    await refresh();
  } catch (error) {
    if (version === authorizationVersion && $('#authorization-dialog').open) {
      $('#authorization-error').textContent = sent
        ? '授权后仍无法下载。请确认 Cookie 或请求 Header 来自此文件的实际下载请求且尚未过期，然后重试。'
        : error.message;
      $('#authorization-error').hidden = false;
    }
  } finally {
    authorizing = false;
    $('#submit-authorization').disabled = false;
    pending.delete(target.id); render();
  }
});

async function runAction(action, id) {
  if (action === 'detail') { selectedId = id; renderDetail(); $('#detail-dialog').showModal(); return; }
  if (action === 'authorize') { openAuthorizationDialog(id); return; }
  if (action === 'reparse') {
    const task = snapshot.tasks.find(t => t.id === id);
    if (!task) return;
    if ($('#detail-dialog').open) $('#detail-dialog').close();
    newDialog(task.media?.source_url || task.url);
    await parseVideo(task.media?.format_id);
    return;
  }
  if (pending.has(id)) return;
  pending.add(id); render();
  try {
    if (!connected) throw new Error('本地服务未连接，请稍后重试。');
    await api[action](id);
    if (action === 'pause') toast('正在保存分段进度…');
    if (action === 'resume') toast('任务已加入下载队列');
    if (action === 'remove') { $('#detail-dialog').close(); toast('已移除记录，磁盘上的文件和进度已保留'); }
    await refresh();
  } catch (error) { toast(error.message, true); }
  finally { pending.delete(id); render(); }
}
document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]');
  if (button) runAction(button.dataset.action, button.dataset.id);
});
$('#pause-all').addEventListener('click', async () => {
  pending.add('all'); renderOverview();
  try { await api.pauseAll(); toast('正在保存所有进行中任务的进度…'); await refresh(); }
  catch (error) { toast(error.message, true); }
  finally { pending.delete('all'); renderOverview(); }
});
$('#sidebar-folder').addEventListener('click', async () => {
  try { await api.openFolder(); } catch (error) { toast(error.message, true); }
});

function renderDetail() {
  const task = snapshot.tasks.find((t) => t.id === selectedId);
  if (!task) { $('#detail-dialog').close(); return; }
  const pair = (name, value, mono = false) => `<div class="detail-pair"><dt>${name}</dt><dd class="${mono ? 'mono' : ''}">${escape(value)}</dd></div>`;
  $('#detail-content').innerHTML = `<h2 id="detail-title" class="detail-name">${escape(task.filename)}</h2><p class="detail-status">${stateLabels[task.state]}${task.demo ? ' · 本地体验文件' : ''}</p><dl class="detail-list">
    ${pair('文件大小', `${bytes(task.completed_bytes)} / ${bytes(task.total_bytes)}`)}
    ${pair('下载来源', displayUrl(task))}
    ${task.media ? pair('下载格式', `${task.media.platform} · ${task.media.label}`) : ''}
    ${pair('保存位置', `${snapshot.download_directory}/${task.filename}`)}
    ${pair('分段设置', `${task.connections} 路（当前活跃 ${task.active_connections} 路）`)}
    ${pair('添加时间', new Date(task.created_at).toLocaleString('zh-CN', {hour12:false}))}
    ${task.completed_at ? pair('完成时间', new Date(task.completed_at).toLocaleString('zh-CN', {hour12:false})) : ''}
    ${task.last_run_seconds != null ? pair('本次运行耗时', `${task.last_run_seconds.toFixed(2)} 秒（包含文件落盘与校验）`) : ''}
    ${task.average_mbps != null ? pair('全流程平均速率', `${task.average_mbps.toFixed(1)} Mbps · ${(task.average_mbps / 8).toFixed(2)} MB/s`) : ''}
    ${task.sha256 ? pair('SHA-256', task.sha256, true) : ''}</dl>
    ${task.error ? `<p class="form-error">${escape(task.error)}</p>` : ''}
    <p class="detail-note">${task.sha256 ? task.expected_sha256 ? '已与提供的 SHA-256 比对，内容校验通过。' : '已计算文件摘要。未提供预期摘要，尚未与发布方进行比对。' : '暂停后会保留分段进度，可在本地服务下次启动时继续。'}${task.demo ? '<br>这是通过 Rust 内核下载的本地数据，用于体验操作，不作为公网测速。' : ''}<br>移除记录会保留已经下载的文件及临时数据。</p>`;
  let authorizationAction = '';
  if (!task.media && ['paused', 'error'].includes(task.state)) {
    try {
      const url = new URL(task.url);
      if (url.protocol === 'https:' && !url.username && !url.password) authorizationAction = `<button class="button secondary" data-action="authorize" data-id="${escape(task.id)}" data-focus-key="edit-authorization" ${pending.has(task.id) || !connected ? 'disabled' : ''}>编辑请求 Header</button>`;
    } catch { /* Invalid task URLs cannot be authorized. */ }
  }
  replacePreservingFocus($('#detail-actions'), `<button class="button danger" data-action="remove" data-id="${escape(task.id)}" data-focus-key="remove" ${active(task) || pending.has(task.id) ? 'disabled' : ''}>${icon('trash')}移除记录</button><div><button class="button secondary" id="copy-link" data-focus-key="copy-link">${icon('copy')}复制链接</button>${authorizationAction}${actionButton(task)}</div>`);
  $('#copy-link').onclick = async () => {
    try { await api.copyLink(task.id, task.url); toast('下载链接已复制'); }
    catch (error) { toast(isDesktop ? error.message : '浏览器未允许复制，请从原始来源复制链接', true); }
  };
}
document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if ($('#detail-dialog').open) $('#detail-dialog').close();
    if (!$('#new-dialog').open) newDialog();
  }
});
document.addEventListener('dragover', (event) => {
  if ([...event.dataTransfer.types].includes('text/uri-list')) event.preventDefault();
});
document.addEventListener('drop', (event) => {
  const url = event.dataTransfer.getData('text/uri-list').split('\n').find((line) => /^https?:\/\//.test(line));
  if (url) { event.preventDefault(); if (!$('#new-dialog').open && !$('#detail-dialog').open) newDialog(url); }
});
if (isDesktop) {
  document.title = 'FFDownload';
  document.body.classList.add('desktop');
  api.info().then(info => {
    desktopPlatform = info.platform === 'windows' ? 'windows' : 'macos';
    const windows = desktopPlatform === 'windows';
    $('.tiny-badge').textContent = windows ? 'WIN' : 'MAC';
    $('.preview-badge').textContent = windows ? 'Windows 客户端' : 'macOS 客户端';
    $('#workspace-subtitle').textContent = windows ? '只属于这台电脑' : '只属于这台 Mac';
    $('#new-shortcut').textContent = windows ? 'Ctrl K' : '⌘ K';
    $('.sidebar-version span:last-child').textContent = `${info.version} · ${windows ? 'Windows' : 'macOS'}`;
    renderTasks();
  }).catch(error => toast(error.message, true));
  onDesktopEvent('desktop-new-download', () => {
    if ($('#detail-dialog').open) $('#detail-dialog').close();
    if (!$('#new-dialog').open) newDialog();
  }).catch(error => toast(error.message, true));
  onDesktopEvent('desktop-status', message => toast(message)).catch(error => toast(error.message, true));
}
poll();

initWorkbench({toast, onTaskCreated: refresh, hasActive: () => snapshot.tasks.some(active)});
