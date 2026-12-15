import { isVisible, waitFor } from "./dom.js";
import { EXACT_CONTROLS, portalDocuments, text, usable } from "./recommendations.js";
import { planTerms } from "./reconciliation.js";

const ORIGIN = "https://lemon-forest-0915c3c1e.6.azurestaticapps.net";
export const syntheticEnabled = flag => flag === true && globalThis.location?.origin === ORIGIN;
export const only = items => items.length === 1 ? items[0] : null;
const controls = (root, selector) => [...root.querySelectorAll(selector)].filter(usable);
const button = (root, name) => only(controls(root, EXACT_CONTROLS).filter(el =>
    name.test(el.getAttribute("aria-label") || el.value || text(el))));
const failure = () => new Error("Synthetic simulator form is unavailable or invalid.", { cause: "SYNTHETIC_FORM_INVALID" });
const until = (find, signal) => waitFor(find, { signal, timeout: 20000 });
const CREDIT_DOB = 'input[placeholder="MM/DD/YYYY"]';

function panel(root, heading, selector) {
    const walker = root.body && root.createTreeWalker?.(root.body, 4);
    for (let node = walker?.nextNode(); node; node = walker.nextNode()) {
        if (node.textContent.trim() !== heading || !isVisible(node.parentElement)) continue;
        for (let scope = node.parentElement; scope && scope !== root.body; scope = scope.parentElement) {
            if (scope.querySelector(selector)) return scope;
        }
    }
}

export function hasCreditForm(root) {
    const scope = panel(root, "CREDIT CHECK", CREDIT_DOB);
    return scope && [...scope.querySelectorAll(CREDIT_DOB)].some(isVisible);
}

const normalize = (input, value) => /[a-z]/i.test(value) ? input.trim() : input.replace(/\D/g, "");
const valid = (field, value) => usable(field) && !field.readOnly && field.validity?.valid !== false &&
    Boolean(field.value) && normalize(field.value, value) === normalize(value, value);

function fill(field, value) {
    if (!usable(field) || field.readOnly) throw failure();
    const view = field.ownerDocument.defaultView;
    field.focus();
    Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value").set.call(field, value);
    for (const type of ["input", "change"]) field.dispatchEvent(new view.Event(type, { bubbles: true }));
    field.blur();
    if (!valid(field, value)) throw failure();
}

function populate(fields, find, expiresAt) {
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) throw failure();
    let timer;
    const clear = () => {
        clearTimeout(timer);
        for (const [field, fixture] of fields) {
            if (normalize(field.value, fixture) === normalize(fixture, fixture)) field.value = "";
        }
        fields.length = 0;
    };
    try {
        for (const [field, fixture] of fields) fill(field, fixture);
    } catch (error) {
        clear();
        throw error;
    }
    timer = setTimeout(clear, expiresAt - Date.now());
    return {
        clear,
        find: () => Date.now() < expiresAt && fields.length > 0 &&
            fields.every(([field, fixture]) => field.isConnected && valid(field, fixture)) && find()
    };
}

export function creditStatus(root) {
    const body = text(root.body);
    if (/Credit Check Status:\s*(?:DECLINED|REJECTED|FAILED|ERROR)|(?:Processing|LineItem) Status:\s*(?:FAILURE|FAILED|ERROR)/i.test(body)) {
        return "CREDIT_DECLINED";
    }
    if (/Credit Check Status:\s*APPROVED/i.test(body) && /Processing Status:\s*SUCCESS/i.test(body) &&
        /LineItem Status:\s*SUCCESS/i.test(body)) return "CREDIT_APPROVED";
}

export async function fillSyntheticCredit(root, signal, loadSecure) {
    if (!syntheticEnabled(true)) throw failure();
    const ssn = 'input:not([type="button"]):not([type="submit"]):not([type="hidden"]):not([placeholder="MM/DD/YYYY"])';
    const fields = await until(() => {
        const scope = panel(root, "CREDIT CHECK", CREDIT_DOB);
        if (!scope) return;
        const birth = only(controls(scope, CREDIT_DOB)), identity = only(controls(scope, ssn));
        if (birth && identity) return { birth, identity };
    }, signal);
    signal.throwIfAborted();
    const values = await loadSecure("credit");
    signal.throwIfAborted();
    if (!/^000-\d{2}-\d{4}$/.test(values?.ssn) || values?.dob !== "01/01/1980") throw failure();
    return populate([[fields.identity, values.ssn], [fields.birth, values.dob]],
        () => button(root, /^Run Credit Check$/i), values.expiresAt);
}

const label = input => input.getAttribute("aria-label") || [...(input.labels ?? [])].map(element => {
    const copy = element.cloneNode(true);
    for (const child of copy.querySelectorAll("input, select, textarea, button")) child.remove();
    return text(copy);
}).join(" ");
function check(control) {
    if (!usable(control)) throw failure();
    if (!control.checked) control.click();
    if (!control.checked) throw failure();
}

export const paymentForward = root => {
    const last = [...root.querySelectorAll('input[type="button"][value*="Forward"]')].filter(isVisible).at(-1);
    return last ? (usable(last) ? last : null) : button(root, /\bForward\b/i);
};

