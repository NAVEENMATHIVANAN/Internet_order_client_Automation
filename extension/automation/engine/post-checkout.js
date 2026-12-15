import { checkoutRoot, verifyAccountHolderCheckpoint } from "./checkout.js";
import { isVisible, pause, waitFor } from "./dom.js";
import { EXACT_CONTROLS, exactControl, portalDocuments, text, usable } from "./recommendations.js";
import { reconcileReview, reviewApproval, reconcileOrderSummary } from "./reconciliation.js";
import { DESTINATION_TIMEOUT } from "./stages.js";
import { confirmationId, creditStatus, fillSyntheticCredit, fillSyntheticPayment, hasCreditForm, paymentForward, placeOrder,
    retryPayment, submitOrder, syntheticEnabled, terminalProblem } from "./synthetic.js";

const FORWARD = 'input[type="button"][value*="Forward"]';
const CONFIRM = 'input.cbtn[value="Confirm Installation >"]';
const INSTALL = "div.box.itype";
const NOTICE = '.notice-overlay, [role="alert"], [role="dialog"], [role="alertdialog"], .ui-dialog, .ui-dialog-content, .alert, .error, .validation-error';
const FAILURE = cause => new Error("Simulator continuation stopped.", { cause });
const QUALIFICATION = [
    ["CUSTOMER_NAME_MISMATCH", /The name entered doesn['’]t match our records for this customer\./i],
    ["CUSTOMER_ACCOUNT_EXISTS", /An active ProviderXX account already exists at this address\./i],
    ["CUSTOMER_PAST_DUE", /This customer has a past-due balance .* with ProviderXX/i],
    ["POST_CHECKOUT_EXISTING_SERVICE", /This customer has active ProviderXX service at another address\. Is the customer moving\?/i]
];
const QUALIFICATION_RULES = [
    ["DEPOSIT_REQUIRED", /(?:deposit (?:is )?required|required deposit|deposit of \$)/i],
    ["AGE_RESTRICTION", /under 18|minor|age requirement/i],
    ["IDENTITY_UNVERIFIED", /identity.*(?:unable|cannot|could not)|verification.*failed/i],
    ["CREDIT_DECLINED", /declined|rejected/i],
    ["CREDIT_SERVICE_UNAVAILABLE", /credit.*(?:temporarily unavailable|service unavailable|try again)/i]
];
const PAYMENT_RULES = [
    ["CARD_NUMBER_INVALID", /card number.*(?:invalid|mistyped)|mistyped.*card/i],
    ["CARD_EXPIRY_INVALID", /(?:expiry|expiration).*(?:past|invalid)/i],
    ["PAYMENT_DECLINED", /declined|rejected/i],
    ["DEPOSIT_REQUIRED", /(?:deposit (?:is )?required|required deposit|deposit of \$)/i],
    ["INSUFFICIENT_FUNDS", /insufficient funds/i],
    ["CARD_EXPIRED", /expired/i],
    ["SECURITY_CODE_INVALID", /security code|cvv/i],
    ["BILLING_ZIP_MISMATCH", /billing.*zip|zip.*match/i],
    ["BILLING_STREET_MISMATCH", /billing.*street|street.*match/i],
    ["CARD_TYPE_UNSUPPORTED", /unsupported.*card|card.*unsupported/i],
    ["CARDHOLDER_NAME_REQUIRED", /cardholder.*required|name.*required/i],
    ["PAYMENT_LOCKED", /payment.*locked|three.*attempt/i],
    ["PAYMENT_SERVICE_UNAVAILABLE", /payment.*unavailable|service.*unavailable/i],
    ["RETRY_THEN_CONTINUE", /temporary|transient|try again|retry/i]
];
export const POST_CHECKPOINTS = new Set([
    ...[...PAYMENT_RULES, ...QUALIFICATION_RULES].map(([scenario]) => scenario), "CREDIT_CHECK_REQUIRED", "PAYMENT_REQUIRED",
    "BILLING_ADDRESS_REVIEW", "CONFIRMATION_ID_MISSING", "ORDER_NOT_PLACED", "ORDER_DETAILS_MISMATCH",
    "DUPLICATE_SUBMISSION_PROTECTION",
    "CUSTOMER_NAME_MISMATCH", "CUSTOMER_PAST_DUE", "QUALIFICATION_REVIEW", "SELF_INSTALL_ONLY",
    "INSTALLATION_ALTERNATIVE", "INSTALLATION_UNAVAILABLE", "FINAL_PRICING_UNVERIFIED", "FINAL_PRICE_APPROVED",
    "CUSTOMER_NAME_CORRECTION_LIMIT", "FINAL_RECONCILIATION_REVIEW", "FINAL_AUTHORIZATION_UNAVAILABLE"
]);
export const POST_CANCELLATIONS = new Set([
    "SYNTHETIC_CONTINUATION_DECLINED", "EXISTING_ACCOUNT_DECLINED", "INSTALLATION_DATE_DECLINED",
    "INSTALLATION_ALTERNATIVE_DECLINED", "FINAL_PRICE_REJECTED", "CUSTOMER_NAME_CORRECTION_DECLINED",
    "FINAL_AUTHORIZATION_DECLINED", "INSTALLATION_APPOINTMENT_DECLINED", "SYNTHETIC_ACTION_DECLINED"
]);
const only = items => items.length === 1 ? items[0] : null;
const nodes = (root, selector) => [...root.querySelectorAll(selector)];
const controls = (root, selector) => nodes(root, selector).filter(usable);
const notices = root => [...new Set([root, document])].flatMap(scope => nodes(scope, NOTICE).filter(isVisible));
const containsHeading = (root, label) => {
    const walker = root.createTreeWalker?.(root.body, 4);
    for (let node = walker?.nextNode(); node; node = walker.nextNode()) {
        if (node.textContent.trim().toUpperCase() === label && isVisible(node.parentElement)) return true;
    }
    return false;
};

function qualificationNotice(root) {
    const shown = notices(root);
    for (const [stage, pattern] of QUALIFICATION) {
        const candidates = shown.filter(el => pattern.test(text(el)));
        if (candidates.length) return { stage, popup: candidates.find(el =>
            !candidates.some(other => other !== el && el.contains(other))) };
    }
    return null;
}

function qualificationControl(root, stage, label) {
    const notice = qualificationNotice(root);
    if (notice?.stage !== stage || !notice.popup) return null;
    for (let scope = notice.popup; scope; scope = scope.parentElement?.closest(NOTICE)) {
        const button = exactControl(scope, label);
        if (button) return button;
    }
    return null;
}

export function postCheckoutStage() {
    if (syntheticEnabled(true) && /\/(?:order-summary|order-confirmation)(?:\/|$)/i.test(location.pathname)) {
        if (terminalProblem()) return "ORDER_TERMINAL_REVIEW";
        if (confirmationId()) return "ORDER_CONFIRMATION";
        if (placeOrder()) return "ORDER_SUMMARY";
    }
    const root = checkoutRoot();
    if (!root) return;
    const known = qualificationNotice(root);
    if (known) return known.stage;
    const credit = creditStatus(root);
    // A rendered downstream section does not make it the current step while credit inputs are visible.
    const qualificationBlock = notices(root).some(el => QUALIFICATION_RULES.some(([, pattern]) => pattern.test(text(el))));
    if (credit !== "CREDIT_APPROVED" && hasCreditForm(root)) {
        return qualificationBlock ? "QUALIFICATION_REVIEW" : credit ?? "CREDIT_CHECK_REQUIRED";
    }
    if (containsHeading(root, "ORDER REVIEW")) return "ORDER_REVIEW";
    if (nodes(root, ".box.payinfo").some(isVisible) || containsHeading(root, "PAYMENT INFORMATION")) {
        const { scenario, advance } = paymentRequirement(root);
        return scenario !== "PAYMENT_REQUIRED" && !advance
            ? "PAYMENT_VALIDATION" : "PAYMENT_REVIEW";
    }
    if (qualificationBlock) return "QUALIFICATION_REVIEW";
    if (credit === "CREDIT_DECLINED") return credit;
    if (nodes(root, INSTALL).some(isVisible)) {
        if (paymentForward(root) && !nodes(root, CONFIRM).some(isVisible)) return "INSTALLATION_FORWARD";
        return credit === "CREDIT_APPROVED" ? credit : "INSTALLATION_SELECTION";
    }
    if (containsHeading(root, "CREDIT CHECK")) return "CREDIT_CHECK_REQUIRED";
}

export function paymentRequirement(root) {
    const shown = notices(root).map(text);
    const condition = PAYMENT_RULES.find(([, pattern]) => shown.some(message => pattern.test(message)));
    if (condition) return { scenario: condition[0], advance: false };
    const page = text(root.body);
    if (/(?:\bdeposit (?:is )?required\b)/i.test(page.replace(/\bno deposit (?:is )?required\b/gi, ""))) {
        return { scenario: "DEPOSIT_REQUIRED", advance: false };
    }
    const zero = /Credit Check Status:\s*APPROVED.*?no pre-payment required/i.test(page) &&
        /Pre-Payment:\s*\$0\.00\b/i.test(page);
    const canAddCard = nodes(root, '.box.payinfo label.g-opt, input[type="button"], input[type="submit"], button')
        .some(element => usable(element) && /^Add a New Credit Card$/i.test(text(element) || element.value || ""));
    return { scenario: zero ? "NO_PREPAYMENT_REQUIRED" : "PAYMENT_REQUIRED", advance: zero, canAddCard };
}

function authorizationRead(root) {
    const visible = nodes(root, 'input[type="checkbox"]').filter(isVisible);
    const checkbox = only(visible);
    if (!checkbox || ![...(checkbox.labels ?? []), checkbox.parentElement]
        .some(label => /\bread\b/i.test(text(label)))) return null;
    return usable(checkbox) ? checkbox : null;
}

async function install(root, installation, { signal, choose, onProgress }) {
    const box = only(nodes(root, INSTALL).filter(isVisible));
    if (!box) throw FAILURE("CHOICE_CHANGED");
    const available = nodes(box, "label.g-opt").filter(usable);
    let method = installation.installation_type;
    const pro = only(available.filter(label => /PRO[ _-]*INSTALL/i.test(text(label))));
    let selected = method === "PRO_INSTALL" ? pro :
        only(available.filter(label => /STANDARD[ _-]*SHIPPING/i.test(text(label))));
    if (Number(/(\d+)\s+days?/i.exec(text(box))?.[1]) > 14) {
        await onProgress({ currentStep: "INSTALLATION_DATE_DELAY" });
        const choice = await choose("The simulator returned a delayed installation date", [
            { id: "CONTINUE_DELAYED_DATE", label: "Continue with the available date" },
            { id: "REJECT_DELAYED_DATE", label: "Do not continue" }
        ], signal);
        signal.throwIfAborted();
        if (choice === "REJECT_DELAYED_DATE") return { currentStep: "INSTALLATION_DATE_DECLINED", cancelled: true };
        if (choice !== "CONTINUE_DELAYED_DATE") throw FAILURE("CHOICE_CHANGED");
    }
    if (!selected) {
        const scenario = /self[- ]?install/i.test(text(box)) && !available.some(
            label => /STANDARD[ _-]*SHIPPING|PRO[ _-]*INSTALL/i.test(text(label))) ? "SELF_INSTALL_ONLY" :
            method === "STANDARD_SHIPPING" && available.some(label => /PRO[ _-]*INSTALL/i.test(text(label))) ?
                "INSTALLATION_ALTERNATIVE" : "INSTALLATION_UNAVAILABLE";
        if (scenario !== "INSTALLATION_ALTERNATIVE" || !pro) return { currentStep: scenario, checkpoint: true };
        await onProgress({ currentStep: scenario });
        const selection = await choose("Standard Shipping is unavailable", [
            { id: "CONTINUE_PRO_INSTALL", label: "Continue with Professional Installation", fields: [
                { id: "preferred_date", label: "Preferred installation date", type: "date" },
                { id: "preferred_time", label: "Preferred installation time", values: ["Morning", "Afternoon", "Evening"] }
            ] },
            { id: "REJECT_PRO_INSTALL", label: "Do not continue" }
        ], signal);
        signal.throwIfAborted();
        if (selection === "REJECT_PRO_INSTALL") return { currentStep: "INSTALLATION_ALTERNATIVE_DECLINED", cancelled: true };
        if (selection?.id !== "CONTINUE_PRO_INSTALL" || !/^\d{4}-\d{2}-\d{2}$/.test(selection.values?.preferred_date ?? "") ||
            !["Morning", "Afternoon", "Evening"].includes(selection.values?.preferred_time)) throw FAILURE("CHOICE_CHANGED");
        installation = { ...installation, preferred_date: selection.values.preferred_date,
            preferred_time: selection.values.preferred_time };
        selected = pro;
        method = "PRO_INSTALL";
    }
    if (installation.installation_disclosure_acknowledged !== true) throw FAILURE("DISCLOSURE_NOT_ACKNOWLEDGED");
    signal.throwIfAborted();
    if (checkoutRoot() !== root || !root.contains(selected)) throw FAILURE("CHOICE_CHANGED");
    const radio = only(nodes(selected, 'input[type="radio"]'));
    if (!radio || radio.matches(":disabled")) throw FAILURE("CHOICE_CHANGED");
    if (!radio.checked) selected.click();
    if (!radio.checked) throw FAILURE("SELECTION_MISMATCH");
    if (method !== "PRO_INSTALL") return { installation: { method }, verify: () => radio.checked && root.contains(radio) };
    const boxes = await waitFor(() => {
        if (checkoutRoot() !== root) throw FAILURE("CHOICE_CHANGED");
        const visible = nodes(root, 'input[type="checkbox"]').filter(isVisible);
        if (visible.length > 2) throw FAILURE("CHECKOUT_CONTROL_UNAVAILABLE");
        return visible.length === 2 && visible.every(box => usable(box) || box.checked) ? visible : null;
    }, { signal, timeout: 15000 });
    const requestedDate = installation.preferred_date;
    const requestedTime = installation.preferred_time;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate ?? "") ||
        !["Morning", "Afternoon", "Evening"].includes(requestedTime)) throw FAILURE("CHECKOUT_DATA_INVALID");
    if (!boxes[0].checked) boxes[0].click();
    if (!boxes[0].checked) throw FAILURE("SELECTION_MISMATCH");
    const date = await waitFor(() => {
        if (checkoutRoot() !== root) throw FAILURE("CHOICE_CHANGED");
        return only(controls(root, 'input[type="date"]'));
    }, { signal, timeout: 15000 });
    const EventType = root.defaultView.Event;
    date.value = requestedDate;
    date.dispatchEvent(new EventType("input", { bubbles: true }));
    date.dispatchEvent(new EventType("change", { bubbles: true }));
    if (date.value !== requestedDate || date.validity?.valid === false) throw FAILURE("CHECKOUT_FIELD_INVALID");
    const availableSlots = () => controls(root, "select").flatMap(select =>
        [...select.options].flatMap(option => {
            const match = /\b(Morning|Afternoon|Evening)\b/i.exec(text(option));
            return !option.matches(":disabled") && option.value && match ? [{
                select, option, time: ["Morning", "Afternoon", "Evening"].find(period => period.toLowerCase() === match[1].toLowerCase())
            }] : [];
        }));
    const slots = await waitFor(() => {
        const found = availableSlots();
        return found.length ? found : null;
    }, { signal, timeout: 15000 });
    let time = only(slots.filter(slot => slot.time === requestedTime));
    if (!time) {
        const offered = slots.map(({ option }, index) => ({ id: `appointment_${index}`, label: text(option) }));
        await onProgress({ currentStep: "INSTALLATION_APPOINTMENT_REQUIRED" });
        const choice = await choose("Choose an available appointment for the selected date", [
            ...offered, { id: "CANCEL_ORDER", label: "Do not continue" }
        ], signal);
        signal.throwIfAborted();
        if (choice === "CANCEL_ORDER") return { currentStep: "INSTALLATION_APPOINTMENT_DECLINED", cancelled: true };
        time = slots[offered.findIndex(item => item.id === choice)];
        if (!time) throw FAILURE("CHOICE_CHANGED");
    }
    signal.throwIfAborted();
    if (checkoutRoot() !== root || date.value !== requestedDate || !root.contains(boxes[1]) ||
        !availableSlots().some(slot => slot.option === time.option && slot.select === time.select)) throw FAILURE("CHOICE_CHANGED");
    time.select.value = time.option.value;
    time.select.dispatchEvent(new EventType("change", { bubbles: true }));
    if (time.select.value !== time.option.value) throw FAILURE("SELECTION_MISMATCH");
    if (!boxes[1].checked) boxes[1].click();
    if (!boxes[1].checked) throw FAILURE("SELECTION_MISMATCH");
    return {
        installation: { method, date: requestedDate, time: time.time },
        verify: () => root.contains(radio) && root.contains(date) && root.contains(time.select) &&
            radio.checked && date.value === requestedDate && time.select.selectedOptions[0] === time.option &&
            !time.option.matches(":disabled") && boxes.every(box => root.contains(box) && box.checked)
    };
}

