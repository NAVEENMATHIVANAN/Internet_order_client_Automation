import assert from "node:assert/strict";
import { test } from "node:test";
import { paymentRequirement, postCheckoutStage, runPostCheckout } from "../extension/automation/engine/post-checkout.js";
import { placeOrder } from "../extension/automation/engine/synthetic.js";
import { planEvidence, reconcileReview } from "../extension/automation/engine/reconciliation.js";

const origin = "https://lemon-forest-0915c3c1e.6.azurestaticapps.net";
function fixture(initial, pro = false) {
    let stage = initial;
    const clicks = [];
    const visible = () => ({ width: 10, height: 10 });
    const control = (label, action) => ({
        innerText: label, getBoundingClientRect: visible, matches: () => false,
        click() { clicks.push(label); action?.(); }
    });
    const radio = { checked: false, matches: () => false };
    const method = { ...control(pro ? "PRO INSTALL" : "STANDARD SHIPPING", () => { radio.checked = true; }), querySelectorAll: () => [radio] };
    const box = { ...control("Installation"), querySelectorAll: () => [method] };
    const confirm = control("Confirm Installation >", () => { stage = "PAYMENT_REVIEW"; });
    const submit = control("Submit Order", () => assert.fail("Must not submit"));
    const heading = control("ORDER REVIEW");
    const read = { ...control("Read authorization"), labels: [{ innerText: "Read" }], checked: false,
        click() { this.checked = true; clicks.push("Read authorization"); } };
    const checks = [1, 2].map(id => ({
        ...control(`Read ${id}`), checked: false, click() { this.checked = true; clicks.push(`Read ${id}`); }
    }));
    const date = { ...control("Date"), value: "", dispatchEvent() {} };
    const afternoon = { ...control("Afternoon (12–4)"), value: "pm" };
    const evening = { ...control("Evening (4–8)"), value: "late" };
    const time = { ...control("Time"), value: "", options: [afternoon, evening], dispatchEvent() {},
        get selectedOptions() { return this.options.filter(option => option.value === this.value); } };
    class Input {
        get value() { return this.storedValue; }
        set value(value) { this.storedValue = value; }
    }
    const lastName = Object.assign(new Input(), control("Last name"), { storedValue: "Old",
        focus() {}, blur() {}, dispatchEvent() {} });
    const forward = control("Forward", () => { stage = "PAYMENT_REVIEW"; });
    const popupText = {
        CUSTOMER_NAME_MISMATCH: "The name entered doesn’t match our records for this customer.",
        CUSTOMER_ACCOUNT_EXISTS: "An active ProviderXX account already exists at this address.",
        CUSTOMER_PAST_DUE: "This customer has a past-due balance of $245.67 with ProviderXX.",
        POST_CHECKOUT_EXISTING_SERVICE: "This customer has active ProviderXX service at another address. Is the customer moving?"
    };
    const popup = () => ({
        ...control(popupText[stage]),
        querySelectorAll: () => {
            const label = {
                CUSTOMER_NAME_MISMATCH: "OK", CUSTOMER_ACCOUNT_EXISTS: "Add to existing account",
                CUSTOMER_PAST_DUE: "OK", POST_CHECKOUT_EXISTING_SERVICE: "Yes, transfer service"
            }[stage];
            return [{ ...control(label, () => {
                stage = stage === "CUSTOMER_NAME_MISMATCH" ? "ACCOUNT_HOLDER" : "PAYMENT_REVIEW";
            }), getAttribute: () => null }];
        }
    });
    const root = {
        URL: origin + "/allconnect-frame/checkout", readyState: "complete",
        body: { innerText: [
            "Provider: ProviderXX", "Internet Plan: 500 Mbps 1-year pricing", "Internet Plan Price: $59.99",
            "Installation Method: Standard Shipping", "Recurring Total: $59.99", "One-Time Total: $99.00",
            "Recurring Charge 1: $59.99", "One-Time Charge 1: $99.00"
        ].join("\n") },
        contains: el => [method, radio, date, time, lastName, ...checks].includes(el),
        defaultView: { Event, HTMLInputElement: Input },
        createTreeWalker() {
            let visited = false;
            return { nextNode() {
                if (visited || stage !== "ORDER_REVIEW") return null;
                visited = true;
                return { textContent: "ORDER REVIEW", parentElement: heading };
            } };
        },
        querySelectorAll(selector) {
            if (selector.includes(".notice-overlay") && popupText[stage]) return [popup()];
            if (stage === "ACCOUNT_HOLDER") {
                if (selector.includes("Account holder last name")) return [lastName];
                if (selector.includes("Forward")) return [forward];
            }
            if (stage === "INSTALLATION_SELECTION") {
                if (selector === "div.box.itype") return [box];
                if (selector.includes("Confirm Installation")) return [confirm];
                if (pro && selector === 'input[type="checkbox"]') return checks;
                if (pro && selector === 'input[type="date"]') return [date];
                if (pro && selector === "select") return [time];
            }
            if (stage === "PAYMENT_REVIEW" && selector === ".box.payinfo") return [heading];
            if (stage === "ORDER_REVIEW" && selector === 'input[type="checkbox"]') return [read];
            if (selector.includes("Submit Order")) return [submit];
            return [];
        }
    };
    globalThis.document = {
        querySelectorAll: selector => selector === "iframe, frame" ?
            [{ getBoundingClientRect: visible, contentDocument: root }] : []
    };
    globalThis.getComputedStyle = () => ({ visibility: "visible" });
    globalThis.location = new URL(origin + "/allconnect/");
    const options = {
        stage: initial, data: { ez_enroll: true, installation: {
            installation_type: "STANDARD_SHIPPING", installation_disclosure_acknowledged: true
        } }, signal: new AbortController().signal, review: async () => {}, onStep() {}, onProgress: async () => {},
        evidence: { provider: "ProviderXX", selectedProvider: "ProviderXX", speed: 500, term: "1_YEAR",
            plan: planEvidence("500 Mbps 1-year pricing $59.99/mo"), installation: { method: "STANDARD_SHIPPING" } },
        choose: async (_, choices) => choices[0].id,
        advance: async (_, from, destination, find) => {
            assert.equal(postCheckoutStage(), from);
            find().click();
            assert.equal(destination, "INSTALLATION_RESULT");
        }
    };
    return { options, clicks, root, date, time, lastName };
}

