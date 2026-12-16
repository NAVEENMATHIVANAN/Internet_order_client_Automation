const query = new URLSearchParams(location.search);
const id = query.get('order_id') || sessionStorage.getItem('order_id');
const validId = typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
const status = document.querySelector('#status');
const order = document.querySelector('#order');
const elapsed = document.querySelector('#elapsed');
const stage = document.querySelector('#stage');
const logs = document.querySelector('#logs');
const activity = document.querySelector('#activity');
const portal = document.querySelector('#portal-id');
const decisions = document.querySelector('#decisions');
const preview = document.querySelector('#preview');
const previewImage = document.querySelector('#preview-image');
const controls = [...document.querySelectorAll('[data-action]')];
const previewStage = document.querySelector('#preview-stage');
const previewCanvas = document.querySelector('#preview-canvas');
const previewPanel = document.querySelector('.preview-panel');
const fullscreenButton = document.querySelector('#fullscreen-preview');
const copyLogsButton = document.querySelector('#copy-logs');
const copyOrderButton = document.querySelector('#copy-order-id');
const autoScroll = document.querySelector('#auto-scroll');
let socket;
let reconnectTimer;
let lastLog = '';
let lastActivity = '';
let createdAt;
let finishedAt;
let refreshBusy = false;
let previewRequest = 0;
let previewObjectUrl = null;
let pollingTimer;
const previewRefreshMs = Number(window.PREVIEW_REFRESH_MS || 750);

order.textContent = validId ? `Order: ${id}` : 'No order selected';
if (!validId) { status.textContent = 'No active execution'; preview.textContent = 'Open the dashboard from Send Order to view an execution.'; }

function addLog(text, severity = 'INFO') {
  const key = `${severity}:${text || ''}`;
  if (!text || key === lastLog) return;
  lastLog = key;
  logs.textContent += `[${new Date().toLocaleTimeString()}] [${severity}] ${text}\n`;
  if (autoScroll.checked) logs.scrollTop = logs.scrollHeight;
}

