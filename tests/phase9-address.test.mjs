import assert from "node:assert/strict";
import { test } from "node:test";
import { detectStage, reviewPause, runCustomerWorkflow } from "../extension/automation/engine/runner.js";
import { SELECTORS as S } from "../extension/automation/engine/selectors.js";

test("full runtime fills Basic Information, clicks Forward once, and handles the resulting address dialog", async t => {
    const data = {
        customer: { prefix: "Ms", first_name: "Test", middle_initial: "Q", last_name: "Customer", suffix: "Jr" },
        service_address: {
            zip_code: "12345", address_line_1: "1 Example Street", unit_type: "Apt", unit_number: "2",
            city: "Example", state: "NY", dwelling_type: "APARTMENT", ownership: "RENT",
            moving_status: true, move_in_date: "12/30/2026"
        },
        lead_id: "TEST-LEAD", customer_type: "NEW", provider: "ProviderXX", internet_speed_mbps: 300,
        pricing_term: "1_YEAR", checkout: { equipment_type: "LEASED_GATEWAY",
            installation: { installation_type: "PRO_INSTALL" } }
    };
    const values = new Map([
        [S.prefix, "Ms"], [S.firstName, "Test"], [S.middleInitial, "Q"], [S.lastName, "Customer"],
        [S.suffix, "Jr"], [S.zipPrompt, "12345"], [S.address, "1 Example Street"], [S.unitType, "Apt"],
        [S.unitNumber, "2"], [S.city, "Example"], [S.state, "New York"], [S.zip, "12345"],
        [S.dwelling, "Apartment"], [S.ownership, "Rent"], [S.leadId, "TEST-LEAD"],
        [S.moving, "Yes"], [S.moveDate, "12/30/2026"]
    ]);
    const dropdowns = new Set([S.prefix, S.suffix, S.unitType, S.state, S.dwelling, S.ownership, S.moving]);
    const validated = new Set();
    let stage = "basic", clicks = 0, enabled = false, authorized = false, confirmed = false;
    const visible = { getBoundingClientRect: () => ({ width: 10, height: 10 }) };
    const fields = new Map([...values].map(([selector, expected]) => {
        const events = [];
        const validate = control => {
            assert.equal(control.value, expected);
            assert.deepEqual(events.splice(0), ["input", "change"]);
            validated.add(selector);
        };
        return [selector, {
            ...visible, value: "", validity: { valid: true },
            options: [{ value: expected, textContent: expected, matches: () => false }],
            matches: () => selector === S.address && !validated.has(S.zipPrompt),
            focus() {},
            blur() { validate(this); },
            dispatchEvent(event) {
                assert.equal(event.bubbles, true);
                events.push(event.type);
                if (dropdowns.has(selector) && event.type === "change") validate(this);
            }
        }];
    }));
    const forward = {
        ...visible, getAttribute: () => null, matches: () => !enabled || validated.size !== fields.size,
        click() {
            assert.equal(authorized, true);
            assert.equal(this.matches(), false);
            clicks++;
            stage = "address";
        }
    };
    const suggestion = { ...visible, matches: () => false, getAttribute: key => key === "value" ? "1 Example Street" : null };
    const dialog = {
        ...visible, textContent: "Address not matched. Did you mean",
        querySelector: () => suggestion, querySelectorAll: () => [suggestion]
    };
    globalThis.getComputedStyle = () => ({ visibility: "visible" });
    globalThis.document = {
        querySelector: selector => stage === "basic"
            ? (selector === "#basicInfoForward" ? forward : fields.get(selector)) : null,
        querySelectorAll: selector => stage === "address" && selector.includes("ui-dialog-content") ? [dialog] : []
    };
    const steps = [];
    const options = {
        data, signal: new AbortController().signal,
        onStep() {},
        async onProgress({ currentStep }) { steps.push(currentStep); },
        async onTransition(type, destination) {
            assert.equal(destination, "ADDRESS_VALIDATION");
            if (type === "AUTHORIZE_NAVIGATION") {
                assert.equal(detectStage(), "BASIC_INFORMATION");
                assert.equal(clicks, 0);
                authorized = true;
            } else {
                assert.equal(type, "CONFIRM_NAVIGATION");
                assert.equal(detectStage(), "ADDRESS_VALIDATION");
                confirmed = true;
            }
        },
        async review(signal) {
            assert.equal(forward.matches(), true);
            t.mock.timers.enable({ apis: ["setTimeout"] });
            try {
                const pause = reviewPause(signal);
                t.mock.timers.tick(12000);
                await pause;
            } finally {
                t.mock.timers.reset();
            }
            setTimeout(() => { enabled = true; }, 1);
        },
        async decide(choices) {
            assert.equal(confirmed, true);
            assert.deepEqual(choices, [{ id: "address_1", label: "1 Example Street" }]);
            return "NONE_OF_THESE";
        }
    };
    await assert.rejects(runCustomerWorkflow({ ...options, data: { ...data, customer_type: undefined } }),
        { cause: "CUSTOMER_TYPE_INVALID" });
    assert.equal(validated.size, 0);
    assert.deepEqual(await runCustomerWorkflow(options), { currentStep: "ADDRESS_SELECTION_DECLINED", cancelled: true });
    assert.equal(clicks, 1);
    assert.deepEqual(steps.slice(-7), [
        "BASIC_INFORMATION_VERIFIED", "WAITING_FOR_BASIC_FORWARD", "BASIC_FORWARD_READY",
        "NAVIGATION_AUTHORIZED", "BASIC_FORWARD_CLICKED", "ADDRESS_VALIDATION_DETECTED", "ADDRESS_SELECTION_REQUIRED"
    ]);
});

