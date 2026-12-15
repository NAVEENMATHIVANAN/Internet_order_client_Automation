import { checkoutRequirements, encryptSecureForm, readSecureForm, secureFields } from "./automation/secure-form.js";
import { renderOperatorDecision } from "./operator-decision.js";
const backendStatus = document.getElementById("backend-status");
const connectButton = document.getElementById("connect-btn");
const startButton = document.getElementById("start-btn");
const stopButton = document.getElementById("stop-btn");
const activityLog = document.getElementById("activity-log");

const orderIdInput = document.getElementById("order-id");
const apiTokenInput = document.getElementById("api-token");
const fetchOrderButton = document.getElementById("fetch-order-btn");

const orderDetails = document.getElementById("order-details");
const secureForm = document.getElementById("secure-form");
const syntheticModeInput = document.getElementById("synthetic-mode");
let encrypting = false;
let secureProfileKey;
const retrievedOrderId = document.getElementById("retrieved-order-id");
const retrievedOrderStatus = document.getElementById("retrieved-order-status");
const retrievedAutomationStatus = document.getElementById(
    "retrieved-automation-status"
);

let backendConnected = false;
let requestInProgress = false;
let currentOrder = null;
let sessionUIInitialized = false;
function addLog(message) {
    const entry = document.createElement("div");
    const timestamp = new Date().toLocaleTimeString();

    entry.textContent = `[${timestamp}] ${message}`;

    activityLog.appendChild(entry);
    activityLog.scrollTop = activityLog.scrollHeight;
}

function updateButtons() {
    fetchOrderButton.disabled =
        !backendConnected || requestInProgress;

    connectButton.disabled = requestInProgress;

    startButton.disabled = true;
    stopButton.disabled = true;

    if (sessionUIInitialized) {
        renderExecutionSession(currentSession);
    }
}

function clearOrderDetails() {
    currentOrder = null;

    retrievedOrderId.textContent = "";
    retrievedOrderStatus.textContent = "";
    retrievedAutomationStatus.textContent = "";

    orderDetails.hidden = true;
    renderSecureForm();
}

function secureProfile() {
    const session = sessionUIInitialized ? currentSession : null;
    if (session && ["READY", "RUNNING", "STOPPED"].includes(session.status)) {
        return { orderId: session.orderId, requirements: session.requirements ?? null };
    }
    return { orderId: currentOrder?.order_id, requirements: checkoutRequirements(currentOrder?.checkout) };
}

function renderSecureForm() {
    const { orderId, requirements } = secureProfile();
    const key = syntheticModeInput.checked && requirements ? JSON.stringify([orderId, requirements]) : null;
    if (key !== secureProfileKey) secureForm.reset();
    secureProfileKey = key;
    secureForm.hidden = !key || (sessionUIInitialized && currentSession?.status === "RUNNING");
    const fields = secureFields(requirements, secureForm.elements.optional_card.checked);
    document.getElementById("identity-fields").hidden = !fields.identity;
    document.getElementById("optional-card-label").hidden = !fields.identity;
    document.getElementById("card-fields").hidden = !fields.card;
    document.getElementById("billing-note").hidden = requirements?.billingSupported !== false;
    secureForm.elements.billing_same.disabled = requirements?.billingSupported === false;
    if (!fields.card) {
        for (const input of document.querySelectorAll("#card-fields input")) {
            if (input.type === "checkbox") input.checked = false;
            else input.value = "";
        }
    }
}

function updateBackendStatus(status) {
    backendConnected = status === "connected";

    if (status === "connected") {
        backendStatus.textContent = "Connected";
        backendStatus.style.color = "#16a34a";

    } else if (status === "checking") {
        backendStatus.textContent = "Checking...";
        backendStatus.style.color = "#d97706";

    } else {
        backendStatus.textContent = "Disconnected";
        backendStatus.style.color = "#dc2626";
    }

    updateButtons();
}

