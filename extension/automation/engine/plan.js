import { isVisible, waitFor } from "./dom.js";
import { planEvidence } from "./reconciliation.js";
import { exactControl, findAcross, OVERLAYS, portalDocuments, text, usable } from "./recommendations.js";

const DETAILS = "input.ViewDetailsBtn";
const ADD = "#addToOrderAndCheckout";
const UNAVAILABLE = /(?:selected|chosen)\s+plan.*?(?:not\s+available|unavailable|no longer available)/i;
const REPLACEMENT = /select\s+a\s+new\s+plan\s+to\s+continue/i;
const PROMOTION = /promotion|special offer/i;
const aliases = { PROVIDERVZ: ["PROVIDERVZ", "PROVIDERVZIG"] };

function overlays() {
    return portalDocuments().flatMap(({ root }) => [...root.querySelectorAll(OVERLAYS)].filter(isVisible));
}

function popup(pattern) {
    const matches = overlays().filter(element => pattern.test(text(element)));
    return matches.find(element => !matches.some(other => other !== element && element.contains(other))) ?? null;
}

function catalogue() {
    const matches = portalDocuments().map(({ root }) => ({
        root, buttons: [...root.querySelectorAll(DETAILS)].filter(usable)
    })).filter(({ buttons }) => buttons.length);
    return matches.length === 1 ? matches[0] : null;
}

export function planStage() {
    if (popup(UNAVAILABLE)) return "PLAN_UNAVAILABLE";
    if (popup(REPLACEMENT)) return "PLAN_REPLACEMENT";
    if (overlays().some(overlay => /maintenance|temporarily unavailable|session.*(?:expired|timed out)/i.test(text(overlay)))) {
        return "PORTAL_INTERRUPTION";
    }
    if (popup(PROMOTION)) return "PORTAL_PROMOTION";
    const checkout = portalDocuments().filter(({ root, path }) => path.includes("allconnect-frame") && path.includes("checkout") &&
        isVisible(root.querySelector('input[type="radio"][name="video"]')) &&
        isVisible(root.querySelector('input[type="radio"][name="phone"]')));
    if (checkout.length === 1 && !overlays().length) return "CHECKOUT_ENTRY";
    if (findAcross(ADD)) return "PLAN_DETAILS";
    if (catalogue()) return "INTERNET_CATALOGUE";
}

function readPlans(provider) {
    const current = catalogue();
    const key = provider.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const ids = aliases[key] ?? [key];
    return current?.buttons.flatMap(button => {
        if (!ids.some(id => button.id.toUpperCase().includes(id))) return [];
        const card = button.closest('dir[class*="syncbdlmain"]');
        return card && text(card) && !card.parentElement?.closest('dir[class*="syncbdlmain"]')
            ? [{ id: button.id, description: text(card), pricingText: card.innerText ?? text(card), button }] : [];
    }) ?? [];
}

