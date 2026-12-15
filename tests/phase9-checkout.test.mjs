import assert from "node:assert/strict";
import { test } from "node:test";
import { runCustomerWorkflow } from "../extension/automation/engine/runner.js";

const origin = "https://lemon-forest-0915c3c1e.6.azurestaticapps.net";

function fixture(overrides = {}) {
    let stage = "addons";
    const clicks = [];
    const grants = [];
    const controller = new AbortController();
    const element = (id, label, action = null) => ({
        textContent: label, labels: [{ textContent: label }], checked: false,
        getBoundingClientRect: () => ({ width: 5, height: 5 }),
        matches: () => false,
        click() { this.checked = true; clicks.push(id); action?.(); }
    });
    const prompt = element("holder", "Verify that you are speaking to the Account Holder");
    const yesNo = group => [element(group + ":yes", "Yes"), element(group + ":no", "No")];
    const groups = {
        video: [element("video:none", "None"), element("video:popular", "Popular TV")],
        phone: [element("phone:none", "None")],
        labels: [element("labels:no", "Customer did not request")],
        equipment: [element("equipment:own", "EQUIPMENT OWN")],
        verified: yesNo("verified"), current: yesNo("current"), ez: yesNo("ez"),
        autopay: yesNo("autopay"), mailing: yesNo("mailing"), shipping: yesNo("shipping")
    };
    const stages = {
        addons: ["video", "phone"], equipment: ["labels", "equipment"],
        holder: ["verified", "current", "ez", "autopay", "mailing", "shipping"]
    };
    const extras = !!overrides.extraDisclosure;
    const boxes = [element("read:account", "Read")];
    if (extras) boxes.push(element("read:extra", "Read"));
    const forward = element("forward", "Forward", () => {
        stage = stage === "addons" ? "equipment" : "holder";
        // Replacing the actual frame document is supported between steps.
        root = { ...root };
    });
    let root = {
        URL: origin + "/allconnect-frame/checkout",
        readyState: "complete",
        body: {},
        createTreeWalker() {
            let called = false;
            return { nextNode() {
                if (called || stage !== "holder") return null;
                called = true;
                return { textContent: prompt.textContent, parentElement: prompt };
            } };
        },
        querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
        querySelectorAll(selector) {
            const group = /name="([^"]+)"/.exec(selector)?.[1];
            if (group) return stages[stage].includes(group) ? groups[group] : [];
            if (selector.includes('value*="Forward"')) return [forward];
            if (selector === 'input[type="checkbox"]') return stage === "equipment" ? [element("read:label", "Read")] : boxes;
            return [];
        }
    };
    globalThis.location = new URL(origin + "/allconnect/");
    globalThis.getComputedStyle = () => ({ visibility: "visible" });
    globalThis.document = {
        querySelector: () => null,
        querySelectorAll: selector => selector === "iframe, frame" ?
            [{ ...element("iframe", ""), contentDocument: root }] : []
    };
    const checkout = {
        video_service: true, video_package: "POPULAR_TV", phone_service: false, now_tv: false,
        equipment_type: "LEASED_GATEWAY", broadband_label_choice: "NOT_REQUESTED",
        broadband_label_acknowledged: true, speaking_to_account_holder: false,
        existing_provider_customer: false, ez_enroll: false, autopay_paperless_discount: false,
        account_disclosure_acknowledged: true, mailing_same_as_service: true, shipping_same_as_service: true,
        ...overrides
    };
    const options = {
        data: { checkout }, signal: controller.signal, resumeStage: "CHECKOUT_ENTRY",
        onStep() {}, onProgress: async () => {}, review: async () => {},
        choose: async (_, choices) => choices[0].id,
        onTransition: async (type, destination) => grants.push([type, destination])
    };
    return { options, clicks, grants, controller };
}

test("checkout preserves Python order and stops before Account Holder Forward", async () => {
    const { options, clicks, grants } = fixture();
    assert.deepEqual(await runCustomerWorkflow(options), { currentStep: "ACCOUNT_HOLDER_VERIFIED", checkpoint: true });
    assert.deepEqual(clicks, [
        "video:popular", "phone:none", "forward", "labels:no", "read:label", "equipment:own", "forward",
        "verified:no", "current:no", "ez:no", "autopay:no", "read:account", "mailing:yes", "shipping:yes"
    ]);
    assert.deepEqual(grants, [
        ["AUTHORIZE_NAVIGATION", "CHECKOUT_EQUIPMENT"], ["CONFIRM_NAVIGATION", "CHECKOUT_EQUIPMENT"],
        ["AUTHORIZE_NAVIGATION", "ACCOUNT_HOLDER"], ["CONFIRM_NAVIGATION", "ACCOUNT_HOLDER"]
    ]);
});

test("missing broadband consent, rejected additional disclosures and Stop fail closed", async () => {
    let run = fixture({ broadband_label_acknowledged: false });
    await assert.rejects(runCustomerWorkflow(run.options), { cause: "DISCLOSURE_NOT_ACKNOWLEDGED" });
    assert.ok(!run.clicks.includes("read:label"));
    run = fixture({ extraDisclosure: true });
    run.options.choose = async (_, choices) => choices.at(-1).id;
    assert.deepEqual(await runCustomerWorkflow(run.options), { currentStep: "ADDITIONAL_DISCLOSURE_DECLINED", cancelled: true });
    assert.ok(!run.clicks.includes("read:account"));
    run = fixture();
    run.options.choose = async (_, choices) => {
        run.controller.abort();
        return choices[0].id;
    };
    await assert.rejects(runCustomerWorkflow(run.options), { name: "AbortError" });
    assert.ok(!run.clicks.includes("equipment:own"));
});
