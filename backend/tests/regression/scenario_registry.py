from __future__ import annotations

from typing import Any
import re

def _scenario(
    scenario_id: str,
    group: str,
    trigger: str,
    expected_stage: str,
    expected_outcome: str,
    *,
    portal_message_expected: bool = False,
    notes: str | None = None,
    payload_overrides: dict[str, Any] | None = None,
    secure_input_ref: str | None = None,
) -> dict[str, Any]:
    return {
        "scenario_id": scenario_id,
        "group": group,
        "trigger": trigger,
        "expected_stage": expected_stage,
        "expected_outcome": expected_outcome,
        "portal_message_expected": portal_message_expected,
        "notes": notes,
        "payload_overrides": payload_overrides or {},
        "secure_input_ref": secure_input_ref,
    }


_SCENARIOS = [
    # A — Address and availability
    _scenario("A1", "ADDRESS", "ZIP 99901: address not found; suggestions displayed",
              "ADDRESS_VALIDATION", "ADDRESS_SELECTION_REQUIRED",
              portal_message_expected=True),
    _scenario("A2", "ADDRESS", "ZIP 99902: apartment address; unit not supplied",
              "ADDRESS_VALIDATION", "CONTINUE_WITHOUT_UNIT",
              notes="No unit prompt is expected; continue when the portal permits it."),
    _scenario("A3", "ADDRESS", "ZIP 99903: requested ProviderXX unavailable; ProviderVZ available",
              "PROVIDER_SELECTION", "PROVIDER_SELECTION_REQUIRED",
              portal_message_expected=True),
    _scenario("A4", "ADDRESS", "ZIP 99904: requested speed/term unavailable",
              "PLAN_SELECTION", "DECISION_REQUIRED",
              notes="Return available plans and resume after caller selection."),

    # P — Price and product conditions
    _scenario("P1", "PRICE_PRODUCT", "ZIP 99910: checkout price is $5 higher",
              "PRICE_CONFIRMATION", "PRICE_DIFFERENCE_REVIEW",
              portal_message_expected=True),
    _scenario("P2", "PRICE_PRODUCT", "ZIP 99911: promotion ended; no 1-YEAR PRICING plans",
              "PLAN_SELECTION", "DECISION_REQUIRED",
              portal_message_expected=True),
    _scenario("P3", "PRICE_PRODUCT", "ZIP 99912: phone service unavailable",
              "ADDON_SELECTION", "ADDON_UNAVAILABLE",
              portal_message_expected=True),
    _scenario("P4", "PRICE_PRODUCT", "ZIP 99913: TV service unavailable",
              "ADDON_SELECTION", "ADDON_UNAVAILABLE",
              portal_message_expected=True),
    _scenario("P5", "PRICE_PRODUCT", "ZIP 99914: leased gateway out of stock",
              "EQUIPMENT_SELECTION", "DECISION_REQUIRED",
              portal_message_expected=True),
    _scenario("P6", "PRICE_PRODUCT", "ZIP 99915: checkout price is $5 lower",
              "PRICE_CONFIRMATION", "PRICE_DIFFERENCE_REVIEW"),
    _scenario("P7", "PRICE_PRODUCT", "ZIP 99916: selected plan disappears after adding",
              "PLAN_SELECTION", "PLAN_UNAVAILABLE",
              portal_message_expected=True),
    _scenario("P8", "PRICE_PRODUCT", "ZIP 99917: next lower speed is preselected",
              "PLAN_VERIFICATION", "PLAN_MISMATCH",
              portal_message_expected=True),
    _scenario("P9", "PRICE_PRODUCT", "ZIP 99918: additional Broadband Service Fee of $10/month",
              "PRICE_CONFIRMATION", "ADDITIONAL_FEE_REVIEW",
              portal_message_expected=True),
    _scenario("P10", "PRICE_PRODUCT", "ZIP 99919: professional installation is $150 instead of $100",
              "INSTALLATION_SELECTION", "INSTALLATION_PRICE_DIFFERENCE",
              portal_message_expected=True),
    _scenario("P11", "PRICE_PRODUCT", "ZIP 99930: duplicate 1 Gig 1-YEAR PRICING plans at different prices",
              "PLAN_SELECTION", "DUPLICATE_PLAN_REVIEW",
              portal_message_expected=True),
    _scenario("P12", "PRICE_PRODUCT", "ZIP 99931: monthly price depends on autopay",
              "PRICE_CONFIRMATION", "AUTOPAY_PRICE_REVIEW",
              portal_message_expected=True),
    _scenario("P13", "PRICE_PRODUCT", "ZIP 99932: 1 Gig plans renamed Gigabit Connection",
              "PLAN_SELECTION", "MATCH_RENAMED_PLAN",
              notes="Match using plan attributes, not only the displayed name."),
    _scenario("P14", "PRICE_PRODUCT", "ZIP 99933: ProviderXX plans display Call for pricing",
              "PLAN_SELECTION", "MANUAL_REVIEW_REQUIRED",
              portal_message_expected=True),
    _scenario("P15", "PRICE_PRODUCT", "ZIP 99934: Monthly Total is $5 higher than line items",
              "PRICE_CONFIRMATION", "TOTAL_MISMATCH",
              portal_message_expected=True),

    # I — Installation
    _scenario("I1", "INSTALLATION", "ZIP 99920: professional installation required; self-install unavailable",
              "INSTALLATION_SELECTION", "DECISION_REQUIRED",
              portal_message_expected=True),
    _scenario("I2", "INSTALLATION", "ZIP 99921: first available installation date is 21 days away",
              "INSTALLATION_SELECTION", "INSTALLATION_DATE_REVIEW",
              portal_message_expected=True),
    _scenario("I3", "INSTALLATION", "ZIP 99922: self-install only",
              "INSTALLATION_SELECTION", "INSTALLATION_OPTION_REVIEW",
              portal_message_expected=True),

    # C — Customer and account qualification
    _scenario("C1", "CUSTOMER", "Last name Existing: existing ProviderXX customer at this address",
              "ACCOUNT_QUALIFICATION", "EXISTING_CUSTOMER",
              portal_message_expected=True,
              payload_overrides={"customer.last_name": "Existing"}),
    _scenario("C2", "CUSTOMER", "Last name Pastdue: past-due balance is shown",
              "ACCOUNT_QUALIFICATION", "PAST_DUE_BALANCE",
              portal_message_expected=True,
              payload_overrides={"customer.last_name": "Pastdue"}),
    _scenario("C3", "CUSTOMER", "Last name Mover: ProviderXX service exists at another address",
              "ACCOUNT_QUALIFICATION", "EXISTING_SERVICE_OTHER_ADDRESS",
              portal_message_expected=True,
              payload_overrides={"customer.last_name": "Mover"}),
    _scenario("C4", "CUSTOMER", "Last name Mismatch: customer name does not match account",
              "ACCOUNT_QUALIFICATION", "ACCOUNT_NAME_MISMATCH",
              portal_message_expected=True,
              payload_overrides={"customer.last_name": "Mismatch"}),
    _scenario("C5", "CUSTOMER", "Last name Holder: caller is not the account holder",
              "ACCOUNT_HOLDER_QUALIFICATION", "ACCOUNT_HOLDER_CONFIRMATION",
              portal_message_expected=True,
              payload_overrides={"customer.last_name": "Holder"}),

    # K — Credit and payment. Actual test credentials are supplied separately.
    _scenario("K1", "CREDIT_PAYMENT", "Approved credit-check test identity",
              "CREDIT_CHECK", "CREDIT_APPROVED",
              secure_input_ref="identity_approved"),
    _scenario("K2", "CREDIT_PAYMENT", "Declined credit-check test identity",
              "CREDIT_CHECK", "CREDIT_DECLINED",
              portal_message_expected=True, secure_input_ref="identity_declined"),
    _scenario("K3", "CREDIT_PAYMENT", "Credit-check identity requiring a $100 deposit",
              "CREDIT_CHECK", "DEPOSIT_REQUIRED",
              portal_message_expected=True, secure_input_ref="identity_deposit"),
    _scenario("K4", "CREDIT_PAYMENT", "Identity verification cannot be completed",
              "CREDIT_CHECK", "IDENTITY_UNVERIFIED",
              portal_message_expected=True, secure_input_ref="identity_unverified"),
    _scenario("K5", "CREDIT_PAYMENT", "Credit service unavailable on first attempt",
              "CREDIT_CHECK", "RETRY_THEN_CONTINUE",
              portal_message_expected=True, secure_input_ref="identity_service_retry"),
    _scenario("K6", "CREDIT_PAYMENT", "Date of birth indicates customer is under 18",
              "CREDIT_CHECK", "AGE_RESTRICTION",
              portal_message_expected=True, secure_input_ref="identity_underage"),
    _scenario("K7", "CREDIT_PAYMENT", "Card payment accepted",
              "PAYMENT", "PAYMENT_ACCEPTED", secure_input_ref="card_accepted"),
    _scenario("K8", "CREDIT_PAYMENT", "Card payment declined",
              "PAYMENT", "PAYMENT_DECLINED",
              portal_message_expected=True, secure_input_ref="card_declined"),
    _scenario("K9", "CREDIT_PAYMENT", "Card is expired",
              "PAYMENT", "CARD_EXPIRED",
              portal_message_expected=True, secure_input_ref="card_expired"),
    _scenario("K10", "CREDIT_PAYMENT", "Card number is reported as mistyped",
              "PAYMENT", "CARD_NUMBER_INVALID",
              portal_message_expected=True, secure_input_ref="card_mistyped"),
    _scenario("K11", "CREDIT_PAYMENT", "Incorrect security code; repeated failures can trigger K17",
              "PAYMENT", "SECURITY_CODE_INVALID",
              portal_message_expected=True, secure_input_ref="card_wrong_security_code"),
    _scenario("K12", "CREDIT_PAYMENT", "Card expiry date is in the past",
              "PAYMENT", "CARD_EXPIRY_INVALID",
              portal_message_expected=True, secure_input_ref="card_past_expiry"),
    _scenario("K13", "CREDIT_PAYMENT", "Billing ZIP does not match",
              "PAYMENT", "BILLING_ZIP_MISMATCH",
              portal_message_expected=True, secure_input_ref="card_billing_zip_mismatch"),
    _scenario("K14", "CREDIT_PAYMENT", "Billing street does not match",
              "PAYMENT", "BILLING_STREET_MISMATCH",
              portal_message_expected=True, secure_input_ref="card_billing_street_mismatch"),
    _scenario("K15", "CREDIT_PAYMENT", "Unsupported card type",
              "PAYMENT", "CARD_TYPE_UNSUPPORTED",
              portal_message_expected=True, secure_input_ref="card_unsupported"),
    _scenario("K16", "CREDIT_PAYMENT", "Cardholder name is missing",
              "PAYMENT", "CARDHOLDER_NAME_REQUIRED",
              portal_message_expected=True, secure_input_ref="card_missing_name"),
    _scenario("K17", "CREDIT_PAYMENT", "Payment is locked after three failed attempts",
              "PAYMENT", "PAYMENT_LOCKED",
              portal_message_expected=True, secure_input_ref="card_locked"),
    _scenario("K18", "CREDIT_PAYMENT", "Payment service returns a transient error on first attempt",
              "PAYMENT", "RETRY_THEN_CONTINUE",
              portal_message_expected=True, secure_input_ref="card_transient_error"),
    _scenario("K19", "CREDIT_PAYMENT", "Payment service remains unavailable",
              "PAYMENT", "PAYMENT_SERVICE_UNAVAILABLE",
              portal_message_expected=True, secure_input_ref="card_service_down"),
    _scenario("K20", "CREDIT_PAYMENT", "Payment takes approximately 60 seconds then succeeds",
              "PAYMENT", "PAYMENT_ACCEPTED_AFTER_DELAY",
              secure_input_ref="card_delayed_success"),
    _scenario("K21", "CREDIT_PAYMENT", "Insufficient funds",
              "PAYMENT", "INSUFFICIENT_FUNDS",
              portal_message_expected=True, secure_input_ref="card_insufficient_funds"),

    # T — Portal and technical conditions
    _scenario("T1", "PORTAL_TECHNICAL", "First name Slowframe: checkout frame loads after 25 seconds",
              "CHECKOUT_FRAME", "RETRY_OR_WAIT",
              payload_overrides={"customer.first_name": "Slowframe"}),
    _scenario("T2", "PORTAL_TECHNICAL", "First name Frameerror: checkout frame fails first load; retry works",
              "CHECKOUT_FRAME", "RETRY_THEN_CONTINUE",
              portal_message_expected=True,
              payload_overrides={"customer.first_name": "Frameerror"}),
    _scenario("T3", "PORTAL_TECHNICAL", "First name Expired: session expires once; OK reloads and resumes",
              "SESSION_RECOVERY", "SESSION_RECOVERED",
              portal_message_expected=True,
              payload_overrides={"customer.first_name": "Expired"}),
    _scenario("T4", "PORTAL_TECHNICAL", "First name Popup: unexpected promotion popup",
              "POPUP_HANDLING", "POPUP_DISMISSED_OR_REVIEWED",
              portal_message_expected=True,
              payload_overrides={"customer.first_name": "Popup"}),
    _scenario("T5", "PORTAL_TECHNICAL", "First name Layoutb: changed layout, labels and field IDs",
              "ACCOUNT_HOLDER_QUALIFICATION", "LAYOUT_CHANGE_HANDLED",
              payload_overrides={"customer.first_name": "Layoutb"}),
    _scenario("T6", "PORTAL_TECHNICAL", "First name Script: extra mandatory statement with Read box",
              "DISCLOSURES", "DECISION_REQUIRED",
              portal_message_expected=True,
              payload_overrides={"customer.first_name": "Script"}),
    _scenario("T7", "PORTAL_TECHNICAL", "First name Maintenance: portal maintenance",
              "PORTAL_ACCESS", "MANUAL_REVIEW_REQUIRED",
              portal_message_expected=True,
              payload_overrides={"customer.first_name": "Maintenance"}),

    # S — Post-submission
    _scenario("S1", "POST_SUBMISSION", "First name Placefail: Place Order fails",
              "PLACE_ORDER", "ORDER_NOT_PLACED",
              portal_message_expected=True,
              payload_overrides={"customer.first_name": "Placefail"}),
    _scenario("S2", "POST_SUBMISSION", "First name Noconfirm: Provider order ID missing on Close Call",
              "ORDER_CONFIRMATION", "CONFIRMATION_ID_MISSING",
              portal_message_expected=True,
              payload_overrides={"customer.first_name": "Noconfirm"}),
    _scenario("S3", "POST_SUBMISSION", "First name Slowsubmit: submission completes after approximately 90 seconds",
              "ORDER_SUBMISSION", "ORDER_PLACED_AFTER_DELAY",
              payload_overrides={"customer.first_name": "Slowsubmit"}),
    _scenario("S4", "POST_SUBMISSION", "First name Doubleclick: second Submit Order within 10 seconds is reported",
              "ORDER_SUBMISSION", "DUPLICATE_SUBMISSION_PROTECTION",
              portal_message_expected=True,
              payload_overrides={"customer.first_name": "Doubleclick"}),
    _scenario("S5", "POST_SUBMISSION", "First name Different: Close Call reports a different speed",
              "ORDER_CONFIRMATION", "ORDER_DETAILS_MISMATCH",
              portal_message_expected=True,
              payload_overrides={"customer.first_name": "Different"}),
]

