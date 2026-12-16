const query = new URLSearchParams(location.search);
const id = query.get('order_id') || sessionStorage.getItem('order_id');
const validId = typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
const status = document.querySelector('#status');
const order = document.querySelector('#order');
const elapsed = document.querySelector('#elapsed');
const stage = document.querySelector('#stage');
const logs = document.querySelector('#logs');
const timeline = document.querySelector('#timeline') || (() => {
  const element = document.createElement('div');
  element.id = 'timeline';
  element.className = 'execution-timeline';
  element.setAttribute('aria-label', 'Execution timeline');
  logs.parentElement.insertBefore(element, logs);
  return element;
})();
logs.classList.add('timeline-log-source');
const timelineHeading = document.querySelector('.log-panel h2');
if (timelineHeading) timelineHeading.textContent = 'Execution timeline';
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

const timelineStages = [
  { id: 'authentication', label: 'Authentication', description: 'Portal access and simulator authentication.' },
  { id: 'basic', label: 'Basic information', description: 'Customer details and service address.' },
  { id: 'provider', label: 'Provider selection', description: 'Customer type and provider selection.' },
  { id: 'plan', label: 'Plan and add-ons', description: 'Internet plan and requested add-ons.' },
  { id: 'account', label: 'Account qualification', description: 'Account holder, disclosures and addresses.' },
  { id: 'credit', label: 'Credit verification', description: 'Non-EZ credit check and approval.' },
  { id: 'installation', label: 'Installation', description: 'Installation method and disclosures.' },
  { id: 'payment', label: 'Payment', description: 'Secure payment and billing details.' },
  { id: 'authorization', label: 'Authorization', description: 'Step 4 authorization and acknowledgement.' },
  { id: 'final-price', label: 'Final price decision', description: 'Review and approve the final pricing.' },
  { id: 'submission', label: 'Submission', description: 'Submit the order and reach order summary.' },
  { id: 'completion', label: 'Completion', description: 'Portal confirmation and generated order ID.' },
];
const timelineStorageKey = validId ? `execution-timeline:${id}` : null;
let timelineState = timelineStorageKey ? JSON.parse(sessionStorage.getItem(timelineStorageKey) || 'null') : null;
timelineState = timelineState && timelineState.items ? timelineState : { items: {}, current: null, creditApplicable: null, portalOrderId: null };

function timelineStageId(stage, message, automationStatus) {
  const text = `${stage || ''} ${message || ''} ${automationStatus || ''}`.replace(/[_-]+/g, ' ').toLowerCase();
  if (/order placed|completed|confirmation|generated order id|portal order id/.test(text)) return 'completion';
  if (/submit|submission|order summary/.test(text)) return 'submission';
  if (/final.*price|price.*confirm|final order review|caller (confirmed|rejected) final/.test(text)) return 'final-price';
  if (/authorization|order review|step 4|read checkbox/.test(text)) return 'authorization';
  if (/payment|card|cvv|secure simulator/.test(text)) return 'payment';
  if (/installation|confirm selected installation|standard shipping|pro install/.test(text)) return 'installation';
  if (/credit check|credit verification|credit approved|identity fields|ez-enroll selected/.test(text)) return 'credit';
  if (/account holder|qualification|mailing|shipping|disclosure/.test(text)) return 'account';
  if (/plan|add-on|addon|video|phone service|internet speed|catalogue/.test(text)) return 'plan';
  if (/provider|customer type/.test(text)) return 'provider';
  if (/basic information|service address|address validation|greetings/.test(text)) return 'basic';
  if (/authentication|portal access|login|simulator authentication|automation started/.test(text)) return 'authentication';
  return null;
}

