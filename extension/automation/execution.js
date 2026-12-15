
import { getClientOrder } from "../api.js";
import { checkoutRequirements } from "./secure-form.js";

import {
    connectToActivePortal
} from "./portal.js";

import {
    getSession,
    createSession
} from "./session.js";

let bindingInProgress = false;

export async function bindExecutionSession(
    orderId,
    token
) {
    if (bindingInProgress) {
        return {
            success: false,
            message: "Session initialization in progress."
        };
    }

    bindingInProgress = true;

    try {
        if (
            typeof orderId !== "string" ||
            typeof token !== "string" ||
            !orderId.trim() ||
            !token.trim()
        ) {
            throw new Error(
                "Order ID and authentication token are required."
            );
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

        const result = await getClientOrder(
            orderId,
            token,
            true
        );

        if (!result.success) return result;

        const order = result.order;

        if (
            !order ||
            order.order_id !== orderId.trim() ||
            order.execution_mode !== "CLIENT_SIDE" ||
            order.ready_for_automation !== true
        ) {
            throw new Error(
                "Order is not eligible for automation."
            );
        }

        const portal = await connectToActivePortal();

        if (!portal.success) return portal;

        if (portal.running) {
            throw new Error(
                "The simulator already has an active engine. Refresh it before preparing."
            );
        }

        const session = await createSession(
            order.order_id,
            portal.tabId,
            portal.documentId,
            checkoutRequirements(order.checkout)
        );

        return {
            success: true,
            session,
            message: "Execution session initialized successfully."
        };

    } catch (error) {
        return {
            success: false,
            message: error.message
        };

    } finally {
        bindingInProgress = false;
    }
}
