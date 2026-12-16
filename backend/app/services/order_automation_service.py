import json
import re
from datetime import date, datetime

from app.services.rsa_encryption_service import decrypt_with_private_key
from app.services.browser_service import BrowserService
from app.services.address_session_manager import AutomationCancelled


class PaymentValidationError(ValueError):
    """Sanitized payment validation failure safe for API/event consumers."""

    def __init__(self, code: str, message: str):
        self.code = code
        super().__init__(f"{code}: {message}")


def validate_identity(ssn: str, dob: str) -> None:
    if not re.fullmatch(r"\d{3}-\d{2}-\d{4}", ssn):
        raise ValueError("Invalid identity details.")
    try:
        birth_date = datetime.strptime(dob, "%m/%d/%Y").date()
    except ValueError:
        raise ValueError("Invalid identity details.")
    if birth_date >= date.today():
        raise ValueError("Invalid identity details.")


def decrypt_and_validate_payment(encrypted_payment: dict, encrypted_cvv: str):
    required = {
        "encrypted_card_type", "encrypted_card_number",
        "encrypted_cardholder_name", "encrypted_expiry_month",
        "encrypted_expiry_year",
    }
    if not isinstance(encrypted_payment, dict):
        raise PaymentValidationError(
            "INVALID_ENCRYPTED_PAYMENT_FORMAT",
            "Encrypted payment payload must be an object.",
        )
    if set(encrypted_payment) != required:
        raise PaymentValidationError(
            "INVALID_PAYMENT_FIELD_STRUCTURE",
            "Encrypted payment fields are incomplete or unexpected.",
        )
    if not isinstance(encrypted_cvv, str) or not encrypted_cvv:
        raise PaymentValidationError(
            "INVALID_ENCRYPTED_PAYMENT_FORMAT",
            "Encrypted security code payload is invalid.",
        )
    if any(
        not isinstance(value, str) or not value
        for value in encrypted_payment.values()
    ):
        raise PaymentValidationError(
            "INVALID_ENCRYPTED_PAYMENT_FORMAT",
            "Encrypted payment fields must be non-empty strings.",
        )

    try:
        payment_data = {
            "card_type": decrypt_with_private_key(encrypted_payment["encrypted_card_type"]),
            "card_number": decrypt_with_private_key(encrypted_payment["encrypted_card_number"]),
            "cardholder_name": decrypt_with_private_key(encrypted_payment["encrypted_cardholder_name"]),
            "expiry_month": decrypt_with_private_key(encrypted_payment["encrypted_expiry_month"]),
            "expiry_year": decrypt_with_private_key(encrypted_payment["encrypted_expiry_year"]),
        }
        cvv = decrypt_with_private_key(encrypted_cvv)
    except Exception:
        raise PaymentValidationError(
            "RSA_DECRYPTION_FAILED",
            "Encrypted payment values could not be decrypted.",
        ) from None

    try:
        allowed = {"Visa", "MasterCard", "American Express", "Discover"}
        if payment_data["card_type"] not in allowed:
            raise PaymentValidationError(
                "INVALID_PAYMENT_FIELD_STRUCTURE",
                "Card type is not supported.",
            )
        number = re.sub(r"[\s-]", "", payment_data["card_number"])
        if not number.isdigit() or not 12 <= len(number) <= 19:
            raise PaymentValidationError(
                "INVALID_PAYMENT_FIELD_STRUCTURE",
                "Card number format is invalid.",
            )
        payment_data["card_number"] = number
        if not payment_data["cardholder_name"].strip():
            raise PaymentValidationError(
                "INVALID_PAYMENT_FIELD_STRUCTURE",
                "Cardholder name is required.",
            )
        month = payment_data["expiry_month"]
        if not month.isdigit() or not 1 <= int(month) <= 12 or not re.fullmatch(
            r"\d{4}", payment_data["expiry_year"]
        ):
            raise PaymentValidationError(
                "INVALID_EXPIRY_FORMAT",
                "Payment expiry must use a valid month and four-digit year.",
            )
        if not cvv.isdigit() or len(cvv) not in (3, 4):
            raise PaymentValidationError(
                "INVALID_PAYMENT_FIELD_STRUCTURE",
                "Security code format is invalid.",
            )
        return payment_data, cvv
    except PaymentValidationError:
        raise
    except Exception:
        raise PaymentValidationError(
            "INVALID_PAYMENT_FIELD_STRUCTURE",
            "Payment fields could not be validated.",
        ) from None