function setZoom(value) {
  if (value === 'fit') {
    previewCanvas.style.width = '100%';
    previewStage.style.alignItems = 'center';
    return;
  }
  const scale = Number(value);
  previewCanvas.style.width = `${scale * 100}%`;
  previewStage.style.alignItems = 'flex-start';
}
document.querySelectorAll('[data-zoom]').forEach((button) => { button.onclick = () => setZoom(button.dataset.zoom); });
fullscreenButton.onclick = async () => {
  try {
    if (document.fullscreenElement === previewPanel) { await document.exitFullscreen(); fullscreenButton.textContent = 'Expand'; }
    else { await previewPanel.requestFullscreen(); fullscreenButton.textContent = 'Exit full screen'; }
  } catch { addLog('Full-screen preview is not available in this browser.', 'WARN'); }
};
document.addEventListener('fullscreenchange', () => { if (document.fullscreenElement !== previewPanel) fullscreenButton.textContent = 'Expand'; });
async function copyText(text, button, label) {
  try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; setTimeout(() => { button.textContent = label; }, 1200); }
  catch { button.textContent = 'Copy unavailable'; }
}
copyLogsButton.onclick = () => copyText(logs.textContent, copyLogsButton, 'Copy sanitized logs');
function addActivity(text) {
  if (!text || text === lastActivity) return;
  lastActivity = text;
  activity.textContent += `[${new Date().toLocaleTimeString()}] ${text}\n`;
  activity.scrollTop = activity.scrollHeight;
}
function clearPreview(message) {
  previewRequest += 1;
  if (previewObjectUrl) { URL.revokeObjectURL(previewObjectUrl); previewObjectUrl = null; }
  previewImage.removeAttribute('src'); previewImage.hidden = true; preview.textContent = message;
}
async function loadPreview(url, protectedStage) {
  if (!url || protectedStage) { clearPreview(protectedStage ? 'Preview protected during a sensitive stage.' : 'Preview unavailable until a safe browser capture exists.'); return; }
  const requestNumber = ++previewRequest;
  try {
    const response = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });
    const contentType = response.headers.get('content-type') || '';
    if (requestNumber !== previewRequest) return;
    if (!response.ok || !contentType.toLowerCase().startsWith('image/')) { clearPreview('Preview unavailable while the browser is changing stages.'); return; }
    const objectUrl = URL.createObjectURL(await response.blob());
    if (requestNumber !== previewRequest) { URL.revokeObjectURL(objectUrl); return; }
    const oldUrl = previewObjectUrl;
    previewObjectUrl = objectUrl;
    previewImage.onload = () => { if (previewImage.naturalWidth > 0) { previewImage.hidden = false; preview.textContent = ''; } };
    previewImage.src = objectUrl;
    if (oldUrl) URL.revokeObjectURL(oldUrl);
  } catch { if (requestNumber === previewRequest) clearPreview('Preview disconnected; retrying.'); }
}
function api(path, options) { return fetch(`/api/orders/${encodeURIComponent(id)}${path}`, options); }
function updateControls(current) {
  const active = ['IN_PROGRESS', 'RUNNING', 'PAUSING', 'PAUSED', 'DECISION_REQUIRED', 'ADDRESS_SELECTION_REQUIRED', 'PROVIDER_SELECTION_REQUIRED', 'PROVIDER_ACKNOWLEDGEMENT_REQUIRED'].includes(current);
  controls.forEach((button) => { button.disabled = !validId || !active || (button.dataset.action === 'pause' && ['PAUSING', 'PAUSED'].includes(current)) || (button.dataset.action === 'resume' && current !== 'PAUSED'); });
}
function renderDecision(data) {
  decisions.replaceChildren();
  const options = data.available_options || data.address_suggestions || data.available_providers;
  if (!Array.isArray(options) || !options.length) return;
  const heading = document.createElement('h3'); heading.textContent = data.decision_type || (data.address_suggestions ? 'Address selection required' : data.available_providers ? 'Provider selection required' : 'Decision required'); decisions.append(heading);
  options.forEach((raw) => {
    const option = typeof raw === 'string' ? { option_id: raw, label: raw } : { option_id: raw.option_id || raw.suggestion_id || raw.address, label: raw.label || raw.address || raw.provider || raw.option_id };
    const button = document.createElement('button'); button.textContent = option.label;
    button.onclick = async () => { button.disabled = true; let path = '/decision'; let body = { option_id: option.option_id, input_values: {} }; if (data.address_suggestions) { path = '/address-selection'; body = { suggestion_id: option.option_id }; } if (data.available_providers) { path = '/provider-selection'; body = { provider: option.option_id }; } const response = await api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); if (!response.ok) button.disabled = false; await refresh(); };
    decisions.append(button);
  });
}
function updateElapsed() {
  if (!createdAt) return;
  const seconds = Math.max(0, Math.floor(((finishedAt || Date.now()) - createdAt) / 1000));
  elapsed.textContent = ` · ${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
async function refresh() {
  if (!validId || refreshBusy) return;
  refreshBusy = true;
  try {
    const response = await api('/status');
    if (!response.ok) { status.textContent = 'Execution unavailable'; updateControls(''); return; }
    const data = await response.json();
    createdAt = data.execution_started_at ? Date.parse(data.execution_started_at) : (createdAt || (data.created_at ? Date.parse(data.created_at) : createdAt));
    finishedAt = data.execution_finished_at ? Date.parse(data.execution_finished_at) : finishedAt;
    status.textContent = data.automation_status === 'AUTHENTICATION_REQUIRED' ? 'Authentication required' : `${data.status} / ${data.automation_status}`;
    stage.textContent = `Stage: ${data.stage || '—'}`;
    if (data.portal_order_id) portal.textContent = `Confirmed portal order: ${data.portal_order_id}`;
    if (data.portal_order_id) { copyOrderButton.hidden = false; copyOrderButton.onclick = () => copyText(data.portal_order_id, copyOrderButton, 'Copy portal order ID'); }
    addLog(data.message, data.severity || 'INFO'); if (data.error) addLog(data.error, 'ERROR');
    if (data.stage || data.automation_status) addActivity(`${data.stage || 'Execution'} · ${data.automation_status}`);
    renderDecision(data); updateControls(data.automation_status);
    await loadPreview(data.screenshot, data.preview_protected);
    if (['ORDER_PLACED', 'COMPLETED', 'FAILED', 'CANCELLED', 'MANUAL_REVIEW_REQUIRED', 'AUTHENTICATION_FAILED'].includes(data.automation_status)) clearInterval(pollingTimer);
  } finally { refreshBusy = false; }
}
function connect() {
  if (!validId) return;
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/orders/${encodeURIComponent(id)}/ws`);
  socket.onmessage = (event) => { const data = JSON.parse(event.data); if (data.event !== 'browser_preview') addLog(data.message || data.event, data.severity || 'INFO'); if (data.event !== 'browser_preview' && (data.stage || data.automation_status)) addActivity(`${data.stage || 'Execution'} · ${data.automation_status || data.event}`); if (data.portal_order_id) portal.textContent = `Confirmed portal order: ${data.portal_order_id}`; refresh(); };
  socket.onclose = () => { clearTimeout(reconnectTimer); reconnectTimer = setTimeout(connect, 1500); };
}
controls.forEach((button) => { button.onclick = async () => { if (!validId) return; button.disabled = true; const response = await api(`/${button.dataset.action}`, { method: 'POST' }); const data = await response.json(); addLog(data.message || data.detail || 'Control request completed.'); await refresh(); }; });
if (query.get('error')) addLog(query.get('error'));
refresh(); connect(); setInterval(updateElapsed, 1000); pollingTimer = setInterval(refresh, previewRefreshMs);
