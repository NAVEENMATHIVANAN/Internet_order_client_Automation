
import logging

logger = logging.getLogger(__name__)

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from datetime import date
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.database import get_db
from app.models.order import Order
from app.services.api_auth_service import verify_secure_api_token
from app.schemas.order_schema import EncryptedIdentitySchema, EncryptedPaymentSchema
from app.services.order_automation_service import (
    PaymentValidationError,
    decrypt_and_validate_payment,
    validate_identity,
)
from app.services.rsa_encryption_service import decrypt_with_private_key


router = APIRouter(
    prefix="/api/client-automation",
    tags=["Client Automation"],
    dependencies=[Depends(verify_secure_api_token)],
)


@router.post("/orders/{order_id}/simulator-input/{purpose}")
async def redeem_simulator_input(
    order_id: str, purpose: str, request: Request, response: Response, db: Session = Depends(get_db),
):
    """Redeem a single stage's RSA envelope. Only known synthetic fixtures may be returned."""
    order = db.query(Order).filter(Order.order_id == order_id).first()
    if order is None or order.automation_status != "PENDING":
        raise HTTPException(status_code=404, detail="Eligible simulator order not found.")
    try:
        body = await request.json()
        if not isinstance(body, dict) or body.get("synthetic_authorized") is not True:
            raise ValueError
        if purpose == "credit" and set(body) == {"synthetic_authorized", "encrypted_identity"}:
            if (order.qualification or {}).get("ez_enroll") is not False:
                raise ValueError
            envelope = EncryptedIdentitySchema.model_validate(body["encrypted_identity"])
            ssn = decrypt_with_private_key(envelope.encrypted_ssn)
            dob = decrypt_with_private_key(envelope.encrypted_dob)
            validate_identity(ssn, dob)
            if not ssn.isascii() or not ssn.startswith("000-") or dob != "01/01/1980":
                raise ValueError
            values = {"ssn": ssn, "dob": dob}
        elif purpose == "payment" and set(body) == {"synthetic_authorized", "encrypted_payment", "encrypted_cvv"}:
            envelope = EncryptedPaymentSchema.model_validate(body["encrypted_payment"])
            cvv_ciphertext = body["encrypted_cvv"]
            if not isinstance(cvv_ciphertext, str) or not 1 <= len(cvv_ciphertext) <= 2000:
                raise ValueError
            values, cvv = decrypt_and_validate_payment(envelope.model_dump(), cvv_ciphertext)
            expiry = (int(values["expiry_year"]), int(values["expiry_month"]))
            today = date.today()
            if (values["card_type"] != "Visa" or values["card_number"] != "4" + "1" * 15
                or values["cardholder_name"] != "Synthetic Customer" or cvv != "123"
                or expiry < (today.year, today.month)):
                raise ValueError
            values["cvv"] = cvv
        else:
            raise ValueError
    except PaymentValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    except (ValueError, ValidationError, TypeError, KeyError):
        raise HTTPException(
            status_code=400,
            detail="INVALID_ENCRYPTED_PAYMENT_FORMAT: RSA envelope is invalid.",
        ) from None
    except Exception as exc:
        logger.error(
            "Simulator redemption failed: purpose=%s, exception_type=%s",
            purpose,
            type(exc).__name__
        )

        raise HTTPException(
            status_code=503,
            detail="Simulator decryption unavailable."
        ) from None
    response.headers["Cache-Control"] = "no-store"
    return values


@router.get("/orders/{order_id}")
def get_client_order(
    order_id: str,
    response: Response,
    db: Session = Depends(get_db),
    include_checkout: bool = False,
):
    response.headers["Cache-Control"] = "no-store"

    order = (
        db.query(Order)
        .filter(Order.order_id == order_id)
        .first()
    )

    if order is None:
        raise HTTPException(
            status_code=404,
            detail="Order not found.",
        )

    order_data = order.order_data if isinstance(order.order_data, dict) else {}
    customer_type = order_data.get("customer_type")
    provider = order_data.get("provider")
    speed = order_data.get("internet_speed_mbps")
    term = order_data.get("pricing_term")
    result = {
        "order_id": order.order_id,
        "status": order.status,
        "automation_status": order.automation_status,
        "execution_mode": "CLIENT_SIDE",
        "customer_data": {
            key: (order.customer_data or {}).get(key)
            for key in (
                "prefix", "first_name", "middle_initial", "last_name", "suffix"
            )
        },
        "service_address": {
            key: (order.service_address or {}).get(key)
            for key in (
                "zip_code", "address_line_1", "unit_type", "unit_number",
                "city", "state", "dwelling_type", "ownership", "moving_status",
                "move_in_date"
            )
        },
        "lead_id": order_data.get("lead_id"),
        "customer_type": customer_type if customer_type in ("NEW", "TRANSFER") else None,
        "provider": provider if isinstance(provider, str) else None,
        "internet_speed_mbps": speed if type(speed) is int else None,
        "pricing_term": term if term in ("1_YEAR", "5_YEAR") else None,
        "ready_for_automation": (
            order.automation_status == "PENDING"
        ),
    }
    if include_checkout and result["ready_for_automation"] and order_data.get("equipment_type") in (
        "LEASED_GATEWAY", "CUSTOMER_OWNED",
    ):
        disclosures = order.disclosures if isinstance(order.disclosures, dict) else {}
        qualification = order.qualification if isinstance(order.qualification, dict) else {}
        customer = order.customer_data or {}
        checkout = {
            key: order_data.get(key)
            for key in ("video_service", "video_package", "phone_service", "phone_package", "equipment_type", "now_tv")
        }
        checkout.update({
            key: disclosures.get(key)
            for key in ("broadband_label_choice", "broadband_label_acknowledged")
        })
        billing_same = disclosures.get("credit_card_billing_same_as_service")
        checkout["credit_card_billing_same_as_service"] = billing_same if type(billing_same) is bool else None
        checkout.update({
            key: qualification.get(key)
            for key in (
                "speaking_to_account_holder", "existing_provider_customer", "ez_enroll", "autopay_paperless_discount",
                "account_disclosure_acknowledged", "ez_enroll_disclosure_acknowledged",
                "autopay_paperless_disclosure_acknowledged", "mailing_same_as_service", "shipping_same_as_service",
            )
        })
        if checkout["speaking_to_account_holder"] is True:
            checkout.update({key: customer.get(key) for key in ("phone", "email") if isinstance(customer.get(key), str)})
        installation = order.installation if isinstance(order.installation, dict) else {}
        if installation.get("installation_type") in ("STANDARD_SHIPPING", "PRO_INSTALL"):
            checkout["installation"] = {
                key: installation.get(key)
                for key in ("installation_type", "preferred_date", "preferred_time", "installation_disclosure_acknowledged")
            }
        result["checkout"] = checkout
    return result
