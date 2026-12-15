import { getSecurePublicKey } from "../api.js";

export function checkoutRequirements(checkout) {
    return checkout?.installation && typeof checkout.ez_enroll === "boolean"
        ? { ezEnroll: checkout.ez_enroll, billingSupported: checkout.credit_card_billing_same_as_service !== false } : null;
}

export function secureFields(requirements, optionalCard) {
    return {
        identity: Boolean(requirements && !requirements.ezEnroll),
        card: Boolean(requirements && (requirements.ezEnroll || optionalCard))
    };
}

function normalizeSyntheticDob(value) {
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (iso) return `${iso[2]}/${iso[3]}/${iso[1]}`;
    const compact = /^(\d{2})(\d{2})(\d{4})$/.exec(value);
    if (compact) return `${compact[1]}/${compact[2]}/${compact[3]}`;
    const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
    if (slash) return `${slash[1].padStart(2, "0")}/${slash[2].padStart(2, "0")}/${slash[3]}`;
    return value;
}

export function readSecureForm(form, requirements, orderId) {
    if (!requirements) throw new Error("Retrieve and prepare an order with checkout and installation configured.");
    const values = {};
    const missing = [];
    const invalid = [];
    let collected = false;
    const { identity, card } = secureFields(requirements, form.elements.optional_card.checked);
    const take = (name, label, normalize, valid) => {
        const raw = form.elements[name].value.trim();
        const value = normalize(raw);
        if (!raw) missing.push(label);
        else if (!valid(value)) invalid.push(label);
        else values[name] = value;
    };
    const unchanged = value => value;
    try {
        if (identity) {
            take("ssn", "synthetic SSN", value => value.replace(/\s+/g, "").replace(/^(\d{3})(\d{2})(\d{4})$/, "$1-$2-$3"),
                value => /^000-\d{2}-\d{4}$/.test(value));
            take("dob", "synthetic DOB (MM/DD/YYYY)", normalizeSyntheticDob, value => value === "01/01/1980");
        }
        if (card) {
            if (!requirements.billingSupported) throw new Error("Separate billing addresses require manual review.");
            if (!form.elements.billing_same.checked) missing.push("billing address confirmation");
            values.card_type = "Visa";
            take("cardholder_name", "test cardholder", unchanged, value => value === "Synthetic Customer");
            take("card_number", "Visa test card number", value => value.replace(/[\s-]/g, ""), value => value === "4" + "1".repeat(15));
            take("expiry_month", "expiry month", value => value.padStart(2, "0"), value => /^(?:0[1-9]|1[0-2])$/.test(value));
            take("expiry_year", "expiry year", unchanged, value => /^\d{4}$/.test(value));
            const now = new Date();
            if (values.expiry_month && values.expiry_year &&
                Number(values.expiry_year + values.expiry_month) < now.getFullYear() * 100 + now.getMonth() + 1) invalid.push("card expiry");
            take("cvv", "test CVV", unchanged, value => value === "123");
        }
        if (missing.length || invalid.length) throw new Error([
            missing.length && `Missing: ${missing.join(", ")}.`,
            invalid.length && `Invalid synthetic input: ${invalid.join(", ")}.`
        ].filter(Boolean).join(" "));
        collected = true;
        return { orderId, identity, card, values };
    } finally {
        for (const input of form.querySelectorAll('input:not([type="checkbox"])')) input.value = "";
        form.elements.billing_same.checked = false;
        if (!collected) for (const key of Object.keys(values)) delete values[key];
    }
}

export async function encryptSecureForm({ orderId, identity, card, values }, fetchKey = getSecurePublicKey) {
    try {
        const pem = await fetchKey();
        const match = /^-----BEGIN PUBLIC KEY-----\s+([A-Za-z0-9+/=\s]+)-----END PUBLIC KEY-----\s*$/.exec(pem.trim());
        if (!match) throw new Error("The API returned an invalid RSA public key.");
        const key = await crypto.subtle.importKey("spki", Uint8Array.from(atob(match[1].replace(/\s/g, "")), char => char.charCodeAt(0)),
            { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
        const encrypt = async name => {
            const plaintext = new TextEncoder().encode(values[name]);
            delete values[name];
            try {
                const ciphertext = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, plaintext);
                return btoa(String.fromCharCode(...new Uint8Array(ciphertext)));
            } finally {
                plaintext.fill(0);
            }
        };
        const result = { order_id: orderId };
        if (identity) result.encrypted_identity = { encrypted_ssn: await encrypt("ssn"), encrypted_dob: await encrypt("dob") };
        if (card) {
            result.billing_same_as_service = true;
            result.encrypted_payment = {};
            for (const key of ["card_type", "cardholder_name", "card_number", "expiry_month", "expiry_year"]) {
                result.encrypted_payment[`encrypted_${key}`] = await encrypt(key);
            }
            result.encrypted_cvv = await encrypt("cvv");
        }
        return result;
    } finally {
        for (const name of Object.keys(values)) delete values[name];
    }
}
