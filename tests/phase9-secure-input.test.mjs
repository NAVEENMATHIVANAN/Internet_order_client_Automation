import assert from "node:assert/strict";
import { test } from "node:test";
import { answerOperatorDecision, getOperatorDecision, handleNavigationHandshake, requestOperatorDecision,
    requestSimulatorInput, startExecution, stopExecution } from "../extension/automation/lifecycle.js";
import { createSecureInputVault, SECURE_INPUT_TTL, validateSecureInput } from "../extension/automation/secure-input.js";

const blob = "A".repeat(344);
const credit = { encrypted_identity: { encrypted_ssn: blob, encrypted_dob: blob } };
const payment = { encrypted_payment: Object.fromEntries(
    ["card_type", "card_number", "cardholder_name", "expiry_month", "expiry_year"].map(key => ["encrypted_" + key, blob])
), encrypted_cvv: blob };

test("preflight lists missing fields, rejects cross-order input, and expires unredeemed inputs", t => {
    const checkout = { ez_enroll: true, installation: {} };
    assert.throws(() => validateSecureInput({ order_id: "FIXTURE" }, "FIXTURE", checkout),
        /encrypted_payment\.encrypted_card_type.*encrypted_payment\.encrypted_expiry_year.*encrypted_cvv/);
    assert.throws(() => validateSecureInput({ order_id: "OTHER", ...payment }, "FIXTURE", checkout), /different order/);
    assert.throws(() => validateSecureInput({ order_id: "FIXTURE", ...credit, ...payment }, "FIXTURE", checkout), /does not accept/);
    const envelopes = validateSecureInput({ order_id: "FIXTURE", ...credit }, "FIXTURE", { ...checkout, ez_enroll: false });
    const now = Date.now.bind(Date);
    const vault = createSecureInputVault(envelopes, "test-token");
    t.mock.method(Date, "now", () => now() + SECURE_INPUT_TTL);
    assert.equal(vault.take("credit"), null);
    assert.equal(vault.signal.aborted, true);
    assert.deepEqual(envelopes, {});
});

test("actual worker admits only bound stage requests and discards secrets on Stop", async () => {
    const url = "https://lemon-forest-0915c3c1e.6.azurestaticapps.net/allconnect/";
    const documentId = crypto.randomUUID();
    let session = { status: "READY", sessionId: "session", orderId: "FIXTURE", tabId: 1, documentId };
    let running = false, stage = "BASIC_INFORMATION", checkout = { ez_enroll: false, installation: {} };
    const startMessages = [], redemptions = [];
    let onFetch;
    globalThis.chrome = {
        storage: { session: {
            get: async key => ({ [key]: session }),
            set: async entries => { session = Object.values(entries)[0]; }
        } },
        tabs: {
            get: async () => ({ url, status: "complete" }),
            async sendMessage(_, message) {
                if (message.type === "START_EXECUTION") {
                    startMessages.push(message);
                    running = true;
                    return { success: true, sessionId: session.sessionId };
                }
                if (message.type === "STOP_EXECUTION") {
                    running = false;
                    return { success: true };
                }
                return { success: true, portal: "TELLCOM", executionMode: "CLIENT_SIDE", engineVersion: "0.6.0",
                    protocolVersion: 3, documentId, url, ready: true, running, stage };
            }
        }
    };
    globalThis.fetch = async (endpoint, request) => {
        if (!endpoint.includes("/simulator-input/")) {
            return { ok: true, json: async () => ({
                order_id: "FIXTURE", execution_mode: "CLIENT_SIDE", ready_for_automation: true, checkout
            }) };
        }
        assert.equal(request.headers.Authorization, "Bearer test-token");
        assert.equal(request.cache, "no-store");
        const purpose = endpoint.split("/").at(-1);
        assert.deepEqual(JSON.parse(request.body), { synthetic_authorized: true, ...(purpose === "credit" ? credit : payment) });
        redemptions.push(purpose);
        if (onFetch) {
            await new Promise((_, reject) => {
                request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
                onFetch(request.signal);
            });
        }
        return { ok: true, json: async () => ({ test: true }) };
    };
    const sender = { tab: { id: 1 }, frameId: 0, documentId: "chrome-document", url };
    const request = purpose => ({ sessionId: session.sessionId, documentId, purpose });
    const start = secure => startExecution(session.sessionId, "test-token", true, secure);
    assert.match((await start({ order_id: "FIXTURE" })).message, /encrypted_identity\.encrypted_ssn.*encrypted_dob/);
    assert.deepEqual(startMessages, []);
    try {
        assert.equal((await start({ order_id: "FIXTURE", ...credit, ...payment })).success, true);
        assert.deepEqual(startMessages[0].data.secureStages, ["credit", "payment"]);
        assert.doesNotMatch(JSON.stringify(startMessages), /encrypted_ssn|encrypted_cvv|test-token/);
        assert.equal((await requestSimulatorInput(request("credit"), sender)).success, false);
        stage = "CREDIT_CHECK_REQUIRED";
        assert.equal((await requestSimulatorInput(request("credit"), { ...sender, frameId: 1 })).success, false);
        assert.equal((await requestSimulatorInput(request("credit"), sender)).success, true);
        assert.equal((await requestSimulatorInput(request("credit"), sender)).success, false);
        assert.equal((await stopExecution(session.sessionId)).success, true);
        stage = "PAYMENT_REVIEW";
        assert.equal((await requestSimulatorInput(request("payment"), sender)).success, false);
        assert.deepEqual(redemptions, ["credit"]);
        assert.doesNotMatch(JSON.stringify(session), /encrypted_ssn|encrypted_cvv|test-token/);

        session = { ...session, status: "READY" };
        checkout = { ...checkout, ez_enroll: true };
        assert.equal((await start({ order_id: "FIXTURE", ...payment })).success, true);
        assert.equal((await requestSimulatorInput(request("payment"), sender)).success, true);
        assert.deepEqual(redemptions, ["credit", "payment"]);
        assert.equal((await stopExecution(session.sessionId)).success, true);

        session = { ...session, status: "READY" };
        assert.equal((await start({ order_id: "FIXTURE", ...payment })).success, true);
        const inFlight = new Promise(resolve => { onFetch = resolve; });
        const pending = requestSimulatorInput(request("payment"), sender);
        const signal = await inFlight;
        assert.equal((await stopExecution(session.sessionId)).success, true);
        assert.equal(signal.aborted, true);
        assert.equal((await pending).success, false);
    } finally {
        if (session.status === "RUNNING") await stopExecution(session.sessionId);
    }
});

