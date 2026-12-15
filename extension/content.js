
(() => {
    "use strict";

    const PORTAL_ORIGIN =
        "https://lemon-forest-0915c3c1e.6.azurestaticapps.net";

    const ENGINE_VERSION = "0.6.0";
    const PORTAL_PROTOCOL = 3;

    function isSupportedPortal() {
        return (
            location.origin === PORTAL_ORIGIN &&
            (
                location.pathname === "/allconnect" ||
                location.pathname.startsWith("/allconnect/")
            )
        );
    }

    if (!isSupportedPortal()) return;

    const previous = globalThis.__internetAutomationPortal;
    if (previous?.isRegistered()) return;
    previous?.dispose();

    const documentId = crypto.randomUUID();
    const messages = chrome.runtime.onMessage;

    let activeExecution = null;

    async function loadRunner() {
        const runner = await import(chrome.runtime.getURL("automation/engine/runner.js") + "?v=" + ENGINE_VERSION);
        if (runner.ENGINE_VERSION !== ENGINE_VERSION) {
            throw new Error("Runner version mismatch.", { cause: "RUNNER_VERSION_MISMATCH" });
        }
        return runner;
    }

    async function execute(message, execution) {
        const { signal } = execution.controller;
        const report = (type, details = {}) => chrome.runtime.sendMessage({
            type, sessionId: message.sessionId, documentId, ...details
        });
        // Keep the in-memory session alive while the operator considers a decision.
        const heartbeat = setInterval(() => {
            if (!signal.aborted) void report("EXECUTION_HEARTBEAT").catch(() => {});
        }, 20000);
        let currentStep = "ENGINE_LOAD";
        let action = "IMPORT_RUNNER";
        const requireReport = async (type, details, errorCode) => {
            let response;
            try {
                response = await report(type, details);
            } catch {
                // A replaced or stopped document no longer owns execution.
                signal.throwIfAborted();
            }
            if (!response?.success) throw new Error("Execution message rejected.", { cause: errorCode });
        };
        try {
            const { runCustomerWorkflow } = await loadRunner();
            signal.throwIfAborted();
            const choose = async (title, options, _signal, finalApproval) => {
                const response = await report("REQUEST_OPERATOR_DECISION", { title, options, finalApproval }).catch(() => null);
                signal.throwIfAborted();
                if (!response?.success) throw new Error("Decision unavailable.", { cause: "OPERATOR_DECISION_UNAVAILABLE" });
                return response.choice;
            };
            const result = await runCustomerWorkflow({
                data: message.data,
                signal,
                resumeStage: message.resumeStage,
                choose,
                decide: options => choose("Confirm the caller's address choice",
                    [...options, { id: "NONE_OF_THESE", label: "None of these" }]),
                loadSecure: async purpose => {
                    const response = await report("REDEEM_SIMULATOR_INPUT", { purpose }).catch(() => null);
                    signal.throwIfAborted();
                    if (!response?.success || !response.values) {
                        throw new Error("Synthetic input unavailable.", { cause: "SECURE_INPUT_UNAVAILABLE" });
                    }
                    return { ...response.values, expiresAt: response.expiresAt };
                },
                onTransition: (type, destination, continuation) =>
                    requireReport(type, { destination, continuation }, "NAVIGATION_REJECTED"),
                onStep: (step, nextAction) => {
                    currentStep = step;
                    action = nextAction;
                },
                onProgress: progress =>
                    requireReport("EXECUTION_PROGRESS", progress, "PROGRESS_REJECTED")
            });
            if (!signal.aborted) await requireReport("EXECUTION_COMPLETE", result, "COMPLETION_REJECTED");
        } catch (error) {
            if (!signal.aborted) {
                try {
                    await requireReport("EXECUTION_FAILURE", {
                        currentStep, action,
                        errorCode: typeof error?.cause === "string" ? error.cause : null,
                        errorName: error?.name
                    }, "FAILURE_REPORT_REJECTED");
                } catch {
                    if (!signal.aborted) console.error("Simulator execution failure could not be reported.");
                }
            }
        } finally {
            clearInterval(heartbeat);
            activeExecution = null;
        }
    }

    function stopExecution() {
        if (activeExecution) {
            activeExecution.controller.abort();
        }
    }

    function onMessage(message, sender, sendResponse) {

            if (sender.id !== chrome.runtime.id) {
                return false;
            }

            if (!isSupportedPortal()) {
                stopExecution();

                sendResponse({
                    success: false,
                    message: "Unsupported simulator page."
                });

                return false;
            }

            if (message?.type === "PING_PORTAL") {

                const response = {
                    success: true,
                    portal: "TELLCOM",
                    ready: document.readyState !== "loading",
                    engineVersion: ENGINE_VERSION,
                    protocolVersion: PORTAL_PROTOCOL,
                    executionMode: "CLIENT_SIDE",
                    documentId,
                    running: activeExecution !== null,
                    url: location.href
                };

                if (message.probeStage) {
                    if (message.documentId !== documentId) {
                        sendResponse({ success: false, code: "DOCUMENT_CHANGED" });
                        return false;
                    }
                    loadRunner().then(
                        ({ detectStage }) => sendResponse({ ...response, stage: detectStage() })
                    ).catch(error => sendResponse({
                        success: false,
                        code: error?.cause === "RUNNER_VERSION_MISMATCH" ? error.cause : "STAGE_PROBE_FAILED"
                    }));
                    return true;
                }
                sendResponse(response);

                return false;
            }

            if (
                message?.type !== "START_EXECUTION" &&
                message?.type !== "STOP_EXECUTION"
            ) {
                return false;
            }

            if (message.documentId !== documentId) {
                sendResponse({
                    success: false,
                    message: "Simulator page has changed."
                });

                return false;
            }

            if (
                typeof message.sessionId !== "string" ||
                !message.sessionId
            ) {
                sendResponse({
                    success: false,
                    message: "Invalid execution session."
                });

                return false;
            }

            if (message.type === "START_EXECUTION") {

                if (activeExecution) {
                    sendResponse({
                        success: false,
                        message: "An execution is already active."
                    });

                    return false;
                }

                activeExecution = {
                    sessionId: message.sessionId,
                    controller: new AbortController()
                };

                void execute(message, activeExecution);

                sendResponse({
                    success: true,
                    sessionId: message.sessionId,
                    currentStep: "ENGINE_STARTED",
                    message: "Client execution engine started."
                });

                return false;
            }

            if (message.type === "STOP_EXECUTION") {

                if (
                    activeExecution &&
                    activeExecution.sessionId !== message.sessionId
                ) {
                    sendResponse({
                        success: false,
                        message: "Execution session mismatch."
                    });

                    return false;
                }

                stopExecution();

                sendResponse({
                    success: true,
                    message: "Client execution engine stopped."
                });

                return false;
            }

            return false;
    }

    function onPopState() {
        if (!isSupportedPortal()) stopExecution();
    }

    messages.addListener(onMessage);
    window.addEventListener("pagehide", stopExecution);
    window.addEventListener("popstate", onPopState);
    globalThis.__internetAutomationPortal = {
        isRegistered() {
            try {
                return messages.hasListener(onMessage);
            } catch {
                return false;
            }
        },
        dispose() {
            stopExecution();
            window.removeEventListener("pagehide", stopExecution);
            window.removeEventListener("popstate", onPopState);
        }
    };
})();