test("address decisions, transfer, rejection, stale choice and cancellation", async () => {
    let stage, buttons, clicks;
    function control(label, action) {
        return {
            textContent: label, checked: false,
            getAttribute: key => key === "value" ? label : null,
            matches: () => false,
            getBoundingClientRect: () => ({ width: 10, height: 10 }),
            click() { this.checked = true; clicks.push(label); action?.(); }
        };
    }
    const suggestion = label => control(label, () => { stage = "type"; });
    const forward = control("Forward", () => { stage = "type"; });
    const radio = control("Transfer");
    const provider = control("ProviderXX");
    const matched = control("Proceed to the next screen");
    const dialog = {
        ...control("Address not matched. Did you mean"),
        querySelector: () => buttons[0],
        querySelectorAll: () => buttons
    };
    globalThis.getComputedStyle = () => ({ visibility: "visible" });
    globalThis.document = {
        querySelectorAll(selector) {
            if (selector === "p.green") return stage === "matched" ? [matched] : [];
            if (selector.includes("ui-dialog-content")) return stage === "mismatch" ? [dialog] : [];
            return [];
        },
        querySelector(selector) {
            if (stage === "matched" && selector === "#addressFoundForward") return forward;
            if (stage !== "type") return null;
            if (selector.includes('value="Transfer"')) return radio;
            if (selector === "#existingProviderDiv") return radio;
            if (selector.includes('name="ProviderXX"')) return provider;
            return null;
        }
    };

    function fixture(initial, decide) {
        stage = initial;
        buttons = [suggestion("1 Example Street"), suggestion("2 Example Street"), suggestion("None of these")];
        radio.checked = false;
        provider.checked = false;
        clicks = [];
        const controller = new AbortController();
        const transitions = [];
        const result = runCustomerWorkflow({
            data: { customer_type: "TRANSFER" }, signal: controller.signal,
            resumeStage: "ADDRESS_VALIDATION", decide, review: async () => {},
            onStep() {}, onProgress: async () => {},
            onTransition: async (type, destination) => transitions.push([type, destination])
        });
        return { result, transitions, controller };
    }

    const matchedRun = fixture("matched", () => assert.fail("Unexpected choice"));
    assert.equal((await matchedRun.result).currentStep, "CUSTOMER_TYPE_VERIFIED");
    assert.deepEqual(clicks, ["Forward", "Transfer", "ProviderXX"]);
    assert.deepEqual(matchedRun.transitions, [
        ["AUTHORIZE_NAVIGATION", "CUSTOMER_TYPE"], ["CONFIRM_NAVIGATION", "CUSTOMER_TYPE"]
    ]);

    const selected = fixture("mismatch", async options => {
        assert.deepEqual(options.map(option => option.id), ["address_1", "address_2"]);
        assert.deepEqual(clicks, []);
        return "address_2";
    });
    assert.equal((await selected.result).checkpoint, true);
    assert.deepEqual(clicks, ["2 Example Street", "Transfer", "ProviderXX"]);
    assert.equal((await fixture("mismatch", async () => "NONE_OF_THESE").result).cancelled, true);
    assert.deepEqual(clicks, []);

    await assert.rejects(fixture("mismatch", async () => {
        buttons.push(suggestion("1 Example Street"));
        return "address_1";
    }).result, { cause: "ADDRESS_CHOICE_CHANGED" });
    assert.deepEqual(clicks, []);

    const aborted = fixture("mismatch", async () => {
        aborted.controller.abort();
        return "address_1";
    });
    await assert.rejects(aborted.result, { name: "AbortError" });
    assert.deepEqual(clicks, []);
});
