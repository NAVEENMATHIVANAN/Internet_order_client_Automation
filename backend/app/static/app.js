const form = document.querySelector('#order-form');
const ez = document.querySelector('#ez');
const identity = document.querySelector('#identity');
const payment = document.querySelector('#payment');
const message = document.querySelector('#message');
const submit = form.querySelector('button[type="submit"]');

const value = (values, name) => values[name] || '';
const checked = (values, name) => values[name] === 'on';
const address = (values, prefix) => ({
  address_line_1: value(values, `${prefix}address_line_1`),
  unit_type: value(values, `${prefix}unit_type`) || null,
  unit_number: value(values, `${prefix}unit_number`) || null,
  city: value(values, `${prefix}city`),
  state: value(values, `${prefix}state`),
  zip_code: value(values, `${prefix}zip_code`),
});

function updateVisibility() {
  const isEz = ez.value === 'true';
  identity.hidden = isEz;
  payment.hidden = !isEz;
  identity.querySelectorAll('input').forEach((field) => { field.required = !isEz; });
  payment.querySelectorAll('input, select').forEach((field) => { field.required = isEz; });
  document.querySelector('#ez-disclosure input').required = isEz;
  document.querySelector('input[name="autopay_paperless_disclosure_acknowledged"]').required = isEz;
  document.querySelector('input[name="payment_disclosure_acknowledged"]').required = isEz;
  document.querySelector('input[name="credit_card_billing_same_as_service"]').required = isEz;
  for (const id of ['mailing-address', 'shipping-address']) {
    const same = document.querySelector(`#${id === 'mailing-address' ? 'mailing-same' : 'shipping-same'}`).checked;
    document.querySelector(`#${id}`).hidden = same;
    document.querySelector(`#${id}`).querySelectorAll('input').forEach((field) => { field.required = !same; });
  }
}
ez.addEventListener('change', updateVisibility);
document.querySelector('#mailing-same').addEventListener('change', updateVisibility);
document.querySelector('#shipping-same').addEventListener('change', updateVisibility);
updateVisibility();

function updateSummary() {
  const values = Object.fromEntries(new FormData(form));
  document.querySelector('[data-summary="provider"]').textContent = value(values, 'provider') || 'Not selected';
  document.querySelector('[data-summary="plan"]').textContent = value(values, 'internet_speed_mbps') ? `${value(values, 'internet_speed_mbps')} Mbps` : 'Not selected';
  document.querySelector('[data-summary="term"]').textContent = value(values, 'pricing_term') || 'Not selected';
  document.querySelector('[data-summary="enrollment"]').textContent = value(values, 'ez_enroll') === 'true' ? 'EZ enrollment' : 'Non-EZ credit check';
  document.querySelector('[data-summary="installation"]').textContent = value(values, 'installation_type') === 'PRO_INSTALL' ? 'Professional installation' : 'Standard shipping';
}
form.addEventListener('input', updateSummary);
form.addEventListener('change', updateSummary);
form.addEventListener('invalid', (event) => {
  const label = event.target.closest('label');
  if (label) label.classList.add('has-error');
}, true);
updateSummary();