# Apply ZIP-code triggers as actual service-address overrides.
for scenario in _SCENARIOS:
    zip_match = re.search(r"\bZIP\s+(\d{5})\b", scenario["trigger"])

    if zip_match:
        scenario["payload_overrides"]["service_address.zip_code"] = (
            zip_match.group(1)
        )

# A2 specifically tests an apartment address without a supplied unit.
SCENARIO_REGISTRY_A2 = next(
    scenario for scenario in _SCENARIOS
    if scenario["scenario_id"] == "A2"
)
SCENARIO_REGISTRY_A2["payload_overrides"].update({
    "service_address.unit_type": None,
    "service_address.unit_number": None,
})

SCENARIO_REGISTRY: dict[str, dict[str, Any]] = {
    scenario["scenario_id"]: scenario
    for scenario in _SCENARIOS
}


def get_scenario(scenario_id: str) -> dict[str, Any]:
    """Return one scenario definition or raise a clear error."""
    try:
        return SCENARIO_REGISTRY[scenario_id.upper()]
    except KeyError as exc:
        raise ValueError(f"Unknown regression scenario: {scenario_id}") from exc


def get_scenarios_by_group(group: str) -> list[dict[str, Any]]:
    """Return all scenarios belonging to a group."""
    normalized_group = group.upper()
    return [
        scenario
        for scenario in SCENARIO_REGISTRY.values()
        if scenario["group"] == normalized_group
    ]


def list_scenario_ids() -> list[str]:
    """Return all registered scenario IDs in registry order."""
    return list(SCENARIO_REGISTRY.keys())