import { pause, waitFor } from "./dom.js";
import { recommendationRoot, usable } from "./recommendations.js";

const LOGOS = "#goldTable th.tableHead img, #silverTable th.tableHead img, #bronzeTable th.tableHead img";
const name = value => /^Provider\s*([a-z0-9][a-z0-9_-]*)$/i.exec(value?.replace(/\s+/g, " ").trim() ?? "");
const key = value => value?.toUpperCase().replace(/[^A-Z0-9]/g, "");

async function logoProvider(image, signal) {
    for (const value of [image.alt, image.title, image.getAttribute("aria-label"), image.getAttribute("data-provider")]) {
        const match = name(value);
        if (match) return "Provider" + match[1];
    }
    const src = new URL(image.currentSrc || image.src, image.ownerDocument.URL);
    if (src.origin !== location.origin || !/\.svg$/i.test(src.pathname)) return null;
    const response = await fetch(src, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), redirect: "error" });
    if (!response.ok) return null;
    const svg = new DOMParser().parseFromString(await response.text(), "image/svg+xml");
    for (const node of svg.querySelectorAll("text, title, desc")) {
        const match = name(node.textContent);
        if (match) return "Provider" + match[1];
    }
    return null;
}

async function scan(root, signal) {
    const records = await Promise.all([...root.querySelectorAll(LOGOS)].filter(usable).map(async image => {
        try {
            return { provider: await logoProvider(image, signal), image };
        } catch {
            signal.throwIfAborted();
            return null;
        }
    }));
    signal.throwIfAborted();
    return records.filter(record => record?.provider);
}

async function waitForLogos(signal, requested) {
    const deadline = performance.now() + 30000;
    do {
        const remaining = Math.max(0, deadline - performance.now());
        const root = await waitFor(recommendationRoot, { signal, timeout: remaining });
        const scanSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(remaining))]);
        const records = await scan(root, scanSignal).catch(error => {
            signal.throwIfAborted();
            if (scanSignal.aborted) return [];
            throw error;
        });
        if (recommendationRoot() === root && records.some(record => !requested || key(record.provider) === key(requested))) {
            return { root, records };
        }
        await pause(100, signal);
    } while (performance.now() < deadline);
    throw new Error("Provider logos did not become available.", { cause: "PROVIDERS_NOT_FOUND" });
}

export async function selectProvider({ requested, signal, choose, advance, onStep, onProgress }) {
    onStep("PROVIDER_SELECTION", "DETECT_PROVIDER_LOGOS");
    const initial = await waitForLogos(signal);
    const offered = [...new Map(initial.records.map(({ provider }) => [key(provider), provider])).values()];
    let selected = offered.find(provider => key(provider) === key(requested));
    if (!selected) {
        const options = offered.map((label, index) => ({ id: `provider_${index}`, label }));
        await onProgress({ currentStep: "PROVIDER_SELECTION_REQUIRED" });
        const id = await choose("Choose an available Internet provider", options, signal);
        selected = options.find(option => option.id === id)?.label;
        if (!selected) throw new Error("Provider choice rejected.", { cause: "CHOICE_CHANGED" });
    }
    // Reacquire the frame and logos after the decision; never use a detached image.
    const { root, records } = await waitForLogos(signal, selected);
    const chosen = records.find(record => key(record.provider) === key(selected));
    await advance("PROVIDER_SELECTION", "RECOMMENDATIONS", "INTERNET_CATALOGUE", () => {
        if (!chosen || recommendationRoot() !== root || !root.contains(chosen.image) || !usable(chosen.image)) {
            throw new Error("Chosen provider is no longer available.", { cause: "CHOICE_CHANGED" });
        }
        return chosen.image;
    }, { provider: selected, attempt: 0 });
    return selected;
}
