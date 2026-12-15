import { isVisible, pause, waitFor } from "./dom.js";
import { portalDocuments, text, usable } from "./recommendations.js";

const VIDEO = {
    ULTIMATE_TV: /Ultimate TV/i,
    POPULAR_TV: /Popular TV/i,
    WORLD_SOCCER_TICKET: /World Soccer Ticket/i
};
const PHONE = { PROVIDERXX_VOICE_PREMIER: /ProviderXX Voice Premier/i };
const FORWARD = 'input[type="button"][value*="Forward"]';
const HOLDER = /Verify\s+that\s+you\s+are\s+speaking\s+to\s+the\s+Account\s+Holder/i;
const MESSAGES = '[role="alert"], [role="dialog"], .ui-dialog-content, .ui-dialog, .alert, .error, .error-message, .validation-error, .field-validation-error, .toast, .notification, .message, .modal.show, .notice-overlay';
const packagePattern = (requested, pack, options) =>
    requested === false ? /^None$/i : requested === true && Object.hasOwn(options, pack) ? options[pack] : null;
const failure = cause => new Error("Checkout requires review.", { cause });

export function checkoutRoot() {
    const candidates = portalDocuments().filter(({ path }) => path.includes("allconnect-frame") && path.includes("checkout"));
    return candidates.length === 1 ? candidates[0].root : null;
}

function radios(root, group) {
    return [...root.querySelectorAll(`input[type="radio"][name="${group}"]`)];
}

function visiblePrompt(root, pattern) {
    const walker = root.createTreeWalker?.(root.body, 4);
    for (let node = walker?.nextNode(); node; node = walker.nextNode()) {
        if (!/account|verify/i.test(node.textContent)) continue;
        for (let container = node.parentElement; container && container !== root.body; container = container.parentElement) {
            if (pattern.test(text(container)) && isVisible(container)) return true;
        }
    }
    return false;
}

export function checkoutStage() {
    const root = checkoutRoot();
    if (!root) return;
    if (radios(root, "verified").some(isVisible) && visiblePrompt(root, HOLDER)) return "ACCOUNT_HOLDER";
    if (radios(root, "labels").some(isVisible) && radios(root, "equipment").some(isVisible)) return "CHECKOUT_EQUIPMENT";
}

function label(control) {
    return [...(control.labels ?? [])].map(text).join(" ").trim() || text(control.parentElement);
}

function unique(controls) {
    return controls.length === 1 ? controls[0] : null;
}

function check(control, signal) {
    signal.throwIfAborted();
    if (!control || !isVisible(control) || (!control.checked && !usable(control))) throw failure("CHECKOUT_CONTROL_UNAVAILABLE");
    if (!control.checked) control.click();
    if (!control.checked) throw failure("SELECTION_MISMATCH");
}

async function chooseRadio(root, group, pattern, signal) {
    if (!pattern) throw failure("CHECKOUT_DATA_INVALID");
    const radio = await waitFor(() => {
        if (checkoutRoot() !== root) throw failure("CHOICE_CHANGED");
        return unique(radios(root, group).filter(radio =>
            pattern.test(label(radio)) && (usable(radio) || (isVisible(radio) && radio.checked))));
    }, { signal, timeout: 15000 });
    check(radio, signal);
}

function yesNo(value) {
    if (typeof value !== "boolean") throw failure("CHECKOUT_DATA_INVALID");
    return value ? /^Yes$/i : /^No$/i;
}

export function verifyAccountHolderCheckpoint(data) {
    const root = checkoutRoot();
    if (!root || checkoutStage() !== "ACCOUNT_HOLDER") throw failure("DESTINATION_CHANGED");
    const expected = {
        verified: data.speaking_to_account_holder, current: data.existing_provider_customer,
        ez: data.ez_enroll, autopay: data.autopay_paperless_discount,
        mailing: data.mailing_same_as_service, shipping: data.shipping_same_as_service
    };
    for (const [group, value] of Object.entries(expected)) {
        const pattern = yesNo(value);
        if (!unique(radios(root, group).filter(radio => radio.checked && isVisible(radio) && pattern.test(label(radio))))) {
            throw failure("DESTINATION_CHANGED");
        }
    }
    const checked = nodesRead(root);
    if (checked.length < (data.ez_enroll ? 2 : 1) || !checked.every(box => box.checked) ||
        data.account_disclosure_acknowledged !== true || (data.ez_enroll &&
        (data.ez_enroll_disclosure_acknowledged !== true || data.autopay_paperless_disclosure_acknowledged !== true)) ||
        data.mailing_same_as_service !== true || data.shipping_same_as_service !== true) {
        throw failure("DISCLOSURE_NOT_ACKNOWLEDGED");
    }
    if (data.speaking_to_account_holder &&
        (contactControl(root, "Contact phone")?.value.replace(/\D/g, "") !== data.phone?.replace(/\D/g, "") ||
        contactControl(root, "Email Address")?.value !== data.email)) throw failure("CHECKOUT_FIELD_INVALID");
}

