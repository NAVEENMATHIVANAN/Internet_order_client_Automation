
import {
    checkBackendHealth,
    getClientOrder
} from "./api.js";

import {
    connectToActivePortal
} from "./automation/portal.js";

import {
    getSession
} from "./automation/session.js";

import {
    bindExecutionSession
} from "./automation/execution.js";

import {
    startExecution,
    stopExecution,
    resetExecution,
    invalidateTabSession,
    recordExecutionEvent,
    handleNavigationHandshake,
    requestSimulatorInput,
    requestOperatorDecision,
    getOperatorDecision,
    answerOperatorDecision
} from "./automation/lifecycle.js";

chrome.runtime.onInstalled.addListener(() => {
    console.info("Internet Order Automation installed");
});

chrome.tabs.onRemoved.addListener((tabId) => {

    invalidateTabSession(
        tabId,
        "Simulator tab was closed."
    ).catch(console.error);
});

chrome.tabs.onUpdated.addListener(
    (tabId, changeInfo) => {

        if (
            changeInfo.status === "loading" ||
            typeof changeInfo.url === "string"
        ) {
            invalidateTabSession(
                tabId,
                "Simulator navigation detected.",
                changeInfo
            ).catch(console.error);
        }
    }
);

chrome.runtime.onMessage.addListener(
    (message, sender, sendResponse) => {

        const navigation = ["AUTHORIZE_NAVIGATION", "CONFIRM_NAVIGATION"].includes(message?.type);
        if (message?.type === "EXECUTION_HEARTBEAT") return false;
        if (message?.type === "REQUEST_OPERATOR_DECISION") {
            if (sender.id !== chrome.runtime.id) return false;
            requestOperatorDecision(message, sender).then(sendResponse, () => sendResponse({ success: false }));
            return true;
        }
        if (message?.type === "REDEEM_SIMULATOR_INPUT") {
            if (sender.id !== chrome.runtime.id) return false;
            requestSimulatorInput(message, sender).then(sendResponse, () => sendResponse({ success: false }));
            return true;
        }
        if (navigation || ["EXECUTION_PROGRESS", "EXECUTION_FAILURE", "EXECUTION_COMPLETE"].includes(message?.type)) {
            if (sender.id !== chrome.runtime.id) return false;
            const handle = navigation ? handleNavigationHandshake : recordExecutionEvent;
            handle(message, sender).then(
                success => sendResponse({ success }),
                () => sendResponse({ success: false })
            );
            return true;
        }

        if (
            sender.id !== chrome.runtime.id ||
            sender.url !== chrome.runtime.getURL("popup.html")
        ) {
            return false;
        }

        async function dispatch() {

            switch (message?.type) {

                case "CHECK_BACKEND_HEALTH":
                    return checkBackendHealth();

                case "GET_CLIENT_ORDER":
                    return getClientOrder(
                        message.orderId,
                        message.token,
                        true
                    );

                case "CHECK_PORTAL":
                    return connectToActivePortal();

                case "GET_SESSION":
                    return {
                        success: true,
                        session: await getSession()
                    };
                case "GET_OPERATOR_DECISION":
                    return { success: true, decision: await getOperatorDecision() };
                case "ANSWER_OPERATOR_DECISION":
                    return { success: await answerOperatorDecision(message) };

                case "BIND_EXECUTION_SESSION":
                    return bindExecutionSession(
                        message.orderId,
                        message.token
                    );

                case "START_AUTOMATION":
                    return startExecution(
                        message.sessionId,
                        message.token,
                        message.syntheticMode,
                        message.secureInput
                    );

                case "STOP_AUTOMATION":
                    return stopExecution(
                        message.sessionId
                    );

                case "RESET_SESSION":
                    return resetExecution();

                default:
                    return {
                        success: false,
                        message: "Unsupported extension operation."
                    };
            }
        }

        dispatch()
            .then(sendResponse)
            .catch(error => {
                sendResponse({
                    success: false,
                    message: error.message ||
                        "Extension operation failed."
                });
            });

        return true;
    }
);
