import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const packagePath = process.argv[2] || 'playwright';
const { chromium } = require(path.resolve(packagePath));
const root = path.resolve('backend/app/static');
const orderId = 'ORD-FRONTEND-001';
const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const calls = [];
let statusReads = 0;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function send(socket, text) {
  const data = Buffer.from(text);
  const header = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
  socket.write(Buffer.concat([header, data]));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  calls.push(`${req.method} ${url.pathname}`);
  if (url.pathname === '/api/orders/security/public-key') return respond(res, { algorithm: 'RSA-OAEP-SHA256', public_key: publicKey });
  if (url.pathname === '/api/orders/create') return respond(res, { order_id: orderId, status: 'RECEIVED', automation_status: 'PENDING' }, 201);
  if (url.pathname === `/api/orders/${orderId}/run`) return respond(res, { order_id: orderId, status: 'IN_PROGRESS', automation_status: 'IN_PROGRESS', message: 'Automation started.' });
  if (url.pathname === `/api/orders/${orderId}/preview`) { res.writeHead(200, { 'content-type': 'image/png' }); res.end(png); return; }
  if (url.pathname === `/api/orders/${orderId}/status`) {
    statusReads += 1;
    const auth = statusReads < 3;
    return respond(res, { order_id: orderId, status: auth ? 'AUTHENTICATION_REQUIRED' : 'ORDER_PLACED', automation_status: auth ? 'AUTHENTICATION_REQUIRED' : 'ORDER_PLACED', created_at: new Date().toISOString(), stage: auth ? 'PORTAL_ACCESS' : 'ORDER_CONFIRMATION', message: auth ? 'Portal authentication is required.' : 'Order confirmed.', portal_order_id: auth ? null : 'SIM-300001', screenshot: auth ? null : `/api/orders/${orderId}/preview`, decision_required: false });
  }
  if (url.pathname.startsWith(`/api/orders/${orderId}/`) && ['pause', 'resume', 'stop'].includes(url.pathname.split('/').pop())) return respond(res, { order_id: orderId, status: 'IN_PROGRESS', automation_status: 'IN_PROGRESS', message: 'Control accepted.' });
  if (url.pathname.startsWith('/static/')) {
    const file = path.resolve(root, url.pathname.slice('/static/'.length) || 'index.html');
    if (!file.startsWith(root) || !fs.existsSync(file)) return respond(res, { detail: 'Not found' }, 404);
    res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'text/javascript' });
    res.end(fs.readFileSync(file));
    return;
  }
  respond(res, { detail: 'Not found' }, 404);
});