test("installation proceeds to a read-only payment boundary", async () => {
    const { options, clicks, root } = fixture("INSTALLATION_SELECTION");
    assert.deepEqual(await runPostCheckout(options), { currentStep: "PAYMENT_REQUIRED", checkpoint: true });
    assert.deepEqual(clicks, ["STANDARD SHIPPING", "Confirm Installation >"]);
    root.body.innerText = "Credit Check Status: APPROVED — no pre-payment required";
    assert.equal(paymentRequirement(root).advance, false);
    root.body.innerText += "\nPre-Payment: $0.00";
    assert.equal(paymentRequirement(root).advance, true);
});

test("pro install offers actual available windows when the requested window is absent", async () => {
    const { options, clicks, date, time } = fixture("INSTALLATION_SELECTION", true);
    Object.assign(options.data.installation, { installation_type: "PRO_INSTALL",
        preferred_date: "2030-05-02", preferred_time: "Morning" });
    options.choose = async (_, choices) => {
        assert.deepEqual(choices.map(option => option.id), ["appointment_0", "appointment_1", "CANCEL_ORDER"]);
        return "appointment_1";
    };
    assert.deepEqual(await runPostCheckout(options), { currentStep: "PAYMENT_REQUIRED", checkpoint: true });
    assert.equal(date.value, "2030-05-02");
    assert.equal(time.value, "late");
    assert.deepEqual(clicks, ["PRO INSTALL", "Read 1", "Read 2", "Confirm Installation >"]);
    assert.deepEqual(options.evidence.installation, { method: "PRO_INSTALL", date: "2030-05-02", time: "Evening" });
});

test("final approval and rejection do not submit", async () => {
    const { options, clicks } = fixture("ORDER_REVIEW");
    assert.deepEqual(await runPostCheckout(options), { currentStep: "FINAL_PRICE_APPROVED", checkpoint: true });
    options.choose = async (_, choices) => choices.find(option => option.id === "REJECT_ORDER")?.id ?? choices[0].id;
    assert.deepEqual(await runPostCheckout(options), { currentStep: "FINAL_PRICE_REJECTED", cancelled: true });
    assert.deepEqual(clicks, ["Read authorization"]);
});

