
const API_BASE_URL = "http://127.0.0.1:8000";

export async function getSecurePublicKey() {
    const response = await fetch(`${API_BASE_URL}/api/secure-data/public-key`, {
        cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error("The API RSA public key is unavailable.");
    return response.text();
}

export async function redeemSimulatorInput(orderId, purpose, { token, envelope }, signal) {
    const response = await fetch(`${API_BASE_URL}/api/client-automation/orders/${encodeURIComponent(orderId)}/simulator-input/${purpose}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.trim()}` },
        body: JSON.stringify({ synthetic_authorized: true, ...envelope }),
        cache: "no-store", credentials: "omit", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
    });
    if (!response.ok) {
    console.warn(
        "[Secure Redemption] API rejected request.",
        "Purpose:", purpose,
        "HTTP status:", response.status
    );

    return null;
}

console.info(
    "[Secure Redemption] API request successful.",
    "Purpose:", purpose
);

return response.json();
}

export async function checkBackendHealth() {
    const controller = new AbortController();

    const timeout = setTimeout(() => {
        controller.abort();
    }, 5000);

    try {
        const response = await fetch(`${API_BASE_URL}/health`, {
            method: "GET",
            headers: {
                "Accept": "application/json"
            },
            signal: controller.signal,
            cache: "no-store",
            credentials: "omit",
            redirect: "error"
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();

        if (data.status !== "healthy") {
            throw new Error("Unexpected backend response");
        }

        return {
            success: true,
            status: "connected",
            message: "Backend connection successful"
        };

    } catch (error) {
        return {
            success: false,
            status: "disconnected",
            message: error.name === "AbortError"
                ? "Backend connection timed out"
                : "Unable to connect to backend"
        };

    } finally {
        clearTimeout(timeout);
    }
}

export async function getClientOrder(orderId, token, includeCheckout = false) {
    if (!orderId?.trim() || !token?.trim()) {
        return {
            success: false,
            message: "Order ID and authentication token are required."
        };
    }

    const controller = new AbortController();

    const timeout = setTimeout(() => {
        controller.abort();
    }, 10000);

    try {
        const response = await fetch(
            `${API_BASE_URL}/api/client-automation/orders/${encodeURIComponent(orderId.trim())}${includeCheckout ? "?include_checkout=true" : ""}`,
            {
                method: "GET",
                headers: {
                    "Accept": "application/json",
                    "Authorization": `Bearer ${token.trim()}`
                },
                signal: controller.signal,
                cache: "no-store",
                credentials: "omit",
                redirect: "error"
            }
        );

        if (response.status === 401) {
            return {
                success: false,
                message: "Authentication failed."
            };
        }

        if (response.status === 404) {
            return {
                success: false,
                message: "Order not found."
            };
        }

        if (!response.ok) {
            return {
                success: false,
                message: `Backend returned HTTP ${response.status}.`
            };
        }

        const payload = await response.json();
        return {
            success: true,
            order: payload
        };

    } catch (error) {
        return {
            success: false,
            message: error.name === "AbortError"
                ? "Order retrieval timed out."
                : "Unable to retrieve order."
        };

    } finally {
        clearTimeout(timeout);
    }
}