async function checkConnection() {
    if (requestInProgress) return;

    requestInProgress = true;

    clearOrderDetails();
    updateBackendStatus("checking");

    addLog("Checking backend connection...");

    try {
        const response = await chrome.runtime.sendMessage({
            type: "CHECK_BACKEND_HEALTH"
        });

        if (response?.success) {
            updateBackendStatus("connected");
            addLog("Backend connection successful.");

        } else {
            updateBackendStatus("disconnected");
            addLog(response?.message || "Connection failed.");
        }

    } catch {
        updateBackendStatus("disconnected");
        addLog("Extension communication failed.");

    } finally {
        requestInProgress = false;
        updateButtons();
    }
}

async function retrieveOrder() {
    if (!backendConnected || requestInProgress) return;

    const orderId = orderIdInput.value.trim();
    const token = apiTokenInput.value.trim();

    clearOrderDetails();

    if (!orderId || !token) {
        addLog("Enter the Order ID and authentication token.");
        return;
    }

    requestInProgress = true;

    orderIdInput.disabled = true;
    apiTokenInput.disabled = true;

    updateButtons();

    addLog("Retrieving order information...");

    try {
        const response = await chrome.runtime.sendMessage({
            type: "GET_CLIENT_ORDER",
            orderId: orderId,
            token: token
        });

        if (!response?.success) {
            addLog(response?.message || "Order retrieval failed.");
            return;
        }

        const order = response.order;

        if (
            !order ||
            order.order_id !== orderId ||
            order.execution_mode !== "CLIENT_SIDE"
        ) {
            addLog("Unexpected order response.");
            return;
        }

        currentOrder = order;
        renderSecureForm();

        retrievedOrderId.textContent =
            `Order ID: ${order.order_id}`;

        retrievedOrderStatus.textContent =
            `Status: ${order.status}`;

        retrievedAutomationStatus.textContent =
            `Automation: ${order.automation_status}`;

        orderDetails.hidden = false;

        addLog("Order retrieved successfully.");

        if (order.ready_for_automation) {
            addLog("Order is ready for client-side automation.");
        } else {
            addLog("Order is not currently eligible for automation.");
        }

    } catch {
        addLog("Unable to communicate with the extension service.");

    } finally {
        apiTokenInput.value = "";

        requestInProgress = false;

        orderIdInput.disabled = false;
        apiTokenInput.disabled = false;

        updateButtons();
    }
}

connectButton.addEventListener("click", checkConnection);

fetchOrderButton.addEventListener("click", retrieveOrder);

orderIdInput.addEventListener("input", clearOrderDetails);
apiTokenInput.addEventListener("input", clearOrderDetails);

activityLog.textContent = "";

clearOrderDetails();
updateButtons();

addLog("Extension initialized.");


const portalStatus = document.getElementById(
    "portal-status"
);

const connectPortalButton = document.getElementById(
    "connect-portal-btn"
);

let connectedPortalTabId = null;

async function connectPortal() {
    connectPortalButton.disabled = true;

    connectedPortalTabId = null;

    portalStatus.textContent = "Connecting...";
    portalStatus.style.color = "#d97706";

    addLog("Connecting to active simulator portal...");

    try {
        const response = await chrome.runtime.sendMessage({
            type: "CHECK_PORTAL"
        });

        if (!response?.success) {
            portalStatus.textContent = "Not connected";
            portalStatus.style.color = "#dc2626";

            addLog(
                response?.message ||
                "Portal connection failed."
            );

            return;
        }

        connectedPortalTabId = response.tabId;

        portalStatus.textContent = "Connected";
        portalStatus.style.color = "#16a34a";

        addLog(response.message);

    } catch {
        portalStatus.textContent = "Not connected";
        portalStatus.style.color = "#dc2626";

        addLog("Portal communication failed.");

    } finally {
        connectPortalButton.disabled = false;
    }
}