test("missing or discrepant reconciliation never approves or acknowledges", async () => {
    const { options, clicks, root } = fixture("ORDER_REVIEW");
    assert.deepEqual(reconcileReview(root.body.innerText, options.evidence).issues, []);
    assert.equal(planEvidence("500 Mbps 1-year pricing $59.99").monthly, null);
    root.body.innerText = root.body.innerText.replace("Recurring Total: $59.99", "Recurring Total: $60.00");
    options.evidence.installation = undefined;
    const review = reconcileReview(root.body.innerText, options.evidence);
    assert.deepEqual(review.issues, ["installation method", "recurring total"]);
    assert.deepEqual(await runPostCheckout(options), { currentStep: "FINAL_RECONCILIATION_REVIEW", checkpoint: true });
    assert.deepEqual(clicks, []);
});

test("authorization rejection never checks Read or submits", async () => {
    const { options, clicks } = fixture("ORDER_REVIEW");
    options.choose = async () => "REJECT_AUTHORIZATION";
    assert.deepEqual(await runPostCheckout(options), { currentStep: "FINAL_AUTHORIZATION_DECLINED", cancelled: true });
    assert.deepEqual(clicks, []);
});

for (const [stage, expectedClick] of [
    ["CUSTOMER_ACCOUNT_EXISTS", "Add to existing account"],
    ["POST_CHECKOUT_EXISTING_SERVICE", "Yes, transfer service"],
    ["CUSTOMER_PAST_DUE", null],
    ["CUSTOMER_NAME_MISMATCH", "OK"]
]) {
    test(`qualification fixture: ${stage}`, async () => {
        const { options, clicks, lastName } = fixture(stage);
        options.advance = async (_, from, destination, find) => {
            if (from !== "ACCOUNT_HOLDER") assert.equal(postCheckoutStage(), from);
            find().click();
            if (destination === "NAME_CORRECTION_FORM") assert.equal(postCheckoutStage(), undefined);
        };
        const choose = options.choose;
        options.choose = async (title, choices) => choices[0].id === "CORRECT_LAST_NAME_1" ?
            { id: choices[0].id, values: { last_name: "Synthetic" } } : choose(title, choices);
        assert.deepEqual(await runPostCheckout(options), {
            currentStep: expectedClick ? "PAYMENT_REQUIRED" : "CUSTOMER_PAST_DUE", checkpoint: true
        });
        assert.deepEqual(clicks, stage === "CUSTOMER_NAME_MISMATCH" ? ["OK", "Forward"] :
            expectedClick ? [expectedClick] : []);
        if (stage === "CUSTOMER_NAME_MISMATCH") assert.equal(lastName.value, "Synthetic");
    });
}

test("mock-only confirmation requires acknowledgement and an ID in one response", async () => {
    function extractMockConfirmation(responses) {
        for (const response of responses) {
            if (!/thank\s+you|close\s+call|order\s+(?:successfully\s+)?placed|order\s+confirmation/i.test(response)) continue;
            const match = /\b(?:order|confirmation)\s+(?:id|number)\s*(?:is\s*)?[:#]?\s*([A-Z0-9][A-Z0-9-]{5,})\b/i.exec(response);
            if (match) return match[1];
        }
        return null;
    }
    const submit = async () => ["Order successfully placed. Confirmation ID: SIM-12345"];
    assert.equal(extractMockConfirmation(await submit()), "SIM-12345");
    assert.equal(extractMockConfirmation(["Thank you", "Order ID: SIM-12345"]), null);
});

test("Place Order is found in the actual accessible Order Summary frame", () => {
    const place = { id: "placeOrder", value: "Place Order", matches: () => false,
        getBoundingClientRect: () => ({ width: 10, height: 10 }),
        getAttribute: () => null };
    const summary = { URL: origin + "/allconnect/order-summary/", defaultView: { origin },
        querySelectorAll: selector => selector.includes("placeOrder") ? [place] : [] };
    const frame = { contentDocument: summary, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
    globalThis.document = { querySelectorAll: selector => selector === "iframe, frame" ? [frame] : [] };
    globalThis.location = new URL(origin + "/allconnect/order-summary/");
    globalThis.getComputedStyle = () => ({ visibility: "visible" });
    assert.equal(placeOrder(), place);
});