const nodesRead = root => [...root.querySelectorAll('input[type="checkbox"]')]
    .filter(box => isVisible(box) && /read/i.test(label(box)));

function messages(root) {
    return [...root.querySelectorAll(MESSAGES)].filter(isVisible).map(text).filter(Boolean);
}

function addonGuard(root) {
    if (messages(root).some(value => /(phone|tv|video).*(unavailable|not available)/i.test(value))) {
        throw failure("ADDON_UNAVAILABLE");
    }
}

async function qualificationGuard(root, signal, onStep) {
    await pause(600, signal);
    if (checkoutRoot() !== root) throw failure("CHOICE_CHANGED");
    const shown = [...messages(root), ...messages(document)];
    if (!shown.length) return;
    const scenario = [
        [/The name entered doesn['’]t match our records for this customer\./i, "CUSTOMER_NAME_MISMATCH"],
        [/An active ProviderXX account already exists at this address\./i, "CUSTOMER_ACCOUNT_EXISTS"],
        [/This customer has a past-due balance .* with ProviderXX/i, "CUSTOMER_PAST_DUE"]
    ].find(([pattern]) => shown.some(value => pattern.test(value)))?.[1];
    if (scenario) onStep(scenario, "MANUAL_REVIEW");
    throw failure("QUALIFICATION_PORTAL_MESSAGE");
}

function contactControl(root, name) {
    return unique([...root.querySelectorAll("input")].filter(input =>
        usable(input) && (input.getAttribute("aria-label") === name || [...(input.labels ?? [])].some(item => text(item) === name))
    ));
}

async function fillContact(root, name, value, signal) {
    if (typeof value !== "string" || !value.trim()) throw failure("CHECKOUT_DATA_INVALID");
    const field = await waitFor(() => contactControl(root, name), { signal, timeout: 15000 });
    signal.throwIfAborted();
    if (checkoutRoot() !== root || !root.contains(field)) throw failure("CHOICE_CHANGED");
    const setter = Object.getOwnPropertyDescriptor(field.ownerDocument.defaultView.HTMLInputElement.prototype, "value").set;
    setter.call(field, value);
    const EventType = field.ownerDocument.defaultView.Event;
    field.dispatchEvent(new EventType("input", { bubbles: true }));
    field.dispatchEvent(new EventType("change", { bubbles: true }));
    const normalize = name === "Contact phone" ? input => input.replace(/\D/g, "") : input => input;
    if (normalize(field.value) !== normalize(value) || field.validity?.valid === false) throw failure("CHECKOUT_FIELD_INVALID");
}

export async function runCheckout({ data, stage, signal, advance, review, choose, onStep, onProgress }) {
    const current = () => {
        signal.throwIfAborted();
        const root = checkoutRoot();
        if (!root) throw failure("CHECKOUT_CONTROL_UNAVAILABLE");
        return root;
    };
    const forward = async (root, source, destination) => {
        await review(signal);
        await advance(source, source, destination, () => {
            if (current() !== root) throw failure("CHOICE_CHANGED");
            return unique([...root.querySelectorAll(FORWARD)].filter(usable));
        });
    };
    if (stage === "CHECKOUT_ENTRY") {
        const root = current();
        onStep("ADDON_SELECTION", "SELECT_ADDONS");
        addonGuard(root);
        await chooseRadio(root, "video", packagePattern(data.video_service, data.video_package, VIDEO), signal);
        addonGuard(root);
        await chooseRadio(root, "phone", packagePattern(data.phone_service, data.phone_package, PHONE), signal);
        addonGuard(root);
        await forward(root, stage, "CHECKOUT_EQUIPMENT");
        stage = "CHECKOUT_EQUIPMENT";
    }
    if (stage === "CHECKOUT_EQUIPMENT") {
        const root = current();
        onStep("EQUIPMENT_SELECTION", "ACKNOWLEDGE_BROADBAND_LABEL");
        if (!["REQUESTED", "NOT_REQUESTED"].includes(data.broadband_label_choice)) throw failure("CHECKOUT_DATA_INVALID");
        await chooseRadio(root, "labels", data.broadband_label_choice === "REQUESTED" ? /Customer requested/i : /Customer did not request/i, signal);
        if (data.broadband_label_acknowledged !== true) throw failure("DISCLOSURE_NOT_ACKNOWLEDGED");
        check(unique([...root.querySelectorAll('input[type="checkbox"]')].filter(box => isVisible(box) && /\bread\b/i.test(label(box)))), signal);
        onStep("EQUIPMENT_SELECTION", "SELECT_EQUIPMENT");
        if (!["LEASED_GATEWAY", "CUSTOMER_OWNED"].includes(data.equipment_type)) throw failure("CHECKOUT_DATA_INVALID");
        const equipment = () => radios(root, "equipment").filter(usable);
        const requested = data.equipment_type === "LEASED_GATEWAY" ? /Leased Gateway/i : /EQUIPMENT OWN/i;
        let selected = unique(equipment().filter(radio => requested.test(label(radio))));
        if (!selected) {
            const options = equipment().map((radio, index) => ({ id: `equipment_${index}`, label: label(radio) }))
                .filter(option => option.label);
            if (!options.length) throw failure("EQUIPMENT_UNAVAILABLE");
            await onProgress({ currentStep: "EQUIPMENT_STOCK" });
            const id = await choose("Choose an available equipment option", options, signal);
            const choice = options.find(option => option.id === id);
            if (!choice || current() !== root) throw failure("CHOICE_CHANGED");
            selected = unique(equipment().filter(radio => label(radio) === choice.label));
        }
        check(selected, signal);
        if (data.now_tv === true) await chooseRadio(root, "nowtv", /NOW TV/i, signal);
        await forward(root, stage, "ACCOUNT_HOLDER");
    }
    const root = current();
    onStep("ACCOUNT_HOLDER_QUALIFICATION", "VERIFY_ACCOUNT_HOLDER");
    await chooseRadio(root, "verified", yesNo(data.speaking_to_account_holder), signal);
    await qualificationGuard(root, signal, onStep);
    if (data.speaking_to_account_holder) {
        onStep("ACCOUNT_HOLDER_QUALIFICATION", "FILL_CONTACT");
        await fillContact(root, "Contact phone", data.phone, signal);
        await fillContact(root, "Email Address", data.email, signal);
    }
    onStep("ACCOUNT_HOLDER_QUALIFICATION", "SELECT_QUALIFICATION_OPTIONS");
    await chooseRadio(root, "current", yesNo(data.existing_provider_customer), signal);
    await qualificationGuard(root, signal, onStep);
    await chooseRadio(root, "ez", yesNo(data.ez_enroll), signal);
    await chooseRadio(root, "autopay", yesNo(data.autopay_paperless_discount), signal);
    onStep("DISCLOSURES", "VERIFY_ACKNOWLEDGEMENTS");
    if (data.account_disclosure_acknowledged !== true || (data.ez_enroll &&
        (data.ez_enroll_disclosure_acknowledged !== true || data.autopay_paperless_disclosure_acknowledged !== true))) {
        throw failure("DISCLOSURE_NOT_ACKNOWLEDGED");
    }
    const readBoxes = () => nodesRead(root);
    const count = data.ez_enroll ? 2 : 1;
    const boxes = await waitFor(() => {
        if (current() !== root) throw failure("CHOICE_CHANGED");
        const found = readBoxes();
        return found.length >= count ? found : null;
    }, { signal, timeout: 15000 });
    if (boxes.length > count) {
        await onProgress({ currentStep: "ADDITIONAL_DISCLOSURE" });
        const id = await choose("The simulator requires an additional disclosure", [
            { id: "ACKNOWLEDGE_ADDITIONAL_DISCLOSURE", label: "Acknowledge the additional disclosure" },
            { id: "REJECT_ADDITIONAL_DISCLOSURE", label: "Do not continue" }
        ], signal);
        signal.throwIfAborted();
        if (id === "REJECT_ADDITIONAL_DISCLOSURE") return { currentStep: "ADDITIONAL_DISCLOSURE_DECLINED", cancelled: true };
        if (id !== "ACKNOWLEDGE_ADDITIONAL_DISCLOSURE" || current() !== root ||
            readBoxes().some((box, index) => box !== boxes[index]) || readBoxes().length !== boxes.length) {
            throw failure("CHOICE_CHANGED");
        }
    }
    for (const box of boxes) check(box, signal);
    onStep("ACCOUNT_HOLDER_QUALIFICATION", "SELECT_ADDRESS_OPTIONS");
    await chooseRadio(root, "mailing", yesNo(data.mailing_same_as_service), signal);
    await chooseRadio(root, "shipping", yesNo(data.shipping_same_as_service), signal);
    if (!data.mailing_same_as_service || !data.shipping_same_as_service) {
        return { currentStep: "SEPARATE_ADDRESS_REVIEW", checkpoint: true };
    }
    return { currentStep: "ACCOUNT_HOLDER_VERIFIED", checkpoint: true };
}