def execute_order_automation(
    db,
    order,
    run_request,
    address_selection_callback=None,
    provider_selection_callback=None,
    provider_acknowledgement_callback=None,
    decision_callback=None,
    event_callback=None,
    pause_callback=None,
) -> dict:
    identity_data = None
    payment_data = None
    ssn = dob = cvv = None

    try:
        if not run_request.synthetic_authorized:
            raise ValueError("Synthetic workflow authorization is required.")
        ez_enroll = bool(
            (order.qualification or {}).get("ez_enroll", False)
        )

        if ez_enroll:
            if run_request.encrypted_identity is not None:
                raise ValueError(
                    "Identity details are not accepted for EZ-Enroll."
                )

            if (
                run_request.encrypted_payment is None
                or not run_request.encrypted_cvv
            ):
                raise PaymentValidationError(
                    "MISSING_ENCRYPTED_PAYMENT_PAYLOAD",
                    "Encrypted payment details and security code are required.",
                )

            qualification = order.qualification or {}
            disclosures = order.disclosures or {}
            if not qualification.get("ez_enroll_disclosure_acknowledged") or not qualification.get(
                "autopay_paperless_disclosure_acknowledged"
            ):
                raise PaymentValidationError(
                    "MISSING_MANDATORY_EZ_DISCLOSURES",
                    "Required EZ enrollment disclosures are missing.",
                )
            if disclosures.get("credit_card_billing_same_as_service") is not True:
                raise PaymentValidationError(
                    "MISSING_BILLING_ADDRESS_CONFIRMATION",
                    "Card billing-address confirmation is required.",
                )

            payment_data, cvv = decrypt_and_validate_payment(
                run_request.encrypted_payment.model_dump(),
                run_request.encrypted_cvv,
            )

        else:
            if (
                run_request.encrypted_payment is not None
                or run_request.encrypted_cvv is not None
            ):
                raise ValueError(
                    "Payment details are not accepted for the credit-check workflow."
                )

            if run_request.encrypted_identity is None:
                raise ValueError(
                    "Encrypted SSN and DOB are required."
                )

            ssn = decrypt_with_private_key(
                run_request.encrypted_identity.encrypted_ssn
            )

            dob = decrypt_with_private_key(
                run_request.encrypted_identity.encrypted_dob
            )

            validate_identity(ssn, dob)

            identity_data = {
                "ssn": ssn,
                "dob": dob
            }

        order.status = "IN_PROGRESS"
        order.automation_status = "IN_PROGRESS"

        # Never persist sensitive request data.
        order.encrypted_ssn = None
        order.encrypted_dob = None
        order.encrypted_payment_data = None

        db.commit()

        payload = {
            "customer": order.customer_data,
            "service_address": order.service_address,
            "order": order.order_data,
            "qualification": order.qualification,
            "installation": order.installation,
            "disclosures": order.disclosures,
        }

        result = BrowserService().run_full_order(
            payload,
            identity_data=identity_data,
            payment_data=payment_data,
            cvv=cvv,
            address_selection_callback=address_selection_callback,
            provider_selection_callback=provider_selection_callback,
            provider_acknowledgement_callback=(
                provider_acknowledgement_callback
            ),
            decision_callback=decision_callback,
            event_callback=event_callback,
            pause_callback=pause_callback,
            order_id=order.order_id,
        )

        if not isinstance(result, dict):
            raise RuntimeError(
                "Browser automation returned an invalid result."
            )

        result_status = result.get("status")

        if result_status in ("ORDER_PLACED", "ORDER_SUBMITTED"):
            order.status = "ORDER_PLACED"
            order.automation_status = "ORDER_PLACED"

        elif result_status in (
            "ADDRESS_SELECTION_REQUIRED",
            "PROVIDER_SELECTION_REQUIRED",
            "DECISION_REQUIRED",
        ):
            order.status = "IN_PROGRESS"
            order.automation_status = result_status

        elif result_status == "CANCELLED":
            order.status = "CANCELLED"
            order.automation_status = "CANCELLED"

        elif result_status == "MANUAL_REVIEW_REQUIRED":
            order.status = "MANUAL_REVIEW_REQUIRED"
            order.automation_status = "MANUAL_REVIEW_REQUIRED"

        elif result_status in {
            "AUTHENTICATION_FAILED",
            "AUTHENTICATION_REQUIRED",
            "ADDON_UNAVAILABLE",
            "EQUIPMENT_UNAVAILABLE",
            "CREDIT_DECLINED",
            "DEPOSIT_REQUIRED",
            "IDENTITY_UNVERIFIED",
            "AGE_RESTRICTION",
            "PAYMENT_DECLINED",
            "CARD_EXPIRED",
            "CARD_NUMBER_INVALID",
            "SECURITY_CODE_INVALID",
            "CARD_EXPIRY_INVALID",
            "BILLING_ZIP_MISMATCH",
            "BILLING_STREET_MISMATCH",
            "CARD_TYPE_UNSUPPORTED",
            "CARDHOLDER_NAME_REQUIRED",
            "PAYMENT_LOCKED",
            "PAYMENT_SERVICE_UNAVAILABLE",
            "INSUFFICIENT_FUNDS",
            "RETRY_THEN_CONTINUE",
            "ORDER_NOT_PLACED",
            "CONFIRMATION_ID_MISSING",
            "DUPLICATE_SUBMISSION_PROTECTION",
            "ORDER_DETAILS_MISMATCH",
        }:
            # Preserve the structured portal condition for API/WebSocket
            # consumers instead of collapsing it into generic FAILED.
            order.status = result_status
            order.automation_status = result_status

        else:
            order.status = "FAILED"
            order.automation_status = "FAILED"

        db.commit()

        return result

    except AutomationCancelled as exc:
        db.rollback()
        order.status = "CANCELLED"
        order.automation_status = "CANCELLED"
        db.commit()
        return {"status": "CANCELLED", "message": str(exc), "portal_order_id": None}

    except Exception as exc:
        db.rollback()

        error_message = (
            str(exc).strip() or type(exc).__name__
        )

        print("\n[ORDER AUTOMATION ERROR]")
        print(error_message)

        order.status = "FAILED"
        order.automation_status = "FAILED"

        # Never persist sensitive request data.
        order.encrypted_ssn = None
        order.encrypted_dob = None
        order.encrypted_payment_data = None

        db.commit()

        return {
            "status": "FAILED",
            "message": error_message,
            "error": error_message,
            "error_type": type(exc).__name__,
            "current_url": None,
            "portal_order_id": None,
            "steps": [],
            "screenshot": None,
        }

    finally:
        if identity_data is not None:
            identity_data.clear()

        if payment_data is not None:
            payment_data.clear()

        ssn = None
        dob = None
        cvv = None

        identity_data = None
        payment_data = None
