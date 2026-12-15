
import {
    getSession,
    transitionSession,
    clearSession,
    SESSION_STATUS
} from "./session.js";

import {
    inspectPortal,
    isSupportedPortal,
    validateBoundPortal,
    sendExecutionCommand
} from "./portal.js";

import { getClientOrder, redeemSimulatorInput } from "../api.js";
import { createSecureInputVault, validateSecureInput } from "./secure-input.js";
import { createDecisionQueue } from "./decision-queue.js";
import { matchesStage, destinationTimeout, NAVIGATION_GRANT_TIMEOUT } from "./engine/stages.js";
import { POST_CANCELLATIONS, POST_CHECKPOINTS } from "./engine/post-checkout.js";

let lifecycleQueue = Promise.resolve();
const TRANSITIONS = new Map([
    ["GREETINGS", ["IDLE", "START_SESSION_CLICKED"]],
    ["BASIC_INFORMATION", ["GREETINGS", "GREETINGS_FORWARD_CLICKED"]],
    ["ADDRESS_VALIDATION", ["BASIC_INFORMATION", "ADDRESS_VALIDATION_DETECTED"]],
    ["CUSTOMER_TYPE", ["ADDRESS_VALIDATION", "CUSTOMER_TYPE"]],
    ["CUSTOMER_TYPE_RESULT", ["CUSTOMER_TYPE", "CUSTOMER_TYPE_FORWARDED"]],
    ["RECOMMENDATIONS", ["CUSTOMER_EXISTING_SERVICE", "RECOMMENDATIONS"]],
    ["INTERNET_CATALOGUE", [["RECOMMENDATIONS", "PLAN_REPLACEMENT"], "INTERNET_CATALOGUE"]],
    ["PLAN_DETAILS", ["INTERNET_CATALOGUE", "PLAN_DETAILS"]],
    ["PLAN_RESULT", ["PLAN_DETAILS", "PLAN_RESULT"]],
    ["CHECKOUT_ENTRY", ["PORTAL_PROMOTION", "CHECKOUT_ENTRY"]],
    ["PLAN_REPLACEMENT", ["PLAN_UNAVAILABLE", "PLAN_REPLACEMENT"]],
    ["CHECKOUT_EQUIPMENT", ["CHECKOUT_ENTRY", "CHECKOUT_EQUIPMENT"]],
    ["ACCOUNT_HOLDER", ["CHECKOUT_EQUIPMENT", "ACCOUNT_HOLDER"]],
    ["QUALIFICATION_RESULT", ["ACCOUNT_HOLDER", "ACCOUNT_HOLDER_FORWARDED"]],
    ["NAME_CORRECTION_FORM", ["CUSTOMER_NAME_MISMATCH", "CUSTOMER_NAME_CORRECTION"]],
    ["ACCOUNT_DECISION_RESULT", ["CUSTOMER_ACCOUNT_EXISTS", "ACCOUNT_DECISION_APPLIED"]],
    ["SERVICE_DECISION_RESULT", ["POST_CHECKOUT_EXISTING_SERVICE", "CUSTOMER_EXISTING_SERVICE"]],
    ["CREDIT_RESULT", ["CREDIT_CHECK_REQUIRED", "CREDIT_RESULT_VERIFIED"]],
    ["INSTALLATION_RESULT", [["INSTALLATION_SELECTION", "CREDIT_APPROVED"], "INSTALLATION_CONFIRMED"]],
    ["INSTALLATION_FORWARD_RESULT", ["INSTALLATION_FORWARD", "INSTALLATION_FORWARDED"]],
    ["SYNTHETIC_PAYMENT_RESULT", ["PAYMENT_REVIEW", "TEST_CARD_RESULT"]],
    ["PAYMENT_RETRY_RESULT", ["PAYMENT_VALIDATION", "TEST_CARD_RETRY"]],
    ["ORDER_REVIEW", ["PAYMENT_REVIEW", "ORDER_REVIEW"]],
    ["ORDER_SUMMARY", ["ORDER_REVIEW", "ORDER_SUMMARY"]],
    ["ORDER_CONFIRMATION", ["ORDER_SUMMARY", "ORDER_CONFIRMATION"]]
]);
const SYNTHETIC_ONCE = new Set(["CREDIT_RESULT", "INSTALLATION_FORWARD_RESULT", "PAYMENT_RETRY_RESULT",
    "ORDER_SUMMARY", "ORDER_CONFIRMATION"]);
