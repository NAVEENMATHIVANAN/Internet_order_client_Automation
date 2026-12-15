import { waitForElement, throwIfAborted } from "./dom.js";

function dispatch(element) {
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
}

export async function fill(selector, value, options) {
    if (value == null || value === "") return;
    options?.onAction?.("WAIT_FOR_FIELD");
    const element = await waitForElement(selector, options);
    throwIfAborted(options?.signal);
    options?.onAction?.("FILL_FIELD");
    element.focus();
    element.value = String(value);
    dispatch(element);
    if (options?.blur) element.blur();
    options?.onAction?.("VERIFY_VALUE");
    if (element.value !== String(value)) throw new Error("Value verification failed.", { cause: "VALUE_MISMATCH" });
    if (options?.validate && element.validity?.valid === false) {
        throw new Error("Invalid simulator field.", { cause: "BASIC_FIELD_INVALID" });
    }
    return true;
}

export async function select(selector, value, options) {
    if (value == null || value === "") return;
    options?.onAction?.("WAIT_FOR_FIELD");
    const element = await waitForElement(selector, options);
    throwIfAborted(options?.signal);
    options?.onAction?.("FIND_OPTION");
    const normalize = text => text.toLowerCase().replace(/[^a-z0-9]/g, "");
    const requested = normalize(String(value));
    const option = [...element.options].find(item => !item.matches(":disabled") &&
        [item.value, item.textContent].some(text => normalize(text) === requested));
    if (!option && options?.skipUnavailable) return false;
    if (!option) throw new Error("Option unavailable.", { cause: "OPTION_UNAVAILABLE" });
    options?.onAction?.("SELECT_OPTION");
    element.value = option.value; dispatch(element);
    options?.onAction?.("VERIFY_SELECTION");
    if (element.value !== option.value) throw new Error("Selection verification failed.", { cause: "SELECTION_MISMATCH" });
    if (options?.validate && element.validity?.valid === false) {
        throw new Error("Invalid simulator field.", { cause: "BASIC_FIELD_INVALID" });
    }
    return true;
}