export async function runPostCheckout({ stage, data, choose, advance, review, signal, onStep, onProgress,
    evidence = {}, syntheticMode = false, paymentRetried = false, secureStages = [], loadSecure, finalApproval = null }) {
    const synthetic = syntheticEnabled(syntheticMode);
    const declined = { currentStep: "SYNTHETIC_ACTION_DECLINED", cancelled: true };
    const consent = async (prompt, label) => (await choose(prompt, [
        { id: "ALLOW_SYNTHETIC_ACTION", label }, { id: "CANCEL", label: "Stop" }
    ], signal)) === "ALLOW_SYNTHETIC_ACTION";
    const stopForReview = async currentStep => {
        if (synthetic) {
            await choose(`Simulator requires review: ${currentStep.replaceAll("_", " ").toLowerCase()}.`,
                [{ id: "ACKNOWLEDGE_MANUAL_REVIEW", label: "Acknowledge and stop" }], signal);
            signal.throwIfAborted();
        }
        return { currentStep, checkpoint: true };
    };
    const nextStage = () => waitFor(postCheckoutStage, { signal, timeout: DESTINATION_TIMEOUT });
    const current = () => {
        signal.throwIfAborted();
        const root = checkoutRoot();
        if (!root) throw FAILURE("CHECKOUT_CONTROL_UNAVAILABLE");
        return root;
    };
    const click = (from, to, selector, verify = () => {}, continuation) => {
        const root = current();
        return advance(from, from, to, () => {
            if (current() !== root) throw FAILURE("CHOICE_CHANGED");
            verify(root);
            return typeof selector === "function" ? selector(root) : only(controls(root, selector));
        }, continuation);
    };
    if (stage === "ACCOUNT_HOLDER") {
        if (data.ez_enroll !== true && !synthetic) return { currentStep: "CREDIT_CHECK_REQUIRED", checkpoint: true };
        await click(stage, "QUALIFICATION_RESULT", FORWARD, () => verifyAccountHolderCheckpoint(data));
        stage = await nextStage();
    }
    while (true) {
        signal.throwIfAborted();
        onStep(stage, "REVIEW_SIMULATOR_STAGE");
        if (stage === "ORDER_TERMINAL_REVIEW") {
            return { currentStep: terminalProblem(evidence) ?? "CONFIRMATION_ID_MISSING", checkpoint: true };
        }
        if (stage === "ORDER_SUMMARY" || stage === "ORDER_CONFIRMATION") {
            if (!synthetic) throw FAILURE("DESTINATION_CHANGED");
            if (stage === "ORDER_SUMMARY") {
                const verified = () => {
                    return reconcileOrderSummary(portalDocuments().map(({ root, path }) => ({
                        path, body: root.body?.innerText ?? ""
                    })), evidence, finalApproval);
                };
                if (!verified()) return { currentStep: "ORDER_DETAILS_MISMATCH", checkpoint: true };
                await advance(stage, stage, "ORDER_CONFIRMATION", () => {
                    if (!verified()) throw FAILURE("CHOICE_CHANGED");
                    return placeOrder();
                });
            }
            const problem = terminalProblem(evidence);
            if (problem) return { currentStep: problem, checkpoint: true };
            const portalOrderId = confirmationId();
            if (!portalOrderId) return { currentStep: "CONFIRMATION_ID_MISSING", checkpoint: true };
            return { currentStep: "SIMULATED_ORDER_CONFIRMED", portalOrderId };
        }
        const root = current();
        if (stage === "CUSTOMER_NAME_MISMATCH") {
            if (data.nameCorrectionAttempts >= 3) return { currentStep: "CUSTOMER_NAME_CORRECTION_LIMIT", checkpoint: true };
            await advance(stage, stage, "NAME_CORRECTION_FORM", () => {
                return qualificationControl(current(), stage, "OK");
            });
            data = { ...data, nameCorrectionAttempts: (data.nameCorrectionAttempts ?? 0) + 1 };
            stage = "NAME_CORRECTION_FORM";
            continue;
        } else if (stage === "NAME_CORRECTION_FORM") {
            onStep("CUSTOMER_NAME_MISMATCH", "CUSTOMER_NAME_CORRECTION");
            const id = `CORRECT_LAST_NAME_${data.nameCorrectionAttempts}`;
            const choice = await choose("Provide the corrected synthetic last name", [
                { id, label: "Use corrected last name", fields: [
                    { id: "last_name", label: "Correct last name", type: "text", maxLength: 100 }
                ] },
                { id: "CANCEL_ORDER", label: "Cancel order" }
            ], signal);
            signal.throwIfAborted();
            if (choice === "CANCEL_ORDER") return { currentStep: "CUSTOMER_NAME_CORRECTION_DECLINED", cancelled: true };
            const lastName = choice?.values?.last_name?.trim();
            if (choice?.id !== id || !lastName || lastName.length > 100 || current() !== root) throw FAILURE("CHOICE_CHANGED");
            const field = only(controls(root, 'input[aria-label="Account holder last name"]'));
            if (!field) throw FAILURE("CHECKOUT_CONTROL_UNAVAILABLE");
            const { HTMLInputElement, Event: EventType } = root.defaultView;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, lastName);
            field.focus();
            field.dispatchEvent(new EventType("input", { bubbles: true }));
            field.dispatchEvent(new EventType("change", { bubbles: true }));
            field.blur();
            if (field.value.trim() !== lastName) throw FAILURE("CHECKOUT_FIELD_INVALID");
            await click("ACCOUNT_HOLDER", "QUALIFICATION_RESULT", FORWARD, liveRoot => {
                if (!liveRoot.contains(field) || field.value.trim() !== lastName) throw FAILURE("CHOICE_CHANGED");
            });
        } else if (stage === "CUSTOMER_PAST_DUE") {
            const acknowledged = await choose("The simulator reports a past-due balance; this order cannot continue", [
                { id: "ACKNOWLEDGE_PAST_DUE", label: "Acknowledge and stop" }
            ], signal);
            signal.throwIfAborted();
            if (acknowledged !== "ACKNOWLEDGE_PAST_DUE" || qualificationNotice(current())?.stage !== stage) {
                throw FAILURE("CHOICE_CHANGED");
            }
            return { currentStep: stage, checkpoint: true };
        } else if (stage === "CUSTOMER_ACCOUNT_EXISTS" || stage === "POST_CHECKOUT_EXISTING_SERVICE") {
            const account = stage === "CUSTOMER_ACCOUNT_EXISTS";
            const options = account ? [
                { id: "ADD_TO_EXISTING", label: "Add to existing", portal: "Add to existing account" },
                { id: "CANCEL_ORDER", label: "Cancel order" }
            ] : [
                { id: "TRANSFER_SERVICE", label: "Yes, transfer service" },
                { id: "NEW_SERVICE", label: "No, new service" }
            ];
            const chosen = await choose(account ? "An active account exists at this address" : "Is the customer moving?", options, signal);
            signal.throwIfAborted();
            if (account && chosen === "CANCEL_ORDER") return { currentStep: "EXISTING_ACCOUNT_DECLINED", cancelled: true };
            const option = options.find(item => item.id === chosen);
            if (!option) throw FAILURE("CHOICE_CHANGED");
            await advance(stage, stage, account ? "ACCOUNT_DECISION_RESULT" : "SERVICE_DECISION_RESULT", () => {
                return qualificationControl(current(), stage, option.portal ?? option.label);
            });
        } else if (stage === "CREDIT_CHECK_REQUIRED") {
            if (!synthetic) return { currentStep: stage, checkpoint: true };
            if (data.ez_enroll === true) throw FAILURE("CREDIT_ROUTE_MISMATCH");
            if (!secureStages.includes("credit") || !loadSecure) throw FAILURE("SECURE_INPUT_UNAVAILABLE");
            const fields = await fillSyntheticCredit(root, signal, loadSecure);
            try {
                await advance(stage, stage, "CREDIT_RESULT", () => current() === root && fields.find());
            } finally {
                fields.clear();
            }
        } else if (stage === "CREDIT_DECLINED") {
            return stopForReview(stage);
        } else if (stage === "INSTALLATION_SELECTION" || stage === "CREDIT_APPROVED") {
            if (data.ez_enroll !== true) {
                if (!synthetic) return { currentStep: "CREDIT_CHECK_REQUIRED", checkpoint: true };
                if (stage !== "CREDIT_APPROVED") throw FAILURE("CREDIT_RESULT_UNVERIFIED");
            }
            const outcome = await install(root, data.installation, { signal, choose, onProgress });
            if (!outcome.installation) return outcome;
            await review(signal);
            if (current() !== root) throw FAILURE("CHOICE_CHANGED");
            await click(stage, "INSTALLATION_RESULT", CONFIRM, () => {
                if (!outcome.verify()) throw FAILURE("CHOICE_CHANGED");
            }, { installation: outcome.installation });
            evidence.installation = outcome.installation;
        } else if (stage === "INSTALLATION_FORWARD") {
            if (!synthetic || data.ez_enroll) throw FAILURE("DESTINATION_CHANGED");
            await click(stage, "INSTALLATION_FORWARD_RESULT", paymentForward);
        } else if (stage === "PAYMENT_VALIDATION") {
            const requirement = paymentRequirement(root);
            if (!synthetic || paymentRetried || requirement.scenario !== "RETRY_THEN_CONTINUE" || !retryPayment(root)) {
                return stopForReview(requirement.scenario);
            }
            if (!await consent("The simulator reports a temporary payment failure. Retry once?", "Retry test payment")) return declined;
            paymentRetried = true;
            await click(stage, "PAYMENT_RETRY_RESULT", liveRoot =>
                paymentRequirement(liveRoot).scenario === "RETRY_THEN_CONTINUE" && retryPayment(liveRoot));
        } else if (stage === "PAYMENT_REVIEW") {
            // Do not write payment fields, acknowledge a hold or trigger payment.
            if (!paymentRequirement(root).advance) await pause(3000, signal);
            if (postCheckoutStage() === "ORDER_REVIEW") {
                stage = "ORDER_REVIEW";
                continue;
            }
            const requirement = paymentRequirement(current());
            if (!requirement.advance) {
                if (synthetic && requirement.scenario === "PAYMENT_REQUIRED") {
                    if (!secureStages.includes("payment") || !loadSecure) {
                        return { currentStep: "PAYMENT_REQUIRED", checkpoint: true };
                    }
                    if (!data.ez_enroll && data.credit_card_billing_same_as_service !== true) {
                        return { currentStep: "BILLING_ADDRESS_REVIEW", checkpoint: true };
                    }
                    const fields = await fillSyntheticPayment(current(), {
                        ez: data.ez_enroll === true, billingSame: data.credit_card_billing_same_as_service !== false,
                        signal, loadSecure
                    });
                    if (!fields) return { currentStep: "BILLING_ADDRESS_REVIEW", checkpoint: true };
                    try {
                        await advance(stage, stage, "SYNTHETIC_PAYMENT_RESULT", () => current() === root && fields.find());
                    } finally {
                        fields.clear();
                    }
                    stage = await nextStage();
                    continue;
                }
                if (requirement.canAddCard) await onProgress({ currentStep: "PAYMENT_CARD_OPTION_AVAILABLE" });
                return { currentStep: requirement.scenario, checkpoint: true };
            }
            await click(stage, "ORDER_REVIEW", liveRoot => {
                const forward = nodes(liveRoot, FORWARD).filter(isVisible).at(-1) ??
                    nodes(liveRoot, EXACT_CONTROLS).filter(control =>
                        isVisible(control) && /\bForward\b/i.test(text(control) || control.value || control.getAttribute("aria-label"))).at(-1);
                return usable(forward) ? forward : null;
            }, liveRoot => {
                if (!paymentRequirement(liveRoot).advance) throw FAILURE("CHOICE_CHANGED");
            });
        } else if (stage === "ORDER_REVIEW") {
            const snapshot = reconcileReview(root.body?.innerText ?? "", evidence);
            const issues = [...snapshot.issues];
            if (!synthetic && !issues.length && snapshot.priceVerification !== "verified") issues.push("selected plan price");
            if (issues.length) {
                const decision = await choose(`Manual review required: ${issues.join(", ")}`, [
                    { id: "REVIEW", label: "Stop for manual review" }, { id: "REJECT_ORDER", label: "Reject pricing and stop" }
                ], signal);
                signal.throwIfAborted();
                return decision === "REJECT_ORDER" ? { currentStep: "FINAL_PRICE_REJECTED", cancelled: true } :
                    { currentStep: "FINAL_RECONCILIATION_REVIEW", checkpoint: true };
            }
            const read = authorizationRead(root);
            if (!read) return { currentStep: "FINAL_AUTHORIZATION_UNAVAILABLE", checkpoint: true };
            if (synthetic) {
                const approved = reviewApproval(snapshot);
                const reviewedText = root.body?.innerText;
                const unchanged = () => current() === root && authorizationRead(root) === read &&
                    root.body?.innerText === reviewedText &&
                    reviewApproval(reconcileReview(root.body?.innerText ?? "", evidence)) === approved;
                const dollars = value => `$${(value / 100).toFixed(2)}`;
                const price = {
                    verified: "Verified against the selected plan.",
                    missing: "Earlier catalogue price could not be verified.",
                    ambiguous: "Earlier catalogue showed multiple distinct monthly prices.",
                    changed: `Changed from ${dollars(snapshot.earlierPrice)}/mo to ${dollars(snapshot.planPrice)}/mo.`
                }[snapshot.priceVerification];
                const summary = [
                    "FINAL ORDER AUTHORIZATION", `Provider: ${snapshot.provider}`,
                    `Internet Plan: ${snapshot.plan.speed} Mbps — ${dollars(snapshot.planPrice)}/mo`,
                    `Pricing Term: ${snapshot.plan.term.replace("_", " ")}`,
                    `Installation: ${snapshot.method === "STANDARDSHIPPING" ? "Standard Shipping" : "Professional Installation"}${snapshot.appointment ? " — " + snapshot.appointment : ""}`,
                    `Monthly Total: ${dollars(snapshot.recurring)}`, `One-Time Total: ${dollars(snapshot.oneTime)}`,
                    `Price verification: ${price}`,
                    "Submit Order approves the displayed terms and acknowledges the mandatory authorization disclosure."
                ].join("\n");
                // Start Automation's synthetic-mode authorization covers the
                // complete simulator workflow. Reconcile first, then record
                // the exact approval that is bound to this execution session.
                if (snapshot.priceVerification !== "verified") {
                    const decision = await choose(summary, [{ id: "FINAL_SUBMIT", label: "Submit Order" },
                        { id: "FINAL_CANCEL", label: "Cancel Order" }], signal, approved);
                    if (decision !== "FINAL_SUBMIT") return { currentStep: "FINAL_PRICE_REJECTED", cancelled: true };
                }
                if (!unchanged()) throw FAILURE("CHOICE_CHANGED");
                if (!read.checked) read.click();
                if (!read.checked) throw FAILURE("SELECTION_MISMATCH");
                finalApproval = approved;
                await click(stage, "ORDER_SUMMARY", submitOrder, () => {
                    if (!unchanged() || !read.checked) throw FAILURE("CHOICE_CHANGED");
                }, { finalApproval });
                stage = await nextStage();
                continue;
            }
            onStep("FINAL_ORDER_REVIEW", "ACKNOWLEDGE_AUTHORIZATION");
            const authorization = await choose("Acknowledge the final authorization disclosure", [
                { id: "ACKNOWLEDGE_AUTHORIZATION", label: "Acknowledge disclosure" },
                { id: "REJECT_AUTHORIZATION", label: "Reject and stop" }
            ], signal);
            signal.throwIfAborted();
            if (authorization === "REJECT_AUTHORIZATION") return { currentStep: "FINAL_AUTHORIZATION_DECLINED", cancelled: true };
            const unchanged = () => current() === root && authorizationRead(root) === read &&
                JSON.stringify(reconcileReview(root.body?.innerText ?? "", evidence)) === JSON.stringify(snapshot);
            if (authorization !== "ACKNOWLEDGE_AUTHORIZATION" || !unchanged()) throw FAILURE("CHOICE_CHANGED");
            if (!read.checked) read.click();
            if (!read.checked) throw FAILURE("SELECTION_MISMATCH");
            onStep("FINAL_ORDER_REVIEW", "FINAL_PRICE_CONFIRMATION");
            const chosen = await choose(`Final price review: recurring $${(snapshot.recurring / 100).toFixed(2)}; one-time $${(snapshot.oneTime / 100).toFixed(2)}`, [
                { id: "CONFIRM_ORDER", label: "Approve pricing and stop before submission" },
                { id: "REJECT_ORDER", label: "Reject pricing and stop" }
            ], signal);
            signal.throwIfAborted();
            if (chosen === "REJECT_ORDER") return { currentStep: "FINAL_PRICE_REJECTED", cancelled: true };
            if (chosen !== "CONFIRM_ORDER" || !read.checked || !unchanged()) throw FAILURE("CHOICE_CHANGED");
            return { currentStep: "FINAL_PRICE_APPROVED", checkpoint: true };
        } else if (stage === "QUALIFICATION_REVIEW") {
            const shown = notices(root).map(text);
            const scenario = QUALIFICATION_RULES.find(([, pattern]) => shown.some(value => pattern.test(value)))?.[0];
            return stopForReview(scenario ?? stage);
        } else {
            throw FAILURE("DESTINATION_CHANGED");
        }
        stage = await nextStage();
    }
}