const SUBMISSION_LOCKS = "simulatorSubmissionLocks";
const SECURE_STAGES = { credit: "CREDIT_CHECK_REQUIRED", payment: "PAYMENT_REVIEW" };
const PLAN_DESTINATIONS = new Set(["INTERNET_CATALOGUE", "PLAN_DETAILS", "PLAN_RESULT", "PLAN_REPLACEMENT", "CHECKOUT_ENTRY"]);
// Customer data stays in worker memory and is discarded on every terminal path.
let run = null;

function clearRun(sessionId) {
    if (run?.sessionId !== sessionId) return;
    clearTimeout(run.pending?.timer);
    run.secure?.clear();
    run.decisions.clear();
    setDecisionBadge("");
    run = null;
}

function setDecisionBadge(text) {
    chrome.action?.setBadgeText({ text })?.catch(() => {});
}

function serialize(operation) {
    const result = lifecycleQueue.then(operation);

    lifecycleQueue = result.catch(() => {});

    return result;
}

function failure(error) {
    return {
        success: false,
        message: error.message || "Execution operation failed."
    };
}

export async function requestSimulatorInput(message, sender) {
    const claim = await serialize(async () => {
        const session = await getSession();
        const active = run;
        if (!Object.hasOwn(SECURE_STAGES, message.purpose) || !session || session.status !== SESSION_STATUS.RUNNING ||
            !active?.secure || active.pending || active.sessionId !== session.sessionId ||
            message.sessionId !== session.sessionId || message.documentId !== session.documentId ||
            sender.tab?.id !== session.tabId || sender.frameId !== 0 || !sender.documentId ||
            !isSupportedPortal(sender.url) ||
            (active.browserDocument && sender.documentId !== active.browserDocument)) return null;
        const portal = await inspectPortal(session.tabId, true);
        if (!portal.running || portal.documentId !== session.documentId ||
            portal.stage !== SECURE_STAGES[message.purpose] || portal.url !== active.url) return null;
        active.browserDocument = sender.documentId;
        const request = active.secure.take(message.purpose);

console.info("[Secure Redemption]", {
    purpose: message.purpose,
    inputAvailable: Boolean(request),
    expired: Date.now() >= active.secure.expiresAt
});
        return request ? { session, active, request, url: portal.url } : null;
    });
    if (!claim) {
    console.warn(
        "[Secure Redemption] Request rejected before API call."
    );

    return { success: false };
}

console.info(
    "[Secure Redemption] Request authorized."
);
    try {
        const { session, active, request } = claim;
        const values = await redeemSimulatorInput(session.orderId, message.purpose, request, active.secure.signal);
        const portal = await inspectPortal(session.tabId, true);
        console.info("[Secure Redemption] Response validation", {
    responseReceived: Boolean(values),
    activeRunMatches: run === active,
    aborted: active.secure.signal.aborted,
    portalRunning: portal.running,
    documentMatches: portal.documentId === session.documentId,
    portalUrlMatches: portal.url === claim.url,
    activeUrlMatches: active.url === claim.url,
    detectedStage: portal.stage,
    expectedStage: SECURE_STAGES[message.purpose]
});
        if (!values || run !== active || active.secure.signal.aborted || !portal.running ||
            portal.documentId !== session.documentId || portal.url !== claim.url || active.url !== claim.url ||
            portal.stage !== SECURE_STAGES[message.purpose]) return { success: false };
        active.redeemed.add(message.purpose);
        return { success: true, values, expiresAt: active.secure.expiresAt };
    }  catch (error) {
    console.warn(
        "[Secure Redemption] Request exception:",
        error?.name === "TimeoutError"
            ? "TIMEOUT"
            : error?.name === "AbortError"
                ? "ABORTED"
                : "REQUEST_FAILED"
    );

    return { success: false };
}
}

