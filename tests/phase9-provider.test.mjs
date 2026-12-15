import assert from "node:assert/strict";
import { test } from "node:test";
import { runCustomerWorkflow, detectStage } from "../extension/automation/engine/runner.js";
import { matchesStage } from "../extension/automation/engine/stages.js";

const origin = "https://lemon-forest-0915c3c1e.6.azurestaticapps.net";

function fixture() {
    let stage = "type", frame, clicks = [], wrongFrameReads = 0;
    const controller = new AbortController();
    globalThis.location = new URL(origin + "/allconnect/");
    globalThis.getComputedStyle = () => ({ visibility: "visible" });
    const element = (label, action = () => {}) => ({
        textContent: label, matches: () => false, getAttribute: () => null,
        getBoundingClientRect: () => ({ width: 10, height: 10 }),
        click() { this.checked = true; clicks.push(label); action(); }
    });
    const heading = element("Recommendations");
    const radio = element("New");
    const dialog = element("This customer has active ProviderXX service at another address. Is the customer moving?");
    const other = {
        readyState: "complete", URL: "https://example.invalid/allconnect/recommendations/",
        querySelector() { wrongFrameReads++; }
    };
    function providerFrame(label) {
        const root = { readyState: "complete", URL: origin + "/allconnect/recommendations/cards", contains: n => n === logo };
        const logo = Object.assign(element(label, () => { stage = "catalogue"; catalogue(); }), { alt: "ProviderXX", ownerDocument: root });
        root.querySelector = selector => selector === "#goldTable" ? heading : null;
        root.querySelectorAll = selector => selector.includes("img") ? [logo] : [];
        return root;
    }
    const forward = element("Forward", () => { stage = "existing"; });
    const newService = element("No, new service", () => { stage = "provider"; frame = providerFrame("fresh provider"); });
    dialog.closest = () => dialog;
    dialog.querySelectorAll = () => [newService];
    const add = element("Add plan to checkout", () => {
        if (clicks.filter(x => x === "Add plan to checkout").length === 1) stage = "unavailable";
        else {
            stage = "checkout";
            frame = {
                readyState: "complete", URL: origin + "/allconnect-frame/checkout",
                querySelector: selector => selector.includes('name="') ? element("checkout radio") : null,
                querySelectorAll: () => []
            };
        }
    });
    const acknowledgement = element("OK", () => {
        if (stage === "unavailable") stage = "replacement";
        else { stage = "catalogue"; catalogue(); }
    });
    function catalogue() {
        const card = element("500 Mbps 1-year pricing");
        const details = Object.assign(element("Plan details", () => { stage = "details"; }), {
            id: "ProviderXX500", closest: () => card
        });
        frame = {
            readyState: "complete", URL: origin + "/allconnect/internet/plans",
            querySelectorAll: selector => selector === "input.ViewDetailsBtn" && stage === "catalogue" ? [details] :
                selector === "#addToOrderAndCheckout" && stage === "details" ? [add] : []
        };
    }
    const popup = () => {
        const overlay = element(stage === "unavailable" ? "The selected plan is no longer available" : "Select a new plan to continue");
        overlay.querySelectorAll = () => [acknowledgement];
        return overlay;
    };
    globalThis.document = {
        body: {},
        createTreeWalker: () => {
            let first = true;
            return { nextNode() {
                if (stage !== "existing" || !first) return null;
                first = false;
                return { parentElement: dialog, textContent: dialog.textContent };
            } };
        },
        querySelector(selector) {
            if (stage === "type" && selector.includes('value="New"')) return radio;
            if (stage === "type" && selector === "#forward") return forward;
            if (stage === "provider" && selector === "#content_header span.pageTitle") return heading;
            return null;
        },
        querySelectorAll(selector) {
            if (selector === "iframe, frame") return [other, ...(frame ? [frame] : [])].map(contentDocument =>
                ({ ...element("frame"), contentDocument }));
            if (selector.includes(".notice-overlay") && ["unavailable", "replacement"].includes(stage)) return [popup()];
            return [];
        }
    };
    const grants = [];
    const choices = [];
    const options = {
        data: { customer_type: "NEW", provider: "UnavailableProvider", internet_speed_mbps: 1000, pricing_term: "1_YEAR" },
        signal: controller.signal, review: async () => {}, onStep() {}, onProgress: async () => {},
        onTransition: async (type, destination, continuation) => {
            if (type === "AUTHORIZE_NAVIGATION") grants.push([destination, continuation]);
            else assert.ok(matchesStage(detectStage(), destination));
        },
        choose: async (_, available) => {
            choices.push(available.map(({ id }) => id));
            if (available[0].id.startsWith("provider_")) frame = providerFrame("replacement provider frame");
            return available.find(({ id }) => id === "NEW_SERVICE")?.id ?? available[0].id;
        }
    };
    return { options, clicks, choices, grants, controller, wrongFrameReads: () => wrongFrameReads };
}

test("customer choice, frame replacement, provider and plan callbacks, replacement and checkout", async () => {
    const { options, choices, clicks, grants, wrongFrameReads } = fixture();
    assert.deepEqual(await runCustomerWorkflow(options), { currentStep: "CHECKOUT_ENTRY", checkpoint: true });
    assert.deepEqual(choices, [
        ["TRANSFER_SERVICE", "NEW_SERVICE"], ["provider_0"], ["plan_0"], ["replacement_1_plan_0", "CANCEL_ORDER"]
    ]);
    assert.ok(clicks.includes("replacement provider frame"));
    assert.ok(!clicks.includes("fresh provider"));
    assert.equal(clicks.filter(label => label === "Add plan to checkout").length, 2);
    assert.equal(wrongFrameReads(), 0);
    assert.deepEqual(grants.at(-1), ["PLAN_RESULT", { provider: "ProviderXX", attempt: 1 }]);
});

test("Stop during provider choice prevents the provider click", async () => {
    const { options, clicks, controller } = fixture();
    const choose = options.choose;
    options.choose = async (title, choices) => {
        if (choices[0].id.startsWith("provider_")) controller.abort();
        return choose(title, choices);
    };
    await assert.rejects(runCustomerWorkflow(options), { name: "AbortError" });
    assert.deepEqual(clicks, ["New", "Forward", "No, new service"]);
});

test("exact requests skip provider and initial plan choice; replacement can be rejected", async () => {
    const { options, choices, clicks } = fixture();
    options.data.provider = "ProviderXX";
    options.data.internet_speed_mbps = 500;
    const choose = options.choose;
    options.choose = (title, available) => available.some(option => option.id === "CANCEL_ORDER")
        ? "CANCEL_ORDER" : choose(title, available);
    assert.deepEqual(await runCustomerWorkflow(options), {
        currentStep: "PLAN_REPLACEMENT_DECLINED", cancelled: true
    });
    assert.deepEqual(choices, [["TRANSFER_SERVICE", "NEW_SERVICE"]]);
    assert.equal(clicks.filter(label => label === "Add plan to checkout").length, 1);
});