export async function fillSyntheticPayment(root, { ez, billingSame, signal, loadSecure }) {
    if (!syntheticEnabled(true)) throw failure();
    const checkbox = 'input[type="checkbox"]';
    const disclosure = await until(() => {
        if (ez) {
            const box = only(controls(root, ".box.tinted").filter(el => /To confirm the card has sufficient funds/i.test(text(el))));
            return box && only(controls(box, 'label.m-read input[type="checkbox"]'));
        }
        const box = panel(root, "PAYMENT INFORMATION", checkbox);
        return box && only(controls(box, checkbox));
    }, signal);
    signal.throwIfAborted();
    check(disclosure);
    const add = await until(() => {
        const section = root.querySelector(".box.payinfo") ?? root;
        const radio = only(controls(section, 'input[type="radio"]').filter(el =>
            el.name === "addcard" || /Add a New Credit Card/i.test(label(el))));
        return radio ?? button(root, /^Add a New Credit Card$/i);
    }, signal);
    signal.throwIfAborted();
    if (add.type === "radio") check(add);
    else if (!labelledCardFields(root)) add.click();
    const billing = await until(() => only(controls(root, 'input[type="radio"][name="billing"], .box.payinfo .billing input[type="radio"]')
        .filter(el => label(el).trim().toLowerCase() === (billingSame ? "yes" : "no"))), signal);
    signal.throwIfAborted();
    check(billing);
    // Python chooses No where configured but does not provide verified alternate-address fields.
    if (!billingSame) return null;
    if (!labelledCardFields(root)) {
        const edit = await until(() => button(root, /^Edit Secure Fields$/i), signal);
        signal.throwIfAborted();
        edit.click();
    }
    const fields = await until(() => labelledCardFields(root), signal);
    signal.throwIfAborted();
    const option = only([...fields.type.options].filter(el => text(el) === "Visa" && !el.matches(":disabled")));
    if (!option) throw failure();
    fields.type.value = option.value;
    fields.type.dispatchEvent(new root.defaultView.Event("change", { bubbles: true }));
    if (fields.type.value !== option.value) throw failure();
    const card = await loadSecure("payment");
    signal.throwIfAborted();
    if (card?.card_type !== "Visa" || card.card_number !== "4" + "1".repeat(15) ||
        card.cardholder_name !== "Synthetic Customer" || card.cvv !== "123" ||
        !/^(?:0?[1-9]|1[0-2])$/.test(card.expiry_month) || !/^\d{4}$/.test(card.expiry_year)) throw failure();
    return populate([
        [fields.pan, card.card_number], [fields.name, card.cardholder_name], [fields.cvv, card.cvv],
        [fields.month, card.expiry_month.padStart(2, "0")], [fields.year, card.expiry_year]
    ], () => fields.type.isConnected && fields.type.value === option.value && billing.checked &&
        disclosure.checked && paymentForward(root), card.expiresAt);
}

function labelledCardFields(root) {
    const fields = {};
    for (const [key, name] of Object.entries({
        type: "Card Type", pan: "Card Number", name: "Card Holder Name",
        cvv: "CVV Code", month: "Expiration month", year: "Expiration year"
    })) {
        fields[key] = only(controls(root, key === "type" ? "select" : "input").filter(el => label(el) === name));
        if (!fields[key]) return null;
    }
    return fields;
}

export const submitOrder = root => button(root, /^Submit Order$/i);
// Order Summary is sometimes rendered in the portal's accessible checkout frame.
// Search every same-origin portal document, and require the actual Place Order
// control rather than treating the internal order id or a summary link as proof.
export const placeOrder = () => {
    const matches = portalDocuments().flatMap(({ root }) => [
        ...root.querySelectorAll("form#checkoutForm input#placeOrder"),
        ...root.querySelectorAll('input#placeOrder[value="Place Order"], button#placeOrder, [role="button"]#placeOrder')
    ].filter(usable));
    return only([...new Set(matches)]);
};
export const retryPayment = root => button(root, /^(?:Retry|Try Again)$/i);

export function terminalProblem(evidence) {
    for (const { root } of portalDocuments()) {
        const body = text(root.body);
        if (/duplicate submission|already submitted/i.test(body)) return "DUPLICATE_SUBMISSION_PROTECTION";
        if (/order (?:was )?not placed|unable to place (?:the )?order/i.test(body)) return "ORDER_NOT_PLACED";
        if (/close call/i.test(body)) return "CONFIRMATION_ID_MISSING";
        if (evidence && /thank you|order (?:successfully )?placed|order confirmation/i.test(body)) {
            const line = /^(?:Internet Plan|Internet Speed)\s*:\s*(.+)$/im.exec(root.body?.innerText ?? "")?.[1];
            const { speed, term } = planTerms(line ?? "");
            if ((speed != null && speed !== evidence.plan?.speed) || (term != null && term !== evidence.plan?.term)) {
                return "ORDER_DETAILS_MISMATCH";
            }
        }
    }
}

export function confirmationId() {
    const ids = new Set();
    for (const { root } of portalDocuments()) {
        const body = text(root.body);
        if (/close call|order (?:was )?not placed|duplicate submission/i.test(body) ||
            !/thank you|order (?:successfully )?placed|order confirmation/i.test(body)) continue;
        for (const match of body.matchAll(/\b(?:order|confirmation)\s+(?:id|number)\s*(?:is\s*)?[:#]?\s*([A-Z0-9][A-Z0-9-]{5,39})\b/gi)) {
            if (/\d/.test(match[1])) ids.add(match[1]);
        }
    }
    return ids.size === 1 ? [...ids][0] : null;
}