export async function requestOperatorDecision(message, sender) {
    const claim = await serialize(async () => {
        const session = await getSession();
        const active = run;
        if (!active || active.pending || session?.status !== SESSION_STATUS.RUNNING ||
            active.sessionId !== session.sessionId || message.sessionId !== session.sessionId ||
            message.documentId !== session.documentId || sender.tab?.id !== session.tabId ||
            sender.frameId !== 0 || !sender.documentId || !isSupportedPortal(sender.url) ||
            (active.browserDocument && sender.documentId !== active.browserDocument)) return null;
        // Chrome can report the document's original URL after same-document History API navigation.
        const portal = await inspectPortal(session.tabId, true);
        if (!portal.running || portal.documentId !== session.documentId || portal.url !== active.url || !portal.stage) return null;
        const final = Array.isArray(message.options) && message.options.some(option => option?.id === "FINAL_SUBMIT");
        if (final && (portal.stage !== "ORDER_REVIEW" || !active.data.syntheticMode ||
            typeof message.finalApproval !== "string" || !message.finalApproval || message.finalApproval.length > 4000)) return null;
        active.browserDocument = sender.documentId;
        const decision = active.decisions.open(message.title, message.options);
        if (decision) {
            active.decisionStage = portal.stage;
            setDecisionBadge("!");
        }
        return decision ? { active, decision, approval: final ? message.finalApproval : null } : null;
    });
    if (!claim) return { success: false };
    const choice = await claim.decision;
    if (run === claim.active && choice === "FINAL_SUBMIT" && claim.approval) {
        claim.active.finalAuthorized = claim.approval;
    }
    if (run === claim.active && !run.decisions.snapshot()) setDecisionBadge("");
    return run === claim.active && choice != null ? { success: true, choice } : { success: false };
}

export async function getOperatorDecision() {
    return serialize(async () => {
        const session = await getSession();
        const decision = session?.status === SESSION_STATUS.RUNNING && run?.sessionId === session.sessionId
            ? run.decisions.snapshot() : null;
        return decision ? { ...decision, sessionId: session.sessionId } : null;
    });
}

export function answerOperatorDecision(message) {
    return serialize(async () => {
        const session = await getSession();
        if (session?.status !== SESSION_STATUS.RUNNING || message.sessionId !== session.sessionId ||
            run?.sessionId !== session.sessionId || run.decisions.snapshot()?.id !== message.decisionId) return false;
        const portal = await inspectPortal(session.tabId, true);
        return portal.running && portal.documentId === session.documentId && portal.url === run.url &&
            portal.stage === run.decisionStage &&
            run.decisions.answer(message.decisionId, message.optionId, message.values);
    });
}

export function startExecution(sessionId, token, syntheticMode = false, secureInput = undefined) {
    return serialize(async () => {

        let session = null;
        let commandAttempted = false;

        try {
            session = await getSession();
            const resumeStage = session?.status === SESSION_STATUS.STOPPED
                ? ({ CHECKOUT_ENTRY: "CHECKOUT_ENTRY", ACCOUNT_HOLDER_VERIFIED: "ACCOUNT_HOLDER" })[session.currentStep]
                : undefined;
            const resumeCheckout = Boolean(resumeStage);

            if (
                !session ||
                session.sessionId !== sessionId ||
                (session.status !== SESSION_STATUS.READY && !resumeCheckout)
            ) {
                throw new Error(
                    "Prepare a valid session first."
                );
            }

            if (
                typeof token !== "string" ||
                !token.trim()
            ) {
                throw new Error(
                    "Authentication token is required."
                );
            }

            const orderResult = await getClientOrder(
                session.orderId,
                token,
                true
            );

            if (!orderResult.success) {
                return orderResult;
            }

            if (
                orderResult.order?.order_id !== session.orderId ||
                orderResult.order?.execution_mode !== "CLIENT_SIDE" ||
                orderResult.order?.ready_for_automation !== true
            ) {
                throw new Error(
                    "Order is no longer eligible for execution."
                );
            }

            const envelopes = syntheticMode === true
                ? validateSecureInput(secureInput, session.orderId, orderResult.order.checkout)
                : null;
            const portal = resumeCheckout ? await inspectPortal(session.tabId, true) : await validateBoundPortal(session);
            if (resumeCheckout && (portal.documentId !== session.documentId || portal.stage !== resumeStage ||
                !orderResult.order.checkout || (resumeStage === "ACCOUNT_HOLDER" && !orderResult.order.checkout.installation))) {
                throw new Error("The bound checkout page or required checkout data is no longer available.");
            }

            if (portal.running) {
                throw new Error(
                    "Portal engine is already active."
                );
            }

            commandAttempted = true;
            const data = {
                customer: orderResult.order.customer_data,
                service_address: orderResult.order.service_address,
                lead_id: orderResult.order.lead_id,
                customer_type: orderResult.order.customer_type,
                provider: orderResult.order.provider,
                internet_speed_mbps: orderResult.order.internet_speed_mbps,
                pricing_term: orderResult.order.pricing_term,
                checkout: envelopes?.payment && secureInput?.billing_same_as_service === true
                    ? { ...orderResult.order.checkout, credit_card_billing_same_as_service: true }
                    : orderResult.order.checkout,
                resumeAccountHolder: resumeStage === "ACCOUNT_HOLDER",
                syntheticMode: syntheticMode === true,
                ...(envelopes ? { secureStages: Object.keys(envelopes) } : {})
            };
            run = { sessionId, url: portal.url, data, pending: null, syntheticActions: new Set(),
                secure: envelopes ? createSecureInputVault(envelopes, token) : null, redeemed: new Set() };
            run.decisions = createDecisionQueue();

            const response = await sendExecutionCommand(
                session,
                "START_EXECUTION",
                data,
                resumeStage
            );

            if (
                !response?.success ||
                response.sessionId !== session.sessionId
            ) {
                throw new Error(
                    response?.message ||
                    "Portal engine could not start."
                );
            }

            const updated = await transitionSession(
                session.sessionId,
                SESSION_STATUS.RUNNING,
                "ENGINE_STARTED"
            );

            return {
                success: true,
                session: updated,
                message: "Client execution engine started."
            };

        } catch (error) {

            if (session && commandAttempted) {
                clearRun(session.sessionId);

                try {
                    await sendExecutionCommand(
                        session,
                        "STOP_EXECUTION"
                    );
                } catch {}

                try {
                    await transitionSession(
                        session.sessionId,
                        SESSION_STATUS.FAILED,
                        "START_FAILED",
                        error.message
                    );
                } catch {}
            }

            return failure(error);
        }
    });
}

