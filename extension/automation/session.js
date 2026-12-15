
const SESSION_KEY = "client_automation_session";

export const SESSION_STATUS = Object.freeze({
    IDLE: "IDLE",
    READY: "READY",
    RUNNING: "RUNNING",
    STOPPED: "STOPPED",
    COMPLETED: "COMPLETED",
    FAILED: "FAILED"
});

const ALLOWED_TRANSITIONS = {
    READY: ["RUNNING", "STOPPED", "FAILED"],
    RUNNING: ["RUNNING", "STOPPED", "COMPLETED", "FAILED"],
    STOPPED: ["RUNNING"],
    COMPLETED: [],
    FAILED: []
};

let operationQueue = Promise.resolve();

function serialize(operation) {
    const result = operationQueue.then(operation);

    operationQueue = result.catch(() => {});

    return result;
}

export async function getSession() {
    const result = await chrome.storage.session.get(
        SESSION_KEY
    );

    return result[SESSION_KEY] ?? null;
}

async function saveSession(session) {
    await chrome.storage.session.set({
        [SESSION_KEY]: session
    });

    return session;
}

export function createSession(
    orderId,
    tabId,
    documentId,
    requirements = null
) {
    return serialize(async () => {

        if (
            typeof orderId !== "string" ||
            !orderId.trim()
        ) {
            throw new Error("Invalid order ID.");
        }

        if (!Number.isInteger(tabId) || tabId < 0) {
            throw new Error("Invalid tab ID.");
        }

        if (
            typeof documentId !== "string" ||
            !documentId
        ) {
            throw new Error("Invalid portal document.");
        }

        const existing = await getSession();

        if (
            existing &&
            ["READY", "RUNNING"].includes(existing.status)
        ) {
            throw new Error(
                "An active session already exists."
            );
        }

        const now = new Date().toISOString();

        return saveSession({
            sessionId: crypto.randomUUID(),
            orderId: orderId.trim(),
            tabId,
            documentId,
            requirements,
            status: SESSION_STATUS.READY,
            currentStep: "INITIALIZED",
            executionMode: "CLIENT_SIDE",
            createdAt: now,
            updatedAt: now,
            error: null
        });
    });
}

export function transitionSession(
    sessionId,
    nextStatus,
    currentStep,
    error = null,
    recordActivity = false,
    documentId = undefined,
    portalOrderId = undefined
) {
    return serialize(async () => {

        const session = await getSession();

        if (!session || session.sessionId !== sessionId) {
            throw new Error("Session no longer exists.");
        }

        const allowed =
            ALLOWED_TRANSITIONS[session.status] || [];

        if (!allowed.includes(nextStatus) ||
            (session.status === SESSION_STATUS.STOPPED &&
                !["CHECKOUT_ENTRY", "ACCOUNT_HOLDER_VERIFIED"].includes(session.currentStep))) {
            throw new Error(
                `Invalid transition: ${session.status} to ${nextStatus}`
            );
        }

        return saveSession({
            ...session,
            ...(portalOrderId ? { portalOrderId } : {}),
            documentId: documentId ?? session.documentId,
            status: nextStatus,
            currentStep,
            error,
            activity: recordActivity
                ? [...(session.activity ?? []), { currentStep, error }]
                : session.activity ?? [],
            updatedAt: new Date().toISOString()
        });
    });
}

export function clearSession() {
    return serialize(async () => {

        const session = await getSession();

        if (
            session &&
            ["READY", "RUNNING"].includes(session.status)
        ) {
            throw new Error(
                "Stop the active session before resetting."
            );
        }

        await chrome.storage.session.remove(
            SESSION_KEY
        );
    });
}