connectPortalButton.addEventListener(
    "click",
    connectPortal
);


const sessionStatusElement = document.getElementById(
    "session-status"
);

const sessionOrderElement = document.getElementById(
    "session-order"
);

const sessionStepElement = document.getElementById(
    "session-step"
);

const prepareSessionButton = document.getElementById(
    "prepare-session-btn"
);

const resetSessionButton = document.getElementById(
    "reset-session-btn"
);

let currentSession = null;
let sessionRequestInProgress = false;
let sessionAvailable = false;

function renderExecutionSession(session) {

    const previousCount = session?.sessionId === currentSession?.sessionId
        ? currentSession?.activity?.length ?? 0 : 0;
    const labels = {
        START_SIMULATOR: "Starting simulator session.",
        START_SESSION_CLICKED: "Start Session clicked.",
        GREETINGS: "Greetings stage detected.",
        GREETINGS_FORWARD_CLICKED: "Forward clicked.",
        CUSTOMER_INFORMATION: "Customer information stage detected.",
        BASIC_INFORMATION_VERIFIED: "Basic Information fields populated and verified.",
        WAITING_FOR_BASIC_FORWARD: "Waiting for Basic Information Forward.",
        BASIC_FORWARD_READY: "Basic Information Forward is visible and enabled.",
        NAVIGATION_AUTHORIZED: "Address Validation navigation authorized.",
        BASIC_FORWARD_CLICKED: "Basic Information Forward clicked.",
        ADDRESS_VALIDATION_DETECTED: "Address Validation detected."
    };
    for (const { currentStep, error } of session?.activity?.slice(previousCount) ?? []) {
        addLog(error || labels[currentStep] || `Verified: ${currentStep}`);
    }
    currentSession = session;

    const status = session?.status || "IDLE";

    sessionStatusElement.textContent = status;

    sessionOrderElement.textContent =
        session ? `Order: ${session.orderId}` : "";

    sessionStepElement.textContent =
        session?.portalOrderId ? `Simulator confirmation: ${session.portalOrderId}` :
            session ? `Step: ${session.currentStep}` : "";

    const colors = {
        IDLE: "#64748b",
        READY: "#16a34a",
        RUNNING: "#2563eb",
        STOPPED: "#d97706",
        FAILED: "#dc2626",
        COMPLETED: "#16a34a"
    };

    sessionStatusElement.style.color =
        colors[status] || "#64748b";

    const busy =
        sessionRequestInProgress ||
        requestInProgress ||
        !sessionAvailable;

    prepareSessionButton.disabled =
        busy || ["READY", "RUNNING"].includes(status);

    const resumeCheckout = status === "STOPPED" && ["CHECKOUT_ENTRY", "ACCOUNT_HOLDER_VERIFIED"].includes(session?.currentStep);
    startButton.disabled = busy || encrypting || (status !== "READY" && !resumeCheckout);
    startButton.textContent = resumeCheckout ? "Continue Checkout" : "Start Automation";

    stopButton.disabled =
        busy || !["READY", "RUNNING"].includes(status);

    resetSessionButton.disabled =
        busy ||
        !session ||
        ["READY", "RUNNING"].includes(status);
    renderSecureForm();
}

async function restoreExecutionSession() {
    try {
        const response = await chrome.runtime.sendMessage({
            type: "GET_SESSION"
        });

        if (!response?.success) {
            throw new Error(
                "Unable to retrieve execution session."
            );
        }

        sessionAvailable = true;

        renderExecutionSession(response.session);

    } catch {
        sessionAvailable = false;

        renderExecutionSession(null);

        sessionStatusElement.textContent = "UNAVAILABLE";
    }
}