export function stopExecution(sessionId) {
    return serialize(async () => {

        try {
            const session = await getSession();

            if (
                !session ||
                session.sessionId !== sessionId ||
                !["READY", "RUNNING"].includes(session.status)
            ) {
                throw new Error(
                    "No matching active session."
                );
            }

            if (session.status === SESSION_STATUS.RUNNING) {
                const navigating = run?.sessionId === sessionId && Boolean(run.pending);
                clearRun(sessionId);

                try {
                    const response =
                        await sendExecutionCommand(
                            session,
                            "STOP_EXECUTION"
                        );

                    if (!response?.success) {
                        throw new Error(
                            "Stop acknowledgement not received."
                        );
                    }

                } catch (error) {
                    // During a handoff the source may already be gone. Revoking
                    // the grant above prevents starting any replacement runner.
                    if (!navigating) {
                        const failed = await transitionSession(
                            session.sessionId,
                            SESSION_STATUS.FAILED,
                            "STOP_UNCONFIRMED",
                            error.message
                        );
                        return {
                            success: false,
                            session: failed,
                            message: "Stop could not be confirmed. Refresh the simulator before continuing."
                        };
                    }
                }
            }

            const updated = await transitionSession(
                session.sessionId,
                SESSION_STATUS.STOPPED,
                "EXECUTION_STOPPED"
            );

            return {
                success: true,
                session: updated,
                message: "Execution session stopped."
            };

        } catch (error) {
            return failure(error);
        }
    });
}

export function resetExecution() {
    return serialize(async () => {

        try {
            await clearSession();

            return {
                success: true,
                session: null,
                message: "Execution session reset."
            };

        } catch (error) {
            return failure(error);
        }
    });
}