function pemBytes(pem) {
  const raw = atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, ''));
  return Uint8Array.from(raw, (character) => character.charCodeAt(0)).buffer;
}
async function encrypt(publicKeyPem, plaintext) {
  const key = await crypto.subtle.importKey('spki', pemBytes(publicKeyPem), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, new TextEncoder().encode(plaintext));
  let binary = '';
  new Uint8Array(encrypted).forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary);
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  updateVisibility();
  if (!form.reportValidity()) return;
  submit.disabled = true;
  const values = Object.fromEntries(new FormData(form));
  const isEz = value(values, 'ez_enroll') === 'true';
  const body = {
    customer: { prefix: value(values, 'prefix') || null, first_name: value(values, 'first_name'), middle_initial: value(values, 'middle_initial') || null, last_name: value(values, 'last_name'), suffix: value(values, 'suffix') || null, phone: value(values, 'phone'), email: value(values, 'email') },
    service_address: { ...address(values, ''), dwelling_type: value(values, 'dwelling_type'), ownership: value(values, 'ownership'), moving_status: checked(values, 'moving_status'), move_in_date: value(values, 'move_in_date') || null },
    order: { lead_id: value(values, 'lead_id'), provider: value(values, 'provider'), customer_type: value(values, 'customer_type'), service_category: value(values, 'service_category'), internet_speed_mbps: Number(value(values, 'internet_speed_mbps')), pricing_term: value(values, 'pricing_term'), video_service: checked(values, 'video_service'), video_package: checked(values, 'video_service') ? value(values, 'video_package') || null : null, phone_service: checked(values, 'phone_service'), phone_package: checked(values, 'phone_service') ? value(values, 'phone_package') || null : null, now_tv: checked(values, 'now_tv'), equipment_type: value(values, 'equipment_type') },
    qualification: { account_holder_name: value(values, 'account_holder_name'), speaking_to_account_holder: checked(values, 'speaking_to_account_holder'), existing_provider_customer: checked(values, 'existing_provider_customer'), ez_enroll: isEz, autopay_paperless_discount: checked(values, 'autopay_paperless_discount'), mailing_same_as_service: checked(values, 'mailing_same_as_service'), shipping_same_as_service: checked(values, 'shipping_same_as_service'), mailing_address: checked(values, 'mailing_same_as_service') ? null : address(values, 'mailing_'), shipping_address: checked(values, 'shipping_same_as_service') ? null : address(values, 'shipping_'), account_disclosure_acknowledged: checked(values, 'account_disclosure_acknowledged'), ez_enroll_disclosure_acknowledged: checked(values, 'ez_enroll_disclosure_acknowledged'), autopay_paperless_disclosure_acknowledged: checked(values, 'autopay_paperless_disclosure_acknowledged') },
    installation: { installation_type: value(values, 'installation_type'), preferred_date: value(values, 'preferred_date') || null, preferred_time: value(values, 'preferred_time') || null, installation_disclosure_acknowledged: checked(values, 'installation_disclosure_acknowledged') },
    disclosures: { broadband_label_choice: value(values, 'broadband_label_choice'), broadband_label_acknowledged: checked(values, 'broadband_label_acknowledged'), payment_disclosure_acknowledged: checked(values, 'payment_disclosure_acknowledged'), credit_card_billing_same_as_service: checked(values, 'credit_card_billing_same_as_service') }
  };
  let orderId = null;
  try {
    message.textContent = 'Preparing secure order…';
    const keyResponse = await fetch('/api/orders/security/public-key');
    if (!keyResponse.ok) throw new Error('Secure input setup failed.');
    const keyData = await keyResponse.json();
    const createResponse = await fetch('/api/orders/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const created = await createResponse.json();
    if (!createResponse.ok || !created.order_id) throw new Error(created.detail || 'Order creation failed.');
    orderId = created.order_id;
    const run = { synthetic_authorized: checked(values, 'synthetic_authorized') };
    if (isEz) {
      run.encrypted_payment = { encrypted_card_type: await encrypt(keyData.public_key, value(values, 'card_type')), encrypted_card_number: await encrypt(keyData.public_key, value(values, 'card_number')), encrypted_cardholder_name: await encrypt(keyData.public_key, value(values, 'cardholder_name')), encrypted_expiry_month: await encrypt(keyData.public_key, value(values, 'expiry_month')), encrypted_expiry_year: await encrypt(keyData.public_key, value(values, 'expiry_year')) };
      run.encrypted_cvv = await encrypt(keyData.public_key, value(values, 'cvv'));
    } else {
      run.encrypted_identity = { encrypted_ssn: await encrypt(keyData.public_key, value(values, 'ssn')), encrypted_dob: await encrypt(keyData.public_key, value(values, 'dob')) };
    }
    const runResponse = await fetch(`/api/orders/${encodeURIComponent(orderId)}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(run) });
    if (!runResponse.ok) { const failed = await runResponse.json(); throw new Error(failed.detail || 'Automation could not be started.'); }
    sessionStorage.setItem('order_id', orderId);
    location.assign(`/static/dashboard.html?order_id=${encodeURIComponent(orderId)}`);
  } catch (error) {
    if (orderId) { sessionStorage.setItem('order_id', orderId); location.assign(`/static/dashboard.html?order_id=${encodeURIComponent(orderId)}&error=${encodeURIComponent(error.message)}`); return; }
    message.textContent = error.message;
    submit.disabled = false;
  }
});
