import { findControl, isVisible, waitFor, waitForElement } from "./dom.js";

const BUTTONS = 'input[type="button"], button, [role="button"]';
const DIALOGS = 'div.ui-dialog-content, [role="dialog"]';
const MESSAGES = '[role="alert"], [role="dialog"], .ui-dialog-content, .ui-dialog, .alert, .error, .error-message, .validation-error, .field-validation-error, .toast, .notification, .message, .modal.show';
const MISMATCH = /address not matched|did you mean/i;
const TYPES = Object.freeze({
    NEW: 'input[type="radio"][value="New"]',
    TRANSFER: 'input[type="radio"][value="Transfer"]'
});
export const BASIC_FORWARD = "#basicInfoForward";

function mismatchDialog() {
    const dialogs = [...document.querySelectorAll(DIALOGS)].filter(isVisible);
    const shown = dialogs.find(dialog => MISMATCH.test(dialog.textContent) &&
        dialog.querySelector(BUTTONS));
    if (shown) return shown;
    const message = [...document.querySelectorAll(MESSAGES)].find(candidate =>
        isVisible(candidate) && MISMATCH.test(candidate.textContent));
    if (!message) return;
    const candidates = dialogs.filter(dialog => dialog.querySelector('input[type="button"]'));
    if (candidates.length === 1) return candidates[0];
    for (let root = message; root && root !== document.body; root = root.parentElement) {
        if (root.querySelector('input[type="button"]')) return root;
    }
    return message;
}

export function addressStage() {
    if (findControl(TYPES.NEW) || findControl(TYPES.TRANSFER)) return "CUSTOMER_TYPE";
    if (mismatchDialog() || [...document.querySelectorAll("p.green")].some(
        element => isVisible(element) && element.textContent.includes("Proceed to the next screen")
    )) return "ADDRESS_VALIDATION";
}

function suggestions(dialog) {
    return [...dialog.querySelectorAll(BUTTONS)].flatMap((control, index) => {
        const label = (control.getAttribute("value") || control.innerText ||
            control.getAttribute("aria-label") || "").trim();
        return isVisible(control) && !control.matches(":disabled") && label && !/^none of these$/i.test(label)
            ? [{ id: `address_${index + 1}`, label, control }] : [];
    });
}

export async function resolveAddress({ signal, onStep, decide, advance, review }) {
    const dialog = mismatchDialog();
    if (!dialog) {
        onStep("ADDRESS_VALIDATION", "WAIT_FOR_MATCH_FORWARD");
        await waitForElement("#addressFoundForward", { signal });
        await review(signal);
        await advance("ADDRESS_VALIDATION", "ADDRESS_VALIDATION", "CUSTOMER_TYPE",
            () => !mismatchDialog() && findControl("#addressFoundForward"));
        return true;
    }

    onStep("ADDRESS_SELECTION_REQUIRED", "WAIT_FOR_DECISION");
    const offered = suggestions(dialog);
    if (!offered.length) throw new Error("No address suggestions.", { cause: "ADDRESS_OPTIONS_MISSING" });
    const selected = await decide(offered.map(({ id, label }) => ({ id, label })));
    if (selected === "NONE_OF_THESE") return false;
    const choice = offered.find(({ id }) => id === selected);
    if (!choice) throw new Error("Invalid address choice.", { cause: "ADDRESS_CHOICE_CHANGED" });

    await advance("ADDRESS_VALIDATION", "ADDRESS_VALIDATION", "CUSTOMER_TYPE", () => {
        const current = mismatchDialog();
        const matches = current ? suggestions(current).filter(
            candidate => candidate.label === choice.label
        ) : [];
        if (matches.length !== 1) {
            throw new Error("Address choice no longer uniquely available.", { cause: "ADDRESS_CHOICE_CHANGED" });
        }
        return matches[0].control;
    });
    return true;
}

export async function selectCustomerType(type, { signal, onStep, review }) {
    onStep("CUSTOMER_TYPE", "SELECT_CUSTOMER_TYPE");
    if (!Object.hasOwn(TYPES, type)) throw new Error("Invalid customer type.", { cause: "CUSTOMER_TYPE_INVALID" });
    const check = async selector => {
        const element = await waitForElement(selector, { signal });
        signal.throwIfAborted();
        if (!element.checked) element.click();
        if (!element.checked) throw new Error("Selection not applied.", { cause: "SELECTION_MISMATCH" });
    };
    await check(TYPES[type]);
    if (type === "TRANSFER") {
        onStep("CUSTOMER_TYPE", "SELECT_TRANSFER_PROVIDER");
        await waitForElement("#existingProviderDiv", { signal });
        await check('#existingProvidersSpan input[type="checkbox"][name="ProviderXX"]');
        await review(signal);
    }
}