const SAFE_FAILURE_MESSAGES = new Map([
    ["CREDIT_ROUTE_MISMATCH", "The simulator requested credit identity for an EZ-Enroll order. No identity was sent."],
    ["CREDIT_RESULT_UNVERIFIED", "Installation appeared before the simulator confirmed an approved credit result."],
    ["OPERATOR_DECISION_UNAVAILABLE", "The decision expired, was cancelled, or the simulator document changed."],
    ["SECURE_INPUT_UNAVAILABLE", "Authorized synthetic input expired, was already used, or was rejected by the secure API."],
    ["SYNTHETIC_FORM_INVALID", "The simulator test form was unavailable or rejected the fixed fixture."],
    ["CHECKOUT_DATA_INVALID", "Required checkout data is missing or unsupported."],
    ["CHECKOUT_CONTROL_UNAVAILABLE", "The expected checkout control is unavailable or ambiguous."],
    ["CHECKOUT_FIELD_INVALID", "The contact field did not retain a valid value."],
    ["DISCLOSURE_NOT_ACKNOWLEDGED", "A required disclosure was not acknowledged. No Read checkbox was selected for it."],
    ["ADDON_UNAVAILABLE", "The simulator reported a requested add-on is unavailable."],
    ["EQUIPMENT_UNAVAILABLE", "The simulator has no available equipment options."],
    ["QUALIFICATION_PORTAL_MESSAGE", "The simulator reported a qualification message. Review it before continuing."],
    ["PROVIDERS_NOT_FOUND", "No usable provider logos or authorized provider continuation were found."],
    ["PLANS_NOT_FOUND", "No Internet plans were detected for the selected provider."],
    ["CHOICE_CHANGED", "The selected simulator option is no longer uniquely available."],
    ["PORTAL_INTERRUPTION", "The portal reported maintenance or an expired session. Review it manually."],
    ["PLAN_REQUEST_INVALID", "The requested plan speed or term is not supported."],
    ["PLAN_REPLACEMENT_LIMIT", "The replacement plan attempt limit was reached."],
    ["ADDRESS_OPTIONS_MISSING", "The simulator did not offer any usable address suggestions."],
    ["ADDRESS_CHOICE_CHANGED", "The selected address is no longer uniquely available."],
    ["CUSTOMER_TYPE_INVALID", "The order does not specify a supported customer type."],
    ["NAVIGATION_REJECTED", "Navigation authorization or destination confirmation was rejected."],
    ["PROGRESS_REJECTED", "The simulator progress message was rejected."],
    ["COMPLETION_REJECTED", "The simulator completion message was rejected."],
    ["RUNNER_VERSION_MISMATCH", "Simulator runner version mismatch. Reload the simulator tab."],
    ["BASIC_FIELD_INVALID", "A Basic Information field failed simulator validation."],
    ["DESTINATION_CHANGED", "The authorized destination changed before continuation."],
    ["CONTROL_TIMEOUT", "Simulator control did not become available."],
    ["MISSING_FIELD", "Required simulator field is missing."],
    ["VALUE_MISMATCH", "Value verification failed."],
    ["OPTION_UNAVAILABLE", "Option unavailable."],
    ["SELECTION_MISMATCH", "Selection verification failed."]
]);
const SAFE_EXCEPTION_NAMES = new Set(["TypeError", "SyntaxError", "ReferenceError", "RangeError"]);

export function recordExecutionEvent(message, sender) {
    return serialize(async () => {
        const session = await getSession();
        if (!session || session.status !== SESSION_STATUS.RUNNING ||
            session.tabId !== sender.tab?.id || sender.frameId !== 0 ||
            session.sessionId !== message.sessionId || session.documentId !== message.documentId) return false;

        const failed = message.type === "EXECUTION_FAILURE";
        const completed = message.type === "EXECUTION_COMPLETE";
        const portalOrderId = completed && message.currentStep === "SIMULATED_ORDER_CONFIRMED" &&
            run?.data.syntheticMode && run.confirmationVerified &&
            typeof message.portalOrderId === "string" && /^(?=.*\d)[A-Z0-9][A-Z0-9-]{5,39}$/i.test(message.portalOrderId)
            ? message.portalOrderId : undefined;
        if (completed && message.currentStep === "SIMULATED_ORDER_CONFIRMED" && !portalOrderId) return false;
        const declined = completed && message.cancelled === true &&
            (["ADDRESS_SELECTION_DECLINED", "PLAN_REPLACEMENT_DECLINED", "ADDITIONAL_DISCLOSURE_DECLINED"].includes(message.currentStep) ||
                POST_CANCELLATIONS.has(message.currentStep));
        const checkpoint = completed && message.checkpoint === true &&
            (["CUSTOMER_TYPE_VERIFIED", "CHECKOUT_ENTRY", "PLAN_PRICING_UNAVAILABLE", "ACCOUNT_HOLDER_VERIFIED",
                "SEPARATE_ADDRESS_REVIEW"].includes(message.currentStep) || POST_CHECKPOINTS.has(message.currentStep));
        if (failed || completed) clearRun(session.sessionId);
        const step = typeof message.currentStep === "string" && /^[A-Z_]{1,64}$/.test(message.currentStep)
            ? message.currentStep : "UNKNOWN_STAGE";
        const action = typeof message.action === "string" && /^[A-Z_]{1,64}$/.test(message.action)
            ? message.action : "UNKNOWN_ACTION";
        const name = SAFE_EXCEPTION_NAMES.has(message.errorName) ? message.errorName : "Error";
        // Never persist raw browser exception text; it can contain customer data or URLs.
        const detail = SAFE_FAILURE_MESSAGES.get(message.errorCode) ??
            (step === "ENGINE_LOAD" ? `${name}: Runner module could not load.` : `${name}: Unexpected exception (details redacted).`);
        await transitionSession(session.sessionId,
            failed ? SESSION_STATUS.FAILED : (declined || checkpoint) ? SESSION_STATUS.STOPPED :
                completed ? SESSION_STATUS.COMPLETED : SESSION_STATUS.RUNNING,
            step, failed ? `${step} / ${action}: ${detail}` : null, true, undefined, portalOrderId);
        return true;
    });
}