export async function finishPlans({ data, provider, attempt = 0, signal, choose, review, advance, onStep, onProgress, onPlan }) {
    if (!/^Provider[a-z0-9][a-z0-9_-]*$/i.test(provider ?? "")) {
        throw new Error("Provider continuation missing.", { cause: "PROVIDERS_NOT_FOUND" });
    }
    const speed = data.internet_speed_mbps;
    const term = data.pricing_term;
    if (![300, 500, 1000, 2000].includes(speed) || !["1_YEAR", "5_YEAR"].includes(term)) {
        throw new Error("Invalid plan request.", { cause: "PLAN_REQUEST_INVALID" });
    }
    const speedPattern = speed === 1000 ? /(?:1\s*gig(?:abit)?|1000\s*(?:mbps|mb)?|gigabit\s+connection)/i :
        speed === 2000 ? /(?:2\s*gig(?:abit)?|2000\s*(?:mbps|mb)?)/i : new RegExp(`(?<!\\d)${speed}\\s*(?:mbps|mb)?`, "i");
    const termPattern = term === "1_YEAR" ? /1\s*[- ]?\s*year\s+pricing/i : /5\s*[- ]?\s*year\s+price\s+guarantee/i;
    const acknowledge = (from, destination, pattern, nextAttempt) =>
        advance("INTERNET_PLAN_SELECTION", from, destination, () => {
            const dialog = popup(pattern);
            return dialog && (exactControl(dialog, "OK") ||
                (dialog.ownerDocument && exactControl(dialog.ownerDocument, "OK")));
        }, { provider, attempt: nextAttempt });

    while (true) {
        signal.throwIfAborted();
        const stage = planStage();
        if (stage === "CHECKOUT_ENTRY") return { currentStep: stage, checkpoint: true };
        if (stage === "PORTAL_INTERRUPTION") throw new Error("Portal interruption.", { cause: "PORTAL_INTERRUPTION" });
        if (stage === "PORTAL_PROMOTION") {
            onStep("CHECKOUT_ENTRY", "DISMISS_PROMOTION");
            await advance("CHECKOUT_ENTRY", stage, "CHECKOUT_ENTRY", () => {
                const dialog = popup(PROMOTION);
                if (!dialog) return null;
                const controls = ["Close", "Dismiss", "No Thanks", "OK"]
                    .map(label => exactControl(dialog, label)).filter(Boolean);
                return controls.length === 1 ? controls[0] : null;
            }, { provider, attempt });
            continue;
        }
        if (stage === "PLAN_UNAVAILABLE") {
            await onProgress({ currentStep: "PLAN_UNAVAILABLE" });
            await acknowledge(stage, "PLAN_REPLACEMENT", UNAVAILABLE, attempt);
            continue;
        }
        if (stage === "PLAN_REPLACEMENT") {
            if (attempt >= 3) throw new Error("Replacement limit reached.", { cause: "PLAN_REPLACEMENT_LIMIT" });
            await acknowledge(stage, "INTERNET_CATALOGUE", REPLACEMENT, ++attempt);
            onPlan?.(undefined);
            continue;
        }
        if (stage === "INTERNET_CATALOGUE") {
            onStep("INTERNET_PLAN_SELECTION", "READ_CATALOGUE");
            const plans = await waitFor(() => {
                const found = readPlans(provider);
                return found.length ? found : null;
            }, { signal, timeout: 15000 });
            if (plans.some(plan => /call for pricing/i.test(plan.description))) {
                return { currentStep: "PLAN_PRICING_UNAVAILABLE", checkpoint: true };
            }
            const exact = plans.filter(plan => speedPattern.test(plan.description) && termPattern.test(plan.description));
            let picked = !attempt && exact.length === 1 ? exact[0] : null;
            if (!picked) {
                const candidates = !attempt && exact.length > 1 ? exact : plans;
                const options = candidates.map((plan, index) => ({
                    id: attempt ? `replacement_${attempt}_plan_${index}` : `plan_${index}`,
                    label: plan.description.slice(0, 220)
                }));
                if (attempt) options.push({ id: "CANCEL_ORDER", label: "Cancel order" });
                await onProgress({ currentStep: "PLAN_SELECTION_REQUIRED" });
                const choice = await choose(attempt ? "Choose a replacement plan" : "Choose an Internet plan", options, signal);
                if (attempt && choice === "CANCEL_ORDER") return { currentStep: "PLAN_REPLACEMENT_DECLINED", cancelled: true };
                picked = candidates[options.findIndex(option => option.id === choice)];
            }
            if (!picked) throw new Error("Plan choice rejected.", { cause: "CHOICE_CHANGED" });
            const evidence = planEvidence(picked.pricingText);
            await advance("INTERNET_PLAN_SELECTION", stage, "PLAN_DETAILS", () => {
                const current = readPlans(provider).filter(plan => plan.id === picked.id &&
                    plan.description === picked.description && plan.pricingText === picked.pricingText);
                if (current.length !== 1) throw new Error("Plan choice changed.", { cause: "CHOICE_CHANGED" });
                return current[0].button;
            }, { provider, attempt, plan: evidence });
            onPlan?.(evidence);
            continue;
        }
        if (stage === "PLAN_DETAILS") {
            await review(signal);
            await advance("INTERNET_PLAN_SELECTION", stage, "PLAN_RESULT", () => findAcross(ADD), { provider, attempt });
            continue;
        }
        await waitFor(planStage, { signal, timeout: 60000 });
    }
}