function timelineTimestamp(data) {
  const value = data && (data.event_timestamp || data.timestamp || data.occurred_at);
  const parsed = value ? new Date(value) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function persistTimeline() {
  if (timelineStorageKey) sessionStorage.setItem(timelineStorageKey, JSON.stringify(timelineState));
}

function timelineDescription(item, definition) {
  if (item.portalOrderId) return `${definition.description} Portal order ID: ${item.portalOrderId}`;
  if (item.evidenceMessage && item.status === 'failure') return item.evidenceMessage;
  return definition.description;
}

function renderTimeline() {
  const visibleStages = timelineStages.filter((definition) => definition.id !== 'credit' || timelineState.creditApplicable !== false);
  timeline.replaceChildren(...visibleStages.map((definition) => {
    const item = timelineState.items[definition.id] || {};
    const row = document.createElement('article');
    const state = item.status || (definition.id === timelineState.current ? 'active' : 'pending');
    row.className = `timeline-item timeline-${state}`;
    row.dataset.stage = definition.id;
    const marker = document.createElement('span'); marker.className = 'timeline-marker'; marker.setAttribute('aria-hidden', 'true');
    const content = document.createElement('div'); content.className = 'timeline-content';
    const heading = document.createElement('div'); heading.className = 'timeline-heading';
    const title = document.createElement('h3'); title.textContent = definition.label;
    const time = document.createElement('time');
    if (item.timestamp) { time.dateTime = item.timestamp; time.textContent = new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
    heading.append(title, time);
    const description = document.createElement('p'); description.textContent = timelineDescription(item, definition);
    content.append(heading, description); row.append(marker, content); return row;
  }));
  if (autoScroll.checked) timeline.scrollTop = timeline.scrollHeight;
}

function updateTimeline(data, historySteps = []) {
  const messages = historySteps.length ? historySteps : [data && data.message].filter(Boolean);
  const source = data || {};
  for (const message of messages) {
    const combinedText = `${source.stage || ''} ${message || ''}`.toLowerCase();
    const stageIds = /provider.*plan|plan.*provider|provider_and_plan/.test(combinedText)
      ? ['provider', 'plan']
      : [timelineStageId(source.stage, message, source.automation_status)].filter(Boolean);
    if (!stageIds.length) continue;
    if (/ez[- ]enroll selected.*credit check (not )?required|credit check is skipped/.test(String(message).toLowerCase())) timelineState.creditApplicable = false;
    const timestamp = timelineTimestamp(source);
    stageIds.forEach((stageId) => {
      if (stageId === 'credit' && timelineState.creditApplicable !== false) timelineState.creditApplicable = true;
      const item = timelineState.items[stageId] || { evidence: false };
      item.evidence = true;
      item.timestamp = item.timestamp || timestamp;
      item.evidenceMessage = String(message);
      if (source.portal_order_id) item.portalOrderId = source.portal_order_id;
      timelineState.items[stageId] = item;
      timelineState.current = stageId;
    });
  }
  const currentIndex = timelineStages.findIndex((definition) => definition.id === timelineState.current);
  timelineStages.forEach((definition, index) => {
    const item = timelineState.items[definition.id];
    if (!item || !item.evidence) return;
    if (index < currentIndex && item.status !== 'failure') item.status = 'complete';
  });
  const terminal = ['FAILED', 'CANCELLED', 'MANUAL_REVIEW_REQUIRED', 'AUTHENTICATION_FAILED'].includes(source.automation_status);
  if (terminal && timelineState.current) timelineState.items[timelineState.current].status = 'failure';
  if (source.portal_order_id || ['ORDER_PLACED', 'COMPLETED'].includes(source.automation_status)) {
    timelineState.items.completion = { evidence: true, status: 'complete', timestamp: timelineTimestamp(source), portalOrderId: source.portal_order_id || timelineState.portalOrderId };
    timelineState.portalOrderId = source.portal_order_id || timelineState.portalOrderId;
    timelineStages.forEach((definition) => { if (definition.id !== 'completion' && timelineState.items[definition.id]?.evidence) timelineState.items[definition.id].status = 'complete'; });
    timelineState.current = 'completion';
  }
  persistTimeline(); renderTimeline();
}

renderTimeline();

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
    updateTimeline(data, Array.isArray(data.steps) ? data.steps : []);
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
  socket.onmessage = (event) => { const data = JSON.parse(event.data); if (data.event !== 'browser_preview') { updateTimeline(data); addLog(data.message || data.event, data.severity || 'INFO'); } if (data.event !== 'browser_preview' && (data.stage || data.automation_status)) addActivity(`${data.stage || 'Execution'} · ${data.automation_status || data.event}`); if (data.portal_order_id) portal.textContent = `Confirmed portal order: ${data.portal_order_id}`; refresh(); };
  socket.onclose = () => { clearTimeout(reconnectTimer); reconnectTimer = setTimeout(connect, 1500); };
}
controls.forEach((button) => { button.onclick = async () => { if (!validId) return; button.disabled = true; const response = await api(`/${button.dataset.action}`, { method: 'POST' }); const data = await response.json(); addLog(data.message || data.detail || 'Control request completed.'); await refresh(); }; });
if (query.get('error')) addLog(query.get('error'));
refresh(); connect(); setInterval(updateElapsed, 1000); pollingTimer = setInterval(refresh, previewRefreshMs);