async function failNavigation(session, step, reason) {
    clearRun(session.sessionId);
    if (session.status === SESSION_STATUS.RUNNING) {
        try {
            await sendExecutionCommand(session, "STOP_EXECUTION");
        } catch {}
    }
    await transitionSession(session.sessionId, SESSION_STATUS.FAILED, step, reason, true);
}

function finishNavigation(portal) {
    const destination = run.pending.destination;
    if (destination === "ORDER_CONFIRMATION" && portal.stage === "ORDER_CONFIRMATION") {
        run.confirmationVerified = true;
    }
    clearTimeout(run.pending.timer);
    run.pending = null;
    run.url = portal.url;
    return destination;
}

function watchNavigation(grant) {
    grant.timer = setTimeout(async () => {
        if (run?.pending !== grant) return;
        let portal, readinessError;
        if (Date.now() < grant.expires) {
            try {
                portal = await inspectPortal(grant.tabId, true, true);
            } catch (error) {
                readinessError = error.message;
            }
        }
        // A slow probe must not block Stop or an in-document confirmation.
        serialize(async () => {
            if (run?.pending !== grant) return;
            let session = await getSession();
            if (session?.sessionId !== grant.sessionId || session.documentId !== grant.sourceDocument ||
                session.status !== SESSION_STATUS.RUNNING) {
                clearRun(grant.sessionId);
                return;
            }
            if (Date.now() >= grant.expires) {
                const detail = (readinessError ?? grant.readinessError) ? ` ${readinessError ?? grant.readinessError}` : "";
                await failNavigation(session, "NAVIGATION_TIMEOUT", `Timed out waiting for ${grant.destination}.${detail}`);
                return;
            }
            grant.readinessError = readinessError;
            if (portal?.injectedBrowserDocument === grant.sourceBrowserDocument) {
                grant.recoveredSourceDocument = portal.documentId;
            }
            if (portal?.stage === "PORTAL_INTERRUPTION") {
                await failNavigation(session, "PORTAL_INTERRUPTION", SAFE_FAILURE_MESSAGES.get("PORTAL_INTERRUPTION"));
                return;
            }
            if (Date.now() >= grant.expires || !portal || portal.documentId === grant.sourceDocument ||
                portal.documentId === grant.recoveredSourceDocument ||
                !matchesStage(portal.stage, grant.destination) || portal.running) {
                watchNavigation(grant);
                return;
            }

            const [, step] = TRANSITIONS.get(grant.destination);
            try {
                session = await transitionSession(session.sessionId, SESSION_STATUS.RUNNING,
                    step, null, true, portal.documentId);
                run.browserDocument = portal.injectedBrowserDocument ?? null;
                finishNavigation(portal);
                const data = {
                    ...run.data,
                    ...(run.syntheticActions.has("PAYMENT_RETRY_RESULT") ? { paymentRetried: true } : {}),
                    ...(run.planContinuation ? { planContinuation: run.planContinuation } : {}),
                    ...(run.installationEvidence ? { installationEvidence: run.installationEvidence } : {}),
                    ...(run.finalApproval ? { finalApproval: run.finalApproval } : {}),
                    ...(run.nameCorrectionAttempts ? {
                        checkout: { ...run.data.checkout, nameCorrectionAttempts: run.nameCorrectionAttempts },
                        resumeNameCorrection: grant.destination === "NAME_CORRECTION_FORM"
                    } : {})
                };
                const response = await sendExecutionCommand(session, "START_EXECUTION", data, portal.stage);
                if (!response?.success || response.sessionId !== session.sessionId) {
                    throw new Error("Resume not acknowledged.");
                }
            } catch {
                await failNavigation(session, "NAVIGATION_RESUME_FAILED", `Could not resume at ${grant.destination}.`);
            }
        }).catch(console.error);
    }, 200);
}