async function runSessionOperation(type, payload = {}) {

    if (
        sessionRequestInProgress ||
        requestInProgress ||
        !sessionAvailable
    ) {
        return;
    }

    sessionRequestInProgress = true;

    orderIdInput.disabled = true;
    apiTokenInput.disabled = true;
    connectButton.disabled = true;
    fetchOrderButton.disabled = true;
    connectPortalButton.disabled = true;

    renderExecutionSession(currentSession);

    try {
        const response = await chrome.runtime.sendMessage({
            type,
            ...payload
        });

        addLog(
            response?.message ||
            "Execution operation returned no response."
        );

    } catch {
        addLog("Execution operation failed.");

    } finally {

        apiTokenInput.value = "";

        sessionRequestInProgress = false;

        orderIdInput.disabled = false;
        apiTokenInput.disabled = false;
        connectPortalButton.disabled = false;

        updateButtons();

        await restoreExecutionSession();
    }
}

prepareSessionButton.addEventListener(
    "click",
    () => {

        const orderId = orderIdInput.value.trim();
        const token = apiTokenInput.value.trim();

        if (!orderId || !token) {
            addLog("Enter Order ID and authentication token.");
            return;
        }

        addLog("Preparing execution session...");

        runSessionOperation(
            "BIND_EXECUTION_SESSION",
            { orderId, token }
        );
    }
);

syntheticModeInput.addEventListener("change", renderSecureForm);
secureForm.elements.optional_card.addEventListener("change", renderSecureForm);
secureForm.addEventListener("submit", event => event.preventDefault());

startButton.addEventListener("click", async () => {

    if (encrypting || (currentSession?.status !== "READY" &&
        !(currentSession?.status === "STOPPED" && ["CHECKOUT_ENTRY", "ACCOUNT_HOLDER_VERIFIED"].includes(currentSession.currentStep)))) {
        return;
    }

    const token = apiTokenInput.value.trim();

    if (!token) {
        addLog("Enter the API token to authorize execution.");
        apiTokenInput.focus();
        return;
    }

    const { sessionId, orderId, requirements } = currentSession;
    const syntheticMode = syntheticModeInput.checked;
    let secureInput;
    if (syntheticMode) {
        encrypting = true;
        renderExecutionSession(currentSession);
        try {
            secureInput = await encryptSecureForm(readSecureForm(secureForm, requirements, orderId));
        } catch (error) {
            addLog(error.name === "Error" ? error.message : "Unable to encrypt synthetic inputs.");
            return;
        } finally {
            encrypting = false;
            renderExecutionSession(currentSession);
        }
    }
    if (currentSession?.sessionId !== sessionId || syntheticModeInput.checked !== syntheticMode) return;
    addLog("Starting client-side execution...");

    runSessionOperation(
        "START_AUTOMATION",
        {
            sessionId,
            token,
            syntheticMode,
            secureInput
        }
    );
});

stopButton.addEventListener("click", () => {

    if (!currentSession) return;

    addLog("Stopping execution...");

    runSessionOperation(
        "STOP_AUTOMATION",
        {
            sessionId: currentSession.sessionId
        }
    );
});

resetSessionButton.addEventListener("click", () => {

    runSessionOperation("RESET_SESSION");
});

chrome.storage.onChanged.addListener(
    (changes, areaName) => {

        if (
            areaName === "session" &&
            changes.client_automation_session
        ) {
            sessionAvailable = true;

            renderExecutionSession(
                changes.client_automation_session.newValue ??
                null
            );
        }
    }
);

sessionUIInitialized = true;

renderExecutionSession(null);

restoreExecutionSession();

const decisionPanel = document.getElementById("operator-decision");
async function refreshDecision() {
    try {
        const response = await chrome.runtime.sendMessage({ type: "GET_OPERATOR_DECISION" });
        renderOperatorDecision(decisionPanel, response?.decision ?? null, chrome.runtime.sendMessage.bind(chrome.runtime));
    } catch {
        renderOperatorDecision(decisionPanel, null);
    }
}
void refreshDecision();
setInterval(refreshDecision, 800);