function respond(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
  setTimeout(() => send(socket, JSON.stringify({ event: 'connected', order_id: orderId })), 20);
  setTimeout(() => send(socket, JSON.stringify({ event: 'automation_progress', order_id: orderId, message: 'Authentication state received.' })), 40);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
const unexpected = [];
const consoleErrors = [];
page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
page.on('request', (request) => { if (request.url().includes('/api/orders/null') || request.url().includes('/api/orders/undefined')) unexpected.push(request.url()); });
await page.goto(`http://127.0.0.1:${address.port}/static/index.html`);
await page.locator('[name="ez_enroll"]').selectOption('true');
for (const name of ['ez_enroll_disclosure_acknowledged', 'autopay_paperless_disclosure_acknowledged', 'payment_disclosure_acknowledged', 'credit_card_billing_same_as_service']) {
  assert.equal(await page.locator(`[name="${name}"]`).evaluate((element) => element.required), true, `EZ requires ${name}`);
}
await page.locator('[name="ez_enroll"]').selectOption('false');
const fill = async (name, text) => page.locator(`[name="${name}"]`).fill(text);
await fill('first_name', 'Synthetic'); await fill('last_name', 'Tester'); await fill('phone', '2125550100'); await fill('email', 'synthetic@example.com');
await fill('address_line_1', '1 Main Street'); await fill('city', 'New York'); await fill('state', 'NY'); await fill('zip_code', '10001');
await page.locator('[name="dwelling_type"]').selectOption('HOUSE'); await page.locator('[name="ownership"]').selectOption('RENT'); await fill('lead_id', '1234567890'); await fill('provider', 'ProviderXX'); await fill('internet_speed_mbps', '300');
await page.locator('[name="pricing_term"]').selectOption('1_YEAR'); await page.locator('[name="equipment_type"]').selectOption('LEASED_GATEWAY'); await fill('account_holder_name', 'Synthetic Tester');
for (const name of ['speaking_to_account_holder', 'account_disclosure_acknowledged', 'installation_disclosure_acknowledged', 'broadband_label_acknowledged', 'synthetic_authorized', 'mailing_same_as_service', 'shipping_same_as_service']) await page.locator(`[name="${name}"]`).check();
await fill('ssn', '123-45-6789'); await fill('dob', '01/01/1980'); await page.locator('button[type="submit"]').click();
await page.waitForURL(new RegExp(`/static/dashboard.html\\?order_id=${orderId}`));
assert.equal(calls.filter((call) => call.includes('/api/orders/create')).length, 1);
assert.equal(calls.filter((call) => call.includes(`/${orderId}/run`)).length, 1);
assert.equal(unexpected.length, 0);
await page.waitForTimeout(500);
assert.match(await page.locator('#status').textContent(), /Authentication required|ORDER_PLACED/);
assert.match(await page.locator('#logs').textContent(), /Authentication state received/);
await page.reload();
await page.waitForTimeout(800);
assert.match(await page.locator('#portal-id').textContent(), /SIM-300001/);
await page.waitForFunction(() => document.querySelector('#preview-image').naturalWidth > 0);
const completedStatusReads = calls.filter((call) => call.endsWith(`/api/orders/${orderId}/status`)).length;
await page.waitForTimeout(900);
assert.equal(calls.filter((call) => call.endsWith(`/api/orders/${orderId}/status`)).length, completedStatusReads);
assert.equal(calls.filter((call) => call.includes('/api/orders/null')).length, 0);
assert.equal(calls.filter((call) => call.includes(`/${orderId}/pause`)).length, 0);
for (const viewport of [[1920, 1080], [1440, 900], [1366, 768], [390, 844]]) {
  await page.setViewportSize({ width: viewport[0], height: viewport[1] });
  await page.goto(`http://127.0.0.1:${address.port}/static/index.html`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `form horizontal overflow at ${viewport.join('x')}`);
  assert.equal(await page.locator('label').count() > 20, true, `schema form fields missing at ${viewport.join('x')}`);
  await page.goto(`http://127.0.0.1:${address.port}/static/dashboard.html?order_id=${orderId}`);
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `horizontal overflow at ${viewport.join('x')}`);
  const panelScroll = await page.evaluate(() => {
    const shell = getComputedStyle(document.querySelector('.dashboard-shell'));
    const logs = getComputedStyle(document.querySelector('#logs'));
    const activity = getComputedStyle(document.querySelector('#activity'));
    return { shellOverflow: shell.overflowY, logsOverflow: logs.overflowY, activityOverflow: activity.overflowY };
  });
  assert.equal(panelScroll.logsOverflow, 'auto', `session log should scroll within its panel at ${viewport.join('x')}`);
  assert.equal(panelScroll.activityOverflow, 'auto', `activity should scroll within its panel at ${viewport.join('x')}`);
  if (viewport[0] > 1000) assert.equal(panelScroll.shellOverflow, 'visible', 'desktop dashboard should retain normal page scrolling');
  await page.waitForFunction(() => document.querySelector('#preview-image').naturalWidth > 0);
  await page.locator('[data-zoom="1.5"]').click();
  await page.locator('[data-zoom="fit"]').click();
}
await page.locator('#fullscreen-preview').click();
assert.ok(['Expand', 'Exit full screen'].includes(await page.locator('#fullscreen-preview').textContent()));
if ((await page.locator('#fullscreen-preview').textContent()) === 'Exit full screen') await page.locator('#fullscreen-preview').click();
assert.deepEqual(consoleErrors, []);
await browser.close();
server.close();
console.log('frontend managed-browser integration: 1 passed; confirmed SIM-300001');