export function handleNavigationHandshake(message, sender) {
    return serialize(async () => {
        const confirming = message.type === "CONFIRM_NAVIGATION";
        const session = await getSession();
        if (!session || session.status !== SESSION_STATUS.RUNNING || run?.sessionId !== session.sessionId ||
            session.sessionId !== message.sessionId || session.documentId !== message.documentId ||
            session.tabId !== sender.tab?.id || sender.frameId !== 0 || !sender.documentId ||
            (!confirming && run.browserDocument && sender.documentId !== run.browserDocument) ||
            !isSupportedPortal(sender.url) || !TRANSITIONS.has(message.destination)) return false;

        const grant = run.pending;
        if (message.type === "AUTHORIZE_NAVIGATION" ? Boolean(grant) :
            (!grant || (!confirming && grant.sourceBrowserDocument !== sender.documentId) ||
                grant.destination !== message.destination || Date.now() >= grant.expires)) return false;

        const portal = await inspectPortal(session.tabId, true);
        if (portal.documentId !== session.documentId || !portal.running) return false;

        if (message.type === "AUTHORIZE_NAVIGATION") {
            const [source] = TRANSITIONS.get(message.destination);
            if (portal.url !== run.url || ![].concat(source).includes(portal.stage)) return false;
            const destination = message.destination;
            if (SYNTHETIC_ONCE.has(destination) || destination === "SYNTHETIC_PAYMENT_RESULT") {
                if (!run.data.syntheticMode) return false;
                if (["CREDIT_RESULT", "SYNTHETIC_PAYMENT_RESULT"].includes(destination) &&
                    (!run.secure || Date.now() >= run.secure.expiresAt || run.secure.signal.aborted ||
                        !run.redeemed.has(destination === "CREDIT_RESULT" ? "credit" : "payment"))) return false;
                if (SYNTHETIC_ONCE.has(destination) && run.syntheticActions.has(destination)) return false;
                if (destination === "ORDER_CONFIRMATION" && (!run.syntheticActions.has("ORDER_SUMMARY") || !run.finalApproval)) return false;
                if (destination === "ORDER_SUMMARY") {
                    const approval = message.continuation?.finalApproval;
                    if (typeof approval !== "string" || approval.length > 4000) return false;
                    let parsed;
                    try { parsed = JSON.parse(approval); } catch { return false; }
                    if (!parsed || !Array.isArray(parsed.issues) || parsed.issues.length ||
                        !Number.isSafeInteger(parsed.recurring) || !Number.isSafeInteger(parsed.oneTime)) return false;
                    if (approval !== run.finalAuthorized && !(parsed.priceVerification === "verified" &&
                        Number.isSafeInteger(parsed.planPrice) && parsed.planPrice === run.planContinuation?.plan?.monthly &&
                        parsed.earlierPrice === parsed.planPrice && parsed.plan?.speed === run.planContinuation?.plan?.speed &&
                        parsed.plan?.term === run.planContinuation?.plan?.term &&
                        parsed.provider === run.planContinuation?.provider?.toUpperCase().replace(/[^A-Z0-9]/g, ""))) return false;
                    const stored = await chrome.storage.session.get(SUBMISSION_LOCKS);
                    const locked = stored[SUBMISSION_LOCKS] ?? [];
                    if (!Array.isArray(locked) || locked.includes(session.orderId)) return false;
                    // Arm before dispatch: a lost response or navigation never permits a second Submit.
                    await chrome.storage.session.set({ [SUBMISSION_LOCKS]: [...locked, session.orderId] });
                    run.finalApproval = approval;
                    run.finalAuthorized = null;
                }
                if (destination === "PAYMENT_RETRY_RESULT" && !run.syntheticActions.has("SYNTHETIC_PAYMENT_RESULT")) return false;
                if (destination === "SYNTHETIC_PAYMENT_RESULT" && run.syntheticActions.has(destination)) {
                    if (!run.syntheticActions.has("PAYMENT_RETRY_RESULT") || run.paymentResubmitted) return false;
                    run.paymentResubmitted = true;
                }
                run.syntheticActions.add(destination);
            }
            if (message.destination === "NAME_CORRECTION_FORM") {
                if ((run.nameCorrectionAttempts ?? 0) >= 3) return false;
                run.nameCorrectionAttempts = (run.nameCorrectionAttempts ?? 0) + 1;
            }
            let continuation;
            if (PLAN_DESTINATIONS.has(message.destination)) {
                const value = message.continuation;
                if (typeof value?.provider !== "string" || !/^Provider[a-z0-9][a-z0-9_-]{0,63}$/i.test(value.provider) ||
                    !Number.isInteger(value.attempt) || value.attempt < 0 || value.attempt > 3) return false;
                const previous = run.planContinuation;
                const firstCatalogue = message.destination === "INTERNET_CATALOGUE" &&
                    portal.stage === "RECOMMENDATIONS" && !previous && value.attempt === 0;
                const firstPlanDetails = message.destination === "PLAN_DETAILS" &&
                    portal.stage === "INTERNET_CATALOGUE" && !previous && value.attempt === 0;
                if (!firstCatalogue && !firstPlanDetails &&
                    (!previous || previous.provider !== value.provider ||
                        value.attempt !== previous.attempt + Number(portal.stage === "PLAN_REPLACEMENT"))) return false;
                if (firstCatalogue && (previous || value.attempt !== 0)) return false;
                let plan = previous?.plan;
                if (message.destination === "PLAN_DETAILS") {
                    const candidate = value.plan;
                    if (!candidate || ![null, 300, 500, 1000, 2000].includes(candidate.speed) ||
                        ![null, "1_YEAR", "5_YEAR"].includes(candidate.term) ||
                        (candidate.monthly !== null && (!Number.isSafeInteger(candidate.monthly) || candidate.monthly < 0))) return false;
                    if (candidate.priceStatus !== undefined && !(
                        candidate.monthly === null ? ["missing", "ambiguous"].includes(candidate.priceStatus) :
                            candidate.priceStatus === "known")) return false;
                    plan = { speed: candidate.speed, term: candidate.term, monthly: candidate.monthly,
                        ...(candidate.priceStatus !== undefined ? { priceStatus: candidate.priceStatus } : {}) };
                }
                if (portal.stage === "PLAN_REPLACEMENT") plan = undefined;
                continuation = { provider: value.provider, attempt: value.attempt, plan };
                run.planContinuation = continuation;
            }
            if (message.destination === "INSTALLATION_RESULT") {
                const choice = message.continuation?.installation;
                if (choice?.method === "PRO_INSTALL") {
                    if (!/^\d{4}-\d{2}-\d{2}$/.test(choice.date ?? "") ||
                        !["Morning", "Afternoon", "Evening"].includes(choice.time)) return false;
                    run.installationEvidence = { method: choice.method, date: choice.date, time: choice.time };
                } else if (choice?.method === "STANDARD_SHIPPING") {
                    run.installationEvidence = { method: choice.method };
                } else return false;
            }
            run.pending = {
                sessionId: session.sessionId,
                tabId: session.tabId,
                sourceDocument: session.documentId,
                sourceBrowserDocument: sender.documentId,
                destination: message.destination,
                continuation,
                expires: Date.now() + Math.max(NAVIGATION_GRANT_TIMEOUT, destinationTimeout(message.destination) + 6000)
            };
            run.browserDocument = sender.documentId;
            watchNavigation(run.pending);
        } else {
            if (!matchesStage(portal.stage, grant.destination) || Date.now() >= grant.expires) return false;
            finishNavigation(portal);
        }
        return true;
    });
}

export function invalidateTabSession(tabId, reason, change = null) {
    return serialize(async () => {

        const session = await getSession();

        if (
            !session ||
            session.tabId !== tabId ||
            !["READY", "RUNNING"].includes(session.status)
        ) {
            return;
        }

        if (change && run?.sessionId === session.sessionId && session.status === SESSION_STATUS.RUNNING) {
            try {
                const tab = await chrome.tabs.get(tabId);
                if (change.url && change.url !== tab.url) return; // Superseded event.
                if (isSupportedPortal(tab.url)) {
                    if (run.pending) return; // Handshake or replacement probe must verify the stage.
                    if (run.url === tab.url && tab.status !== "loading") {
                        await validateBoundPortal(session);
                        return; // Event delivered after the authorized transition settled.
                    }
                }
            } catch {}
        }

        const destination = run?.sessionId === session.sessionId && run.pending?.destination;
        await failNavigation(session, destination ? "NAVIGATION_INTERRUPTED" : "PORTAL_INVALIDATED",
            destination ? `${reason} Expected ${destination} on the bound simulator tab.` : reason);
    });
}
