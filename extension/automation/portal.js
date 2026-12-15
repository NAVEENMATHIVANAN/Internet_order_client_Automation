
const PORTAL_ORIGIN =
    "https://lemon-forest-0915c3c1e.6.azurestaticapps.net";

const ENGINE_VERSION = "0.6.0";
const PORTAL_PROTOCOL = 3;
const READY_TIMEOUT = 2500;
const readiness = new Map();
const injections = new Map();

export function isSupportedPortal(url) {
    try {
        const parsed = new URL(url);

        return (
            parsed.origin === PORTAL_ORIGIN &&
            (
                parsed.pathname === "/allconnect" ||
                parsed.pathname.startsWith("/allconnect/")
            )
        );

    } catch {
        return false;
    }
}

async function supportedTab(tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error("Simulator tab is unavailable.");
    if (!isSupportedPortal(tab.url)) {
        throw new Error("Unsupported simulator tab.");
    }
    return tab;
}

function within(promise, deadline, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), Math.max(0, deadline - Date.now()));
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function pingPortal(tabId, deadline, request = {}, target = { frameId: 0 }) {
    let response;
    try {
        response = await within(chrome.tabs.sendMessage(tabId, { type: "PING_PORTAL", ...request }, target),
            deadline, "Simulator listener did not answer in time.");
    } catch (error) {
        if (/receiving end does not exist/i.test(error.message)) {
            throw new Error("Simulator has no content script receiver.", { cause: "MISSING_RECEIVER" });
        }
        if (/context invalidated/i.test(error.message)) {
            throw new Error("Extension context is stale. Reload the simulator tab.");
        }
        if (error.message === "Simulator listener did not answer in time.") throw error;
        throw new Error("Simulator message channel closed before initialization completed.");
    }
    if (response?.code === "RUNNER_VERSION_MISMATCH") throw new Error("Simulator runner version mismatch. Reload the simulator tab.");
    if (response?.code === "STAGE_PROBE_FAILED") throw new Error("Simulator stage module failed to load or initialize.");
    if (response?.code === "DOCUMENT_CHANGED") throw new Error("Simulator document changed during the stage check.");
    if (!response?.success || response.portal !== "TELLCOM" ||
        response.executionMode !== "CLIENT_SIDE" ||
        response.engineVersion !== ENGINE_VERSION ||
        response.protocolVersion !== PORTAL_PROTOCOL) {
        throw new Error("Simulator listener protocol mismatch. Reload the simulator tab.");
    }
    if (typeof response.documentId !== "string" ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(response.documentId)) {
        throw new Error("Simulator listener returned an invalid document identity.");
    }
    const tab = await within(supportedTab(tabId), deadline, "Simulator tab validation timed out.");
    if (response.url !== tab.url || (request.documentId && request.documentId !== response.documentId)) {
        throw new Error("Simulator document changed during initialization.");
    }
    if (!response.ready) throw new Error("Simulator document is still loading.", { cause: "DOCUMENT_LOADING" });
    return { ...response, tabId };
}

function injectPortal(tabId) {
    if (!injections.has(tabId)) {
        const injection = chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            files: ["content.js"]
        }).catch(error => {
            if (/cannot access|permission|host access/i.test(error.message)) {
                throw new Error("Chrome denied simulator script injection. Check extension site access.");
            }
            if (/frame.*removed|no frame|no tab|document.*unloaded/i.test(error.message)) {
                throw new Error("Simulator document disappeared during script injection.");
            }
            throw new Error("Chrome could not execute the simulator content script.");
        }).finally(() => injections.delete(tabId));
        injections.set(tabId, injection);
    }
    return injections.get(tabId);
}

export function ensurePortalReady(tabId) {
    if (readiness.has(tabId)) return readiness.get(tabId);
    const attempt = (async () => {
        const deadline = Date.now() + READY_TIMEOUT;
        const initial = await within(supportedTab(tabId), deadline, "Simulator tab validation timed out.");
        let target = { frameId: 0 };
        let injected = false;
        while (true) {
            try {
                const portal = await pingPortal(tabId, deadline, {}, target);
                return { ...portal, injectedBrowserDocument: target.documentId };
            } catch (error) {
                if (error.cause === "MISSING_RECEIVER" && !injected) {
                    const current = await within(supportedTab(tabId), deadline, "Simulator tab validation timed out.");
                    if (current.url !== initial.url) throw new Error("Simulator navigated before script injection.");
                    if (current.status === "loading") {
                        if (Date.now() >= deadline) throw new Error("Simulator document did not become ready.");
                        await new Promise(resolve => setTimeout(resolve, 50));
                        continue;
                    }
                    const results = await within(injectPortal(tabId), deadline, "Simulator script injection timed out.");
                    const main = results.find(result => result.frameId === 0);
                    if (!main?.documentId) throw new Error("Chrome did not confirm simulator main-frame injection.");
                    target = { documentId: main.documentId };
                    injected = true;
                } else if (!["MISSING_RECEIVER", "DOCUMENT_LOADING"].includes(error.cause)) {
                    throw error;
                }
                if (Date.now() >= deadline) {
                    throw new Error(injected
                        ? "Simulator content script did not initialize after injection."
                        : "Simulator document did not become ready.");
                }
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
    })().finally(() => readiness.delete(tabId));
    readiness.set(tabId, attempt);
    return attempt;
}

export async function inspectPortal(tabId, probeStage = false, recover = false) {
    const deadline = Date.now() + READY_TIMEOUT;
    const portal = recover ? await ensurePortalReady(tabId) :
        await within(supportedTab(tabId), deadline, "Simulator tab validation timed out.")
            .then(() => pingPortal(tabId, deadline));
    if (!probeStage) return portal;
    const target = portal.injectedBrowserDocument ? { documentId: portal.injectedBrowserDocument } : undefined;
    const stage = await pingPortal(tabId, Date.now() + READY_TIMEOUT,
        { probeStage: true, documentId: portal.documentId }, target);
    return { ...stage, injectedBrowserDocument: portal.injectedBrowserDocument };
}

export async function connectToActivePortal() {
    try {
        const tabs = await chrome.tabs.query({
            active: true,
            currentWindow: true
        });

        const tab = tabs[0];

        if (!tab || !Number.isInteger(tab.id)) {
            throw new Error("No active browser tab found.");
        }

        const portal = await ensurePortalReady(tab.id);

        const currentTab = await chrome.tabs.get(tab.id);

        if (
            !currentTab.active ||
            currentTab.url !== portal.url
        ) {
            throw new Error("Active portal changed.");
        }

        return {
            ...portal,
            success: true,
            message: "Client-side portal engine connected."
        };

    } catch (error) {
        return {
            success: false,
            message: `Portal connection failed: ${error.message}`
        };
    }
}

export async function validateBoundPortal(session) {

    const portal = await inspectPortal(session.tabId);

    if (portal.documentId !== session.documentId) {
        throw new Error(
            "Simulator page changed. Prepare a new session."
        );
    }

    return portal;
}

export async function sendExecutionCommand(
    session,
    type,
    data = undefined,
    resumeStage = undefined
) {
    return chrome.tabs.sendMessage(
        session.tabId,
        {
            type,
            sessionId: session.sessionId,
            documentId: session.documentId,
            ...(data === undefined ? {} : { data }),
            ...(resumeStage === undefined ? {} : { resumeStage })
        },
        {
            frameId: 0
        }
    );
}