test("worker decisions survive repeated popup reads; Stop and duplicate Submit fail closed", async () => {
    const url = "https://lemon-forest-0915c3c1e.6.azurestaticapps.net/allconnect/";
    const documentId = crypto.randomUUID();
    const sessionKey = "client_automation_session";
    const storage = {
        [sessionKey]: { status: "READY", sessionId: "session", orderId: "FIXTURE", tabId: 1, documentId }
    };
    let running = false, stage = "ORDER_REVIEW";
    globalThis.chrome = {
        storage: { session: { get: async key => ({ [key]: storage[key] }),
            set: async values => Object.assign(storage, values) } },
        tabs: {
            get: async () => ({ url, status: "complete" }),
            async sendMessage(_, message) {
                if (message.type === "START_EXECUTION" || message.type === "STOP_EXECUTION") {
                    running = message.type === "START_EXECUTION";
                    return { success: true, sessionId: message.sessionId };
                }
                return { success: true, portal: "TELLCOM", executionMode: "CLIENT_SIDE", engineVersion: "0.6.0",
                    protocolVersion: 3, documentId, url, ready: true, running, stage };
            }
        }
    };
    globalThis.fetch = async () => ({ ok: true, json: async () => ({
        order_id: "FIXTURE", execution_mode: "CLIENT_SIDE", ready_for_automation: true,
        checkout: { ez_enroll: true, installation: {} }
    }) });
    const sender = { tab: { id: 1 }, frameId: 0, documentId: "chrome-document", url };
    const binding = { sessionId: "session", documentId };
    const ask = { ...binding, title: "Choose an offered option", options: [
        { id: "SELECT", label: "Select", fields: [{ id: "time", label: "Time", values: ["Morning"] }] },
        { id: "STOP", label: "Stop" }
    ] };
    const start = () => startExecution("session", "test-token", true, { order_id: "FIXTURE", ...payment });
    assert.equal((await start()).success, true);
    try {
        assert.equal((await requestOperatorDecision(ask, { ...sender, frameId: 1 })).success, false);
        const pending = requestOperatorDecision(ask, { ...sender, url: url + "previous-stage" });
        const decision = await getOperatorDecision();
        assert.deepEqual(await getOperatorDecision(), decision);
        const answer = { sessionId: "session", decisionId: decision.id, optionId: "SELECT", values: { time: "Afternoon" } };
        assert.equal(await answerOperatorDecision(answer), false);
        answer.values.time = "Morning";
        stage = "ORDER_SUMMARY";
        assert.equal(await answerOperatorDecision(answer), false);
        stage = "ORDER_REVIEW";
        assert.equal(await answerOperatorDecision(answer), true);
        assert.equal(await answerOperatorDecision(answer), false);
        assert.deepEqual(await pending, { success: true, choice: { id: "SELECT", values: { time: "Morning" } } });
        assert.equal(await getOperatorDecision(), null);

        const cancelled = requestOperatorDecision(ask, sender);
        assert.ok(await getOperatorDecision());
        assert.equal((await stopExecution("session")).success, true);
        assert.deepEqual(await cancelled, { success: false });

        const submit = { ...binding, type: "AUTHORIZE_NAVIGATION", destination: "ORDER_SUMMARY" };
        storage[sessionKey].status = "READY";
        assert.equal((await start()).success, true);
        assert.equal(await handleNavigationHandshake(submit, sender), false);
        const snapshot = JSON.stringify({ issues: [], recurring: 5000, oneTime: 0 });
        const approval = requestOperatorDecision({ ...binding, title: "Final approval", finalApproval: snapshot,
            options: [{ id: "FINAL_SUBMIT", label: "Submit Order" }] }, sender);
        const finalDecision = await getOperatorDecision();
        assert.equal(await answerOperatorDecision({ sessionId: "session", decisionId: finalDecision.id, optionId: "FINAL_SUBMIT" }), true);
        await approval;
        submit.continuation = { finalApproval: snapshot.replace("5000", "6000") };
        assert.equal(await handleNavigationHandshake(submit, sender), false);
        submit.continuation = { finalApproval: snapshot };
        assert.equal(await handleNavigationHandshake(submit, sender), true);
        assert.equal((await stopExecution("session")).success, true);
        storage[sessionKey].status = "READY";
        assert.equal((await start()).success, true);
        assert.equal(await handleNavigationHandshake(submit, sender), false);
    } finally {
        if (storage[sessionKey].status === "RUNNING") await stopExecution("session");
    }
});
