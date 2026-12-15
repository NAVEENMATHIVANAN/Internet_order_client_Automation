// Public simulator vectors only; no account credentials or real identity.
export const identity = { ssn: "000-12-3456", dob: "01/01/1980" };
export const card = {
    card_type: "Visa", card_number: "4" + "1".repeat(15), cardholder_name: "Synthetic Customer",
    cvv: "123", expiry_month: "12", expiry_year: String(new Date().getFullYear() + 3)
};

export function syntheticOrder(ezEnroll = true) {
    return {
        order_id: "SYNTHETIC", execution_mode: "CLIENT_SIDE", ready_for_automation: true,
        status: "PENDING", automation_status: "PENDING",
        customer: { first_name: "Synthetic", last_name: "Customer" },
        service_address: { zip_code: "10001", address_line_1: "350 5th Avenue", city: "New York", state: "NY",
            dwelling_type: "APARTMENT", ownership: "RENT", moving_status: false },
        lead_id: "SYNTHETIC", customer_type: "NEW", provider: "ProviderXX", internet_speed_mbps: 300, pricing_term: "1_YEAR",
        checkout: { video_service: false, phone_service: false, equipment_type: "LEASED_GATEWAY",
            broadband_label_choice: "REQUESTED", broadband_label_acknowledged: true,
            speaking_to_account_holder: true, phone: "2025550147", email: "synthetic@example.com",
            existing_provider_customer: false, ez_enroll: ezEnroll, autopay_paperless_discount: true,
            account_disclosure_acknowledged: true, ez_enroll_disclosure_acknowledged: true,
            autopay_paperless_disclosure_acknowledged: true, mailing_same_as_service: true, shipping_same_as_service: true,
            credit_card_billing_same_as_service: true,
            installation: { installation_type: "STANDARD_SHIPPING", installation_disclosure_acknowledged: true } }
    };
}

if (process.argv[1] && new URL(import.meta.url).pathname.endsWith("/synthetic-order.mjs") &&
    process.argv.includes("--print-order")) {
    console.log(JSON.stringify(syntheticOrder(!process.argv.includes("--non-ez")), null, 2));
}
