const IDENTITY = ["encrypted_ssn", "encrypted_dob"];
const CARD = ["encrypted_card_type", "encrypted_card_number", "encrypted_cardholder_name",
    "encrypted_expiry_month", "encrypted_expiry_year"];
export const SECURE_INPUT_TTL = 20 * 60 * 1000;
const ciphertext = value => typeof value === "string" && value.length >= 128 && value.length <= 2000 &&
    value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);

export function validateSecureInput(input, orderId, checkout) {
    if (!checkout || typeof checkout.ez_enroll !== "boolean" || !checkout.installation) {
        throw new Error("Synthetic execution requires checkout, installation, and an explicit EZ-Enroll setting.");
    }
    if (input != null && (typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(key => !["order_id", "encrypted_identity", "encrypted_payment", "encrypted_cvv",
            "billing_same_as_service"].includes(key)))) {
        throw new Error("Invalid encrypted simulator input structure.");
    }
    const missing = [];
    const invalid = [];
    const fields = (key, keys, required) => {
        const supplied = input?.[key];
        if (supplied != null && (typeof supplied !== "object" || Array.isArray(supplied) ||
            Object.keys(supplied).some(field => !keys.includes(field)))) {
            invalid.push(key);
            return;
        }
        if (required || supplied != null) {
            for (const field of keys) {
                if (!supplied?.[field]) missing.push(key + "." + field);
                else if (!ciphertext(supplied[field])) invalid.push(key + "." + field);
            }
        }
        return supplied;
    };
    if (!input?.order_id) missing.push("order_id");
    else if (input.order_id !== orderId) throw new Error("Encrypted inputs belong to a different order.");
    if (checkout.ez_enroll && input?.encrypted_identity != null) {
        throw new Error("EZ-Enroll does not accept encrypted identity.");
    }
    const credit = fields("encrypted_identity", IDENTITY, !checkout.ez_enroll);
    const needsCard = checkout.ez_enroll || input?.encrypted_payment != null || input?.encrypted_cvv != null;
    const payment = fields("encrypted_payment", CARD, needsCard);
    if (needsCard && !input?.encrypted_cvv) missing.push("encrypted_cvv");
    else if (needsCard && !ciphertext(input.encrypted_cvv)) invalid.push("encrypted_cvv");
    if (needsCard && (checkout.credit_card_billing_same_as_service === false || input?.billing_same_as_service === false)) {
        throw new Error("Separate billing addresses require manual review.");
    }
    if (missing.length || invalid.length) {
        throw new Error([
            missing.length && `Missing: ${missing.join(", ")}.`,
            invalid.length && `Invalid RSA ciphertext: ${invalid.join(", ")}.`
        ].filter(Boolean).join(" "));
    }
    return {
        ...(credit ? { credit: { encrypted_identity: { ...credit } } } : {}),
        ...(payment ? { payment: { encrypted_payment: { ...payment }, encrypted_cvv: input.encrypted_cvv } } : {})
    };
}

export function createSecureInputVault(envelopes, token, ttl = SECURE_INPUT_TTL) {
    let authorization = token;
    const expires = Date.now() + ttl;
    const controller = new AbortController();
    const timer = setTimeout(clear, ttl);
    function clear() {
        clearTimeout(timer);
        for (const key of Object.keys(envelopes)) delete envelopes[key];
        authorization = null;
        controller.abort();
    }
    return {
        expiresAt: expires,
        signal: controller.signal,
        take(purpose) {
            if (Date.now() >= expires) clear();
            if (!Object.hasOwn(envelopes, purpose) || !authorization) return null;
            const request = { envelope: envelopes[purpose], token: authorization };
            delete envelopes[purpose];
            if (!Object.keys(envelopes).length) authorization = null;
            return request;
        },
        clear
    };
}
