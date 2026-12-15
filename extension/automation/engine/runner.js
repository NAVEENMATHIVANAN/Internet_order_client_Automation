import { fillCustomerInformation, validateCustomerInformation } from "./customer.js";
import { findControl, isVisible, pause, waitFor } from "./dom.js";
import { SELECTORS as S } from "./selectors.js";
import { addressStage, BASIC_FORWARD, resolveAddress, selectCustomerType } from "./address.js";
import { chooseAddress, chooseOption } from "./decision.js";
import { exactControl, existingService, EXISTING_OPTIONS, mainForward, recommendationRoot, usable } from "./recommendations.js";
import { selectProvider } from "./provider.js";
import { finishPlans, planStage } from "./plan.js";
import { DESTINATION_TIMEOUT, destinationTimeout, matchesStage } from "./stages.js";
import { checkoutStage, runCheckout, verifyAccountHolderCheckpoint } from "./checkout.js";
import { postCheckoutStage, runPostCheckout } from "./post-checkout.js";

const STAGES = { BASIC_INFORMATION: S.firstName, GREETINGS: S.greetingsForward, IDLE: S.startSession };
export const ENGINE_VERSION = "0.6.0";

function basicForwardControl() {
    const control = findControl(BASIC_FORWARD);
    return control?.getAttribute("aria-disabled") === "true" ? null : control;
}

export function detectStage() {
    const plan = planStage();
    if (plan === "PORTAL_INTERRUPTION") return plan;
    const checkout = postCheckoutStage() ?? checkoutStage();
    if (checkout) return checkout;
    if (existingService()) return "CUSTOMER_EXISTING_SERVICE";
    return plan ?? (recommendationRoot() ? "RECOMMENDATIONS" : undefined) ??
        addressStage() ?? (isVisible(document.querySelector(S.firstName)) ? "BASIC_INFORMATION" : undefined) ??
        ["GREETINGS", "IDLE"].find(stage => findControl(STAGES[stage]));
}

export function reviewPause(signal) {
    return pause(10000 + Math.floor(Math.random() * 3) * 1000, signal);
}

