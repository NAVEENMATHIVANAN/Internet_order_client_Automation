import { isVisible } from "./dom.js";

export const EXACT_CONTROLS = 'button, [role="button"], a[href], [role="link"], input[type="button"], input[type="submit"]';
export const OVERLAYS = '.notice-overlay, [role="dialog"], [role="alertdialog"], .ui-dialog';
const RECOMMENDATIONS_PATH = /^\/(?:allconnect|tellcom)\/recommendations(?:\/|$)/;
const EXISTING = /This customer has active ProviderXX service at another address\. Is the customer moving\?/i;
export const EXISTING_OPTIONS = [
    { id: "TRANSFER_SERVICE", label: "Yes, transfer service" },
    { id: "NEW_SERVICE", label: "No, new service" }
];

export function text(element) {
    return (element?.innerText ?? element?.textContent ?? "").replace(/\s+/g, " ").trim();
}

export function usable(element) {
    return isVisible(element) && !element.matches(":disabled") && element.getAttribute?.("aria-disabled") !== "true";
}

export function portalDocuments() {
    const roots = [{ root: document, path: globalThis.location?.pathname ?? "" }];
    const seen = new Set([document]);
    for (const { root } of roots) {
        for (const frame of root.querySelectorAll("iframe, frame")) {
            if (!isVisible(frame)) continue;
            try {
                const child = frame.contentDocument;
                if (!child || seen.has(child)) continue;
                const url = new URL(child.URL);
                // contentDocument is unavailable for inaccessible frames. An accessible
                // about:blank/srcdoc wrapper can host a nested portal document.
                if (url.origin === location.origin || (url.protocol === "about:" &&
                    child.defaultView?.origin === location.origin)) {
                    seen.add(child);
                    roots.push({ root: child, path: url.pathname });
                }
            } catch {
                // Do not inject into or cross an inaccessible frame.
            }
        }
    }
    return roots;
}

export function findAcross(selector) {
    const matches = portalDocuments().flatMap(({ root }) => [...root.querySelectorAll(selector)].filter(usable));
    return matches.length === 1 ? matches[0] : null;
}

export function exactControl(root, label) {
    const matches = [...root.querySelectorAll(EXACT_CONTROLS)].filter(node =>
        usable(node) && [node.getAttribute("value"), node.getAttribute("aria-label"), text(node)]
            .some(value => value?.trim().toLowerCase() === label.toLowerCase()));
    return matches.length === 1 ? matches[0] : null;
}

export function existingService() {
    // Python matches visible text, not a fixed popup ID.
    for (const { root } of portalDocuments()) {
        if (!root.body) continue;
        const walker = root.createTreeWalker?.(root.body, 4);
        for (let node = walker?.nextNode(); node; node = walker.nextNode()) {
            if (!/customer|ProviderXX/i.test(node.textContent) || !isVisible(node.parentElement)) continue;
            for (let container = node.parentElement; container && container !== root.body; container = container.parentElement) {
                if (EXISTING.test(text(container)) && isVisible(container)) return container;
            }
        }
    }
    return null;
}

export function mainForward() {
    const primary = document.querySelector("#forward");
    if (usable(primary)) return primary;
    const controls = [...document.querySelectorAll('input[type="button"][value*="Forward"], input[type="submit"][value*="Forward"]')]
        .filter(control => !["basicInfoForward", "addressFoundForward"].includes(control.id) && usable(control));
    return controls.length === 1 ? controls[0] : null;
}

export function recommendationRoot() {
    const matches = portalDocuments().filter(({ root, path }) =>
        RECOMMENDATIONS_PATH.test(path) && isVisible(root.querySelector("#goldTable")));
    return matches.length === 1 ? matches[0].root : null;
}