export async function runCustomerWorkflow({
    data, signal, onStep, onProgress, onTransition, resumeStage, decide = chooseAddress,
    choose = chooseOption, review = reviewPause, loadSecure
}) {
    const options = { signal, timeout: DESTINATION_TIMEOUT };
    const progress = async currentStep => {
        signal.throwIfAborted();
        await onProgress({ currentStep });
        signal.throwIfAborted();
    };
    const advance = async (step, source, destination, find = () => findControl(STAGES[source]), continuation) => {
        signal.throwIfAborted();
        const basicForward = source === "BASIC_INFORMATION" && destination === "ADDRESS_VALIDATION";
        onStep(step, "WAIT_FOR_ENABLED_CONTROL");
        const ready = await waitFor(() => {
            const observed = detectStage();
            if (observed === "PORTAL_INTERRUPTION") throw new Error("Portal interruption.", { cause: "PORTAL_INTERRUPTION" });
            if (observed === source) return usable(find()) ? "SOURCE_READY" : null;
            return matchesStage(observed, destination) ? "DESTINATION_READY" : null;
        }, options);
        const authorized = ready === "SOURCE_READY";
        let clicked = false;
        if (authorized) {
            await onTransition("AUTHORIZE_NAVIGATION", destination, continuation);
            if (basicForward) await progress("NAVIGATION_AUTHORIZED");
            signal.throwIfAborted();
            onStep(step, "CLICK_CONTROL");
            if (detectStage() === source) {
                const control = find();
                if (!usable(control)) throw new Error("Navigation control changed.", { cause: "CHOICE_CHANGED" });
                control.click();
                clicked = true;
                if (basicForward) await progress("BASIC_FORWARD_CLICKED");
            }
        }
        onStep(step, "WAIT_FOR_DESTINATION");
        if (basicForward && !clicked && !matchesStage(detectStage(), destination)) {
            throw new Error("Basic Information changed before Forward.", { cause: "DESTINATION_CHANGED" });
        }
        const observedDestination = await waitFor(() => {
            const observed = detectStage();
            if (observed === "PORTAL_INTERRUPTION") throw new Error("Portal interruption.", { cause: "PORTAL_INTERRUPTION" });
            return matchesStage(observed, destination) ? observed : null;
        }, { signal, timeout: destinationTimeout(destination) });
        if (authorized) await onTransition("CONFIRM_NAVIGATION", destination);
        if (basicForward) await progress("ADDRESS_VALIDATION_DETECTED");
        else if (!["IDLE", "GREETINGS"].includes(source)) await progress(observedDestination);
        return clicked;
    };

    onStep("SIMULATOR_STAGE", "DETECT_CURRENT_STAGE");
    let stage = resumeStage ? detectStage() : await waitFor(detectStage, options);
    if (resumeStage && stage !== resumeStage) {
        throw new Error("Authorized destination stage changed.", { cause: "DESTINATION_CHANGED" });
    }
    const evidence = {
        provider: data?.provider, speed: data?.internet_speed_mbps, term: data?.pricing_term,
        selectedProvider: data?.planContinuation?.provider, plan: data?.planContinuation?.plan,
        installation: data?.installationEvidence
    };
    const checkoutOptions = { data: data?.checkout, signal, advance, review, choose, onStep, onProgress, evidence,
        syntheticMode: data?.syntheticMode, paymentRetried: data?.paymentRetried,
        secureStages: data?.secureStages, loadSecure, finalApproval: data?.finalApproval };
    const continueCheckout = async (stage, verified = false) => {
        if (!verified) {
            const result = await runCheckout({ ...checkoutOptions, stage });
            if (result.currentStep !== "ACCOUNT_HOLDER_VERIFIED" || !data.checkout.installation) return result;
        }
        onStep("ACCOUNT_HOLDER_QUALIFICATION", "REVALIDATE_ACCOUNT_HOLDER");
        verifyAccountHolderCheckpoint(data.checkout);
        return runPostCheckout({ ...checkoutOptions, stage: "ACCOUNT_HOLDER" });
    };
    if (resumeStage && ["CHECKOUT_ENTRY", "CHECKOUT_EQUIPMENT", "ACCOUNT_HOLDER"].includes(stage) && data?.checkout) {
        if (stage === "ACCOUNT_HOLDER" && data.resumeNameCorrection) {
            return runPostCheckout({ ...checkoutOptions, stage: "NAME_CORRECTION_FORM" });
        }
        return continueCheckout(stage, data.resumeAccountHolder === true);
    }
    if (resumeStage && data?.checkout?.installation && stage === postCheckoutStage()) {
        return runPostCheckout({ ...checkoutOptions, stage });
    }
    if (!resumeStage && !["IDLE", "GREETINGS", "BASIC_INFORMATION", "ADDRESS_VALIDATION", "CUSTOMER_TYPE"].includes(stage)) {
        throw new Error("Unbound downstream stage.", { cause: "DESTINATION_CHANGED" });
    }
    if (["IDLE", "GREETINGS", "BASIC_INFORMATION", "ADDRESS_VALIDATION", "CUSTOMER_TYPE"].includes(stage)) {
        onStep("RUNTIME_VALIDATION", "CHECK_REQUIRED_DATA");
        if (!["NEW", "TRANSFER"].includes(data?.customer_type)) {
            throw new Error("Invalid customer type.", { cause: "CUSTOMER_TYPE_INVALID" });
        }
        if ((data.pricing_term != null || data.checkout) && (!["1_YEAR", "5_YEAR"].includes(data.pricing_term) ||
            ![300, 500, 1000, 2000].includes(data.internet_speed_mbps))) {
            throw new Error("Invalid plan request.", { cause: "PLAN_REQUEST_INVALID" });
        }
        if (["IDLE", "GREETINGS", "BASIC_INFORMATION"].includes(stage)) validateCustomerInformation(data);
    }
    if (stage === "IDLE") {
        onStep("START_SIMULATOR", "CHECK_START_SESSION");
        // Recheck after reporting so a manual advance does not trigger a duplicate click.
        await progress("START_SIMULATOR");
        const clicked = await advance("START_SIMULATOR", "IDLE", "GREETINGS");
        stage = "GREETINGS";
        if (clicked) await progress("START_SESSION_CLICKED");
    }
    if (stage === "GREETINGS") {
        onStep("GREETINGS", "CHECK_FORWARD");
        await progress("GREETINGS");
        const clicked = await advance("GREETINGS", "GREETINGS", "BASIC_INFORMATION");
        stage = "BASIC_INFORMATION";
        if (clicked) await progress("GREETINGS_FORWARD_CLICKED");
    }
    if (stage === "BASIC_INFORMATION") {
        onStep("CUSTOMER_INFORMATION", "PREPARE_FIELDS");
        await progress("CUSTOMER_INFORMATION");
        await fillCustomerInformation(data, { signal, onStep, onProgress: ({ currentStep }) => progress(currentStep) });
        await progress("BASIC_INFORMATION_VERIFIED");
        onStep("WAITING_FOR_BASIC_FORWARD", "WAIT_FOR_ENABLED_CONTROL");
        await progress("WAITING_FOR_BASIC_FORWARD");
        await review(signal);
        await waitFor(() => {
            const current = detectStage();
            if (current === "PORTAL_INTERRUPTION") {
                throw new Error("Portal interruption.", { cause: "PORTAL_INTERRUPTION" });
            }
            if (current === "ADDRESS_VALIDATION") return true; // Already advanced manually.
            if (current && current !== "BASIC_INFORMATION") {
                throw new Error("Basic Information stage changed.", { cause: "DESTINATION_CHANGED" });
            }
            return current === "BASIC_INFORMATION" && basicForwardControl();
        }, options);
        if (detectStage() === "BASIC_INFORMATION") await progress("BASIC_FORWARD_READY");
        await advance("ADDRESS_VALIDATION", "BASIC_INFORMATION", "ADDRESS_VALIDATION", basicForwardControl);
        stage = "ADDRESS_VALIDATION";
    }
    if (stage === "ADDRESS_VALIDATION") {
        const approved = await resolveAddress({
            signal, onStep, advance, review,
            decide: async choices => {
                await progress("ADDRESS_SELECTION_REQUIRED");
                return decide(choices, signal);
            }
        });
        if (!approved) return { currentStep: "ADDRESS_SELECTION_DECLINED", cancelled: true };
        stage = "CUSTOMER_TYPE";
    }
    if (stage === "CUSTOMER_TYPE") {
        await selectCustomerType(data?.customer_type, { signal, onStep, review });
        signal.throwIfAborted();
        await progress("CUSTOMER_TYPE_VERIFIED");
        if (data?.pricing_term == null) return { currentStep: "CUSTOMER_TYPE_VERIFIED", checkpoint: true };
        await advance("CUSTOMER_TYPE", stage, "CUSTOMER_TYPE_RESULT", mainForward);
        stage = await waitFor(() => {
            const observed = detectStage();
            return matchesStage(observed, "CUSTOMER_TYPE_RESULT") ? observed : null;
        }, options);
    }
    if (stage === "CUSTOMER_EXISTING_SERVICE") {
        await progress("CUSTOMER_EXISTING_SERVICE");
        onStep("CUSTOMER_EXISTING_SERVICE", "EXISTING_SERVICE_DECISION");
        const id = await choose("Is the customer moving?", EXISTING_OPTIONS, signal);
        const option = EXISTING_OPTIONS.find(choice => choice.id === id);
        if (!option) throw new Error("Invalid existing service decision.", { cause: "CHOICE_CHANGED" });
        await advance("CUSTOMER_EXISTING_SERVICE", stage, "RECOMMENDATIONS", () => {
            const message = existingService();
            if (!message) return null;
            const scope = message.closest('[role="dialog"], [role="alertdialog"], .ui-dialog') ?? message.ownerDocument ?? document;
            return exactControl(scope, option.label);
        });
        stage = "RECOMMENDATIONS";
    }
    const provider = stage === "RECOMMENDATIONS"
        ? await selectProvider({ requested: data.provider, signal, choose, advance, onStep, onProgress })
        : data.planContinuation?.provider;
    evidence.selectedProvider = provider;
    const result = await finishPlans({ data, provider, attempt: data.planContinuation?.attempt, signal, choose,
        review, advance, onStep, onProgress, onPlan: plan => { evidence.plan = plan; } });
    return result.currentStep === "CHECKOUT_ENTRY" && data.checkout ? continueCheckout("CHECKOUT_ENTRY") : result;
}
