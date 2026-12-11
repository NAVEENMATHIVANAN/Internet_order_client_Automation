
from __future__ import annotations

import base64
import getpass
import json
import re
import time
from datetime import date, datetime
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from .baseline_order import get_baseline_order
from .scenario_registry import (
    SCENARIO_REGISTRY,
    get_scenario,
    get_scenarios_by_group,
)
from backend.tests.regression.result_validator import (
    validate_scenario_result,
)
from backend.tests.regression.decision_policy import (
    get_scripted_decision,
)
from backend.tests.regression.selection_policy import (
    select_exact_address,
    select_requested_provider,
    select_requested_plan,
)
from websockets.sync.client import connect as websocket_connect
from .test_data_factory import build_scenario_payload


DEFAULT_BASE_URL = "http://127.0.0.1:8000"
POLL_INTERVAL = 3
MAX_WAIT_SECONDS = 30 * 60

TERMINAL_STATUSES = {
    "ORDER_PLACED",
    "MANUAL_REVIEW_REQUIRED",
    "FAILED",
    "CANCELLED",
    "AUTHENTICATION_FAILED",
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
}


def api_request(
    base_url: str,
    path: str,
    method: str = "GET",
    payload: dict | None = None,
) -> dict:
    url = f"{base_url.rstrip('/')}{path}"
    body = None if payload is None else json.dumps(payload).encode("utf-8")

    request = Request(
        url,
        data=body,
        method=method,
        headers={
            "Accept": "application/json",
            "Content-Type": "application/json",
        },
    )

    try:
        with urlopen(request, timeout=600) as response:
            raw = response.read()
            return json.loads(raw.decode("utf-8") or "{}")

    except HTTPError as exc:
        try:
            details = json.loads(exc.read().decode("utf-8") or "{}")
        except Exception:
            details = {}

        raise RuntimeError(
            f"API HTTP {exc.code}: "
            f"{details.get('detail', 'Request rejected')}"
        ) from None

    except (URLError, TimeoutError):
        raise RuntimeError(
            "Cannot connect to the simulator API. Check that FastAPI is running."
        ) from None


def get_public_key(base_url: str):
    response = api_request(
        base_url,
        "/api/orders/security/public-key",
    )

    pem = response.get("public_key")

    if not isinstance(pem, str):
        raise RuntimeError("The API did not return an RSA public key.")

    key = serialization.load_pem_public_key(pem.encode("utf-8"))

    if not isinstance(key, rsa.RSAPublicKey) or key.key_size < 2048:
        raise RuntimeError("The API RSA public key is invalid or too small.")

    return key


def encrypt_value(public_key, value: str) -> str:
    encrypted = public_key.encrypt(
        value.encode("utf-8"),
        padding.OAEP(
            mgf=padding.MGF1(algorithm=hashes.SHA256()),
            algorithm=hashes.SHA256(),
            label=None,
        ),
    )
    return base64.b64encode(encrypted).decode("ascii")


def collect_identity(public_key) -> dict:
    print("\nEnter simulator identity test values.")
    ssn = getpass.getpass("Simulator SSN (###-##-####): ").strip()
    dob = getpass.getpass("Simulator DOB (MM/DD/YYYY): ").strip()

    if not re.fullmatch(r"\d{3}-\d{2}-\d{4}", ssn):
        raise ValueError("SSN must use ###-##-#### format.")

    try:
        parsed_dob = datetime.strptime(dob, "%m/%d/%Y").date()
    except ValueError:
        raise ValueError("DOB must use MM/DD/YYYY format.") from None

    if parsed_dob >= date.today():
        raise ValueError("DOB must be in the past.")

    return {
        "encrypted_identity": {
            "encrypted_ssn": encrypt_value(public_key, ssn),
            "encrypted_dob": encrypt_value(public_key, dob),
        }
    }


def collect_payment(public_key) -> dict:
    print("\nEnter simulator payment test values.")

    card_type = getpass.getpass(
        "Card type (Visa/MasterCard/American Express/Discover): "
    ).strip()

    allowed = {"Visa", "MasterCard", "American Express", "Discover"}
    if card_type not in allowed:
        raise ValueError("Unsupported card type.")

    card_number = getpass.getpass("Simulator card number: ").strip()
    normalized = re.sub(r"[\s-]", "", card_number)

    if not normalized.isdigit() or not 12 <= len(normalized) <= 19:
        raise ValueError("Card number must contain 12 to 19 digits.")

    cardholder = getpass.getpass("Cardholder name: ").strip()
    month = getpass.getpass("Expiry month (1-12): ").strip()
    year = getpass.getpass("Expiry year (YYYY): ").strip()
    cvv = getpass.getpass("Simulator CVV: ").strip()

    if not month.isdigit() or not 1 <= int(month) <= 12:
        raise ValueError("Expiry month must be between 1 and 12.")

    if not re.fullmatch(r"\d{4}", year):
        raise ValueError("Expiry year must use YYYY format.")

    if not cvv.isdigit() or len(cvv) not in (3, 4):
        raise ValueError("CVV must contain 3 or 4 digits.")

    return {
        "encrypted_payment": {
            "encrypted_card_type": encrypt_value(public_key, card_type),
            "encrypted_card_number": encrypt_value(public_key, normalized),
            "encrypted_cardholder_name": encrypt_value(public_key, cardholder),
            "encrypted_expiry_month": encrypt_value(public_key, month),
            "encrypted_expiry_year": encrypt_value(public_key, year),
        },
        "encrypted_cvv": encrypt_value(public_key, cvv),
    }


def create_order(base_url: str, scenario_id: str) -> str:
    scenario_payload = build_scenario_payload(
        get_baseline_order(),
        scenario_id,
    )

    response = api_request(
        base_url,
        "/api/orders/create",
        method="POST",
        payload=scenario_payload,
    )

    order_id = response.get("order_id")

    if not order_id:
        raise RuntimeError("Order creation response did not contain order_id.")

    return order_id


def get_status(base_url: str, order_id: str) -> dict:
    return api_request(
        base_url,
        f"/api/orders/{quote(order_id, safe='')}/status",
    )
def get_websocket_url(base_url: str, order_id: str) -> str:
    base = base_url.rstrip("/")

    if base.startswith("https://"):
        base = "wss://" + base[len("https://"):]
    elif base.startswith("http://"):
        base = "ws://" + base[len("http://"):]

    return (
        f"{base}/api/orders/"
        f"{quote(order_id, safe='')}/ws"
    )

def submit_action(
    base_url: str,
    order_id: str,
    endpoint: str,
    payload: dict,
) -> dict:
    return api_request(
        base_url,
        f"/api/orders/{quote(order_id, safe='')}/{endpoint}",
        method="POST",
        payload=payload,
    )


def choose_option(options: list[dict], title: str) -> dict:
    if not options:
        raise RuntimeError(f"{title}: the API returned no options.")

    print(f"\n{title}")
    for index, option in enumerate(options, start=1):
        print(f"{index}. {option.get('label', option)}")

    while True:
        value = input("Select option number: ").strip()
        if value.isdigit() and 1 <= int(value) <= len(options):
            return options[int(value) - 1]
        print("Invalid selection.")


def collect_decision_inputs(option: dict) -> dict[str, str]:
    values = {}

    for field in option.get("input_fields") or []:
        field_id = field["field_id"]
        label = field.get("label", field_id)
        required = field.get("required", True)
        input_type = field.get("input_type", "text")
        options = field.get("options") or []

        while True:
            if input_type == "select":
                for index, value in enumerate(options, start=1):
                    print(f"{index}. {value}")
                entered = input(f"{label}: ").strip()

                if entered.isdigit() and 1 <= int(entered) <= len(options):
                    values[field_id] = options[int(entered) - 1]
                    break

            elif input_type == "date":
                entered = input(f"{label} (YYYY-MM-DD): ").strip()
                try:
                    date.fromisoformat(entered)
                    values[field_id] = entered
                    break
                except ValueError:
                    pass

            else:
                entered = input(f"{label}: ").strip()
                if entered or not required:
                    if entered:
                        values[field_id] = entered
                    break

            print("Please enter a valid value.")

    return values


def handle_pending_action(
    base_url: str,
    order_id: str,
    result: dict,
) -> None:
    state = (
        result.get("automation_status")
        or result.get("status")
        or ""
    ).upper()

    if state == "ADDRESS_SELECTION_REQUIRED":
        suggestions = result.get("address_suggestions") or []
        selected = choose_option(
            [
                {
                    "suggestion_id": item["suggestion_id"],
                    "label": item["address"],
                }
                for item in suggestions
            ],
            "Address selection",
        )
        submit_action(
            base_url,
            order_id,
            "address-selection",
            {"suggestion_id": selected["suggestion_id"]},
        )

    elif state == "PROVIDER_SELECTION_REQUIRED":
        providers = result.get("available_providers") or []

        provider_options = [
            {"provider": value, "label": value}
            for value in providers
        ]

        requested_provider = (
            result.get("requested_provider") or "ProviderXX"
        )

        policy_result = select_requested_provider(
            requested_provider,
            provider_options,
        )

        if policy_result["action"] == "SELECT":
            selected = policy_result["option"]
            print(
                "[REGRESSION] Requested provider available:",
                selected["provider"],
            )
        else:
            print(
                "[REGRESSION] Requested provider unavailable "
                "or ambiguous. Caller selection required."
            )

            selected = choose_option(
                provider_options,
                "Provider selection",
            )

        submit_action(
            base_url,
            order_id,
            "provider-selection",
            {"provider": selected["provider"]},
        )

    elif state == "DECISION_REQUIRED":
        options = result.get("available_options") or []
        decision_type = result.get("decision_type")

        portal_message = result.get("portal_message")

        if portal_message:
            print("\n" + "=" * 65)
            print("PORTAL MESSAGE")
            print("=" * 65)
            print(portal_message)
            print("=" * 65 + "\n")

        scripted_decision = get_scripted_decision(
            decision_type,
            options,
        )

        if scripted_decision is not None:
            option_id = scripted_decision["option_id"]
            inputs = scripted_decision["input_values"]

            print(
                "[REGRESSION] Scripted caller decision:",
                option_id,
            )
        else:
            selected = choose_option(
                options,
                "Customer decision",
            )

            option_id = selected["option_id"]
            inputs = collect_decision_inputs(selected)

        submit_action(
            base_url,
            order_id,
            "decision",
            {
                "option_id": option_id,
                "input_values": inputs,
            },
        )

    elif state == "PROVIDER_ACKNOWLEDGEMENT_REQUIRED":
        print("\nProviderXX acknowledgement is required.")
        confirmed = input("Confirm acknowledgement? (yes/no): ").strip().lower()

        if confirmed not in {"yes", "no"}:
            raise ValueError("Enter yes or no.")

        submit_action(
            base_url,
            order_id,
            "provider-acknowledgement",
            {"confirmed": confirmed == "yes"},
        )

def get_pending_action_key(result: dict) -> str:
    state = (
        result.get("automation_status")
        or result.get("status")
        or ""
    ).upper()

    options = (
        result.get("address_suggestions")
        or result.get("available_providers")
        or result.get("available_options")
        or []
    )

    return "|".join([
        state,
        str(result.get("decision_type") or ""),
        str(result.get("scenario") or ""),
        str(result.get("stage") or ""),
        json.dumps(options, sort_keys=True, default=str),
    ])


def handle_pending_action_once(
    base_url: str,
    order_id: str,
    result: dict,
    handled_actions: set,
) -> bool:
    state = (
        result.get("automation_status")
        or result.get("status")
        or ""
    ).upper()

    pending_states = {
        "ADDRESS_SELECTION_REQUIRED",
        "PROVIDER_SELECTION_REQUIRED",
        "DECISION_REQUIRED",
        "PROVIDER_ACKNOWLEDGEMENT_REQUIRED",
    }

    if state not in pending_states:
        return False

    action_key = get_pending_action_key(result)

    if action_key in handled_actions:
        return False

    # Mark the action handled only after the REST submission succeeds.
    handle_pending_action(
        base_url,
        order_id,
        result,
    )

    handled_actions.add(action_key)
    return True

def handle_websocket_event(
    base_url: str,
    order_id: str,
    event: dict,
    handled_actions: set,
):
    event_type = event.get("event")

    if event_type == "connected":
        print(f"[{order_id}] WebSocket connected.")
        return None

    if event_type == "automation_progress":
        stage = event.get("stage", "PROCESSING")
        message = event.get("message", stage)

        print(f"[{order_id}] {stage}: {message}")
        return None

    if event_type == "portal_message":
        portal_message = event.get("portal_message")

        if portal_message:
            print("\n" + "=" * 65)
            print("PORTAL MESSAGE")
            print("=" * 65)
            print(portal_message)
            print("=" * 65 + "\n")

        return None

    if event_type == "caller_decision_required":
        decision_type = (
            event.get("decision_type") or ""
        ).upper()

        print(
            f"\n[{order_id}] Caller action required: "
            f"{decision_type}"
        )

        options = event.get("available_options") or []

        # Convert the notification into the response structure
        # already understood by handle_pending_action().
        if decision_type == "ADDRESS_SELECTION":
            result = {
                "automation_status": "ADDRESS_SELECTION_REQUIRED",
                "address_suggestions": options,
            }

        elif decision_type == "PROVIDER_SELECTION":
            result = {
                "automation_status": "PROVIDER_SELECTION_REQUIRED",
                "available_providers": options,
            }

        elif decision_type == "PROVIDER_ACKNOWLEDGEMENT":
            result = {
                "automation_status": (
                    "PROVIDER_ACKNOWLEDGEMENT_REQUIRED"
                ),
            }

        else:
            result = {
                "automation_status": "DECISION_REQUIRED",
                "decision_type": event.get("decision_type"),
                "scenario": event.get("scenario"),
                "stage": event.get("stage"),
                "message": event.get("message"),
                "portal_message": event.get("portal_message"),
                "available_options": options,
            }

        # Allow the worker to publish the pending session before
        # the caller submits the REST response.
        time.sleep(0.3)

        handle_pending_action(
            base_url,
            order_id,
            result,
            handled_actions,
        )

        return None

    if event_type == "caller_decision_received":
        print(
            f"[{order_id}] Caller response received."
        )
        return None

    if event_type == "automation_resumed":
        print(
            f"[{order_id}] Automation resumed: "
            f"{event.get('message', '')}"
        )
        return None
    if event_type == "customer_information_updated":
        print(
            f"[{order_id}] "
            "Customer information updated successfully."
        )

        print(
            f"[{order_id}] Updated fields: "
            + ", ".join(
                event.get("updated_fields") or []
            )
        )

        return None

    if event_type in {
        "automation_completed",
        "automation_failed",
    }:
        print(
            f"[{order_id}] Received terminal event: "
            f"{event_type}"
        )

        # Fetch the authoritative result from the REST API.
        result = get_status(base_url, order_id)

        state = (
            result.get("automation_status")
            or result.get("status")
            or ""
        ).upper()

        if state in TERMINAL_STATUSES:
            return result

        # The event arrived, but the database status may not
        # yet reflect the final result.
        return None

    if event_type == "error":
        print(
            f"[{order_id}] WebSocket error: "
            f"{event.get('message', 'Unknown error')}"
        )

    return None

def monitor_order(base_url: str, order_id: str) -> dict:
    started = time.monotonic()
    last_state = None
    handled_actions = set()
    reconnect_delay = 1

    websocket_url = get_websocket_url(
        base_url,
        order_id,
    )

    print(f"\n[{order_id}] Connecting to WebSocket...")

    while time.monotonic() - started < MAX_WAIT_SECONDS:

        try:
            with websocket_connect(
                websocket_url,
                open_timeout=10,
                close_timeout=5,
            ) as ws:

                print(f"[{order_id}] Listening for live events.")

                while time.monotonic() - started < MAX_WAIT_SECONDS:

                    remaining = (
                        MAX_WAIT_SECONDS
                        - (time.monotonic() - started)
                    )

                    try:
                        raw_message = ws.recv(
                            timeout=min(POLL_INTERVAL, remaining)
                        )

                    except TimeoutError:
                        # REST is used as a recovery mechanism
                        # and to detect pending actions missed
                        # during a disconnect.
                        result = get_status(
                            base_url,
                            order_id,
                        )

                        state = (
                            result.get("automation_status")
                            or result.get("status")
                            or ""
                        ).upper()

                        if state in TERMINAL_STATUSES:
                            return result

                        if state in {
                            "ADDRESS_SELECTION_REQUIRED",
                            "PROVIDER_SELECTION_REQUIRED",
                            "DECISION_REQUIRED",
                            "PROVIDER_ACKNOWLEDGEMENT_REQUIRED",
                        }:
                            handle_pending_action(
                                base_url,
                                order_id,
                                result,
                            )

                            continue

                        if state != last_state:
                            print(
                                f"[{order_id}] "
                                f"{state or 'PROCESSING'}"
                            )
                            last_state = state

                        continue

                    if not raw_message:
                        continue

                    try:
                        event = json.loads(raw_message)
                    except (json.JSONDecodeError, TypeError):
                        print(
                            f"[{order_id}] Ignoring invalid "
                            "WebSocket message."
                        )
                        continue

                    if not isinstance(event, dict):
                        continue

                    result = handle_websocket_event(
                        base_url,
                        order_id,
                        event,
                        handled_actions,
                    )

                    if result is not None:
                        return result

        except Exception as exc:
            # A WebSocket failure must not stop the order.
            print(
                f"[{order_id}] WebSocket disconnected. "
                f"Reconnecting ({type(exc).__name__})..."
            )

            # Recover the current state through REST.
            result = get_status(
                base_url,
                order_id,
            )

            state = (
                result.get("automation_status")
                or result.get("status")
                or ""
            ).upper()

            if state in TERMINAL_STATUSES:
                return result

            if state in {
                "ADDRESS_SELECTION_REQUIRED",
                "PROVIDER_SELECTION_REQUIRED",
                "DECISION_REQUIRED",
                "PROVIDER_ACKNOWLEDGEMENT_REQUIRED",
            }:
                handle_pending_action_once(
                    base_url,
                    order_id,
                    result,
                    handled_actions,
                )

            time.sleep(reconnect_delay)
            reconnect_delay = min(reconnect_delay * 2, 5)

    raise TimeoutError(
        f"Scenario timed out. Order reference: {order_id}"
    )


def run_scenario(base_url: str, public_key, scenario_id: str) -> dict:
    scenario = get_scenario(scenario_id)

    print("\n" + "=" * 65)
    print(f"Running {scenario_id}: {scenario['trigger']}")
    print("=" * 65)

    order_id = None

    try:
        # Select the secure input workflow for this scenario.
        is_payment_case = (
            scenario_id.startswith("K")
            and int(scenario_id[1:]) >= 7
        )

        if is_payment_case:
            run_data = collect_payment(public_key)
        else:
            run_data = collect_identity(public_key)

        # Payment cases must use the EZ-Enroll workflow.
        if is_payment_case:
            # Update the scenario order before creation.
            # The baseline factory is copied for this scenario only.
            scenario_payload = build_scenario_payload(
                get_baseline_order(),
                scenario_id,
            )
            scenario_payload["qualification"]["ez_enroll"] = True
            scenario_payload["qualification"][
                "ez_enroll_disclosure_acknowledged"
            ] = True

            response = api_request(
                base_url,
                "/api/orders/create",
                method="POST",
                payload=scenario_payload,
            )
            order_id = response["order_id"]
        else:
            order_id = create_order(base_url, scenario_id)

        api_request(
            base_url,
            f"/api/orders/{quote(order_id, safe='')}/run",
            method="POST",
            payload=run_data,
        )
        result = monitor_order(base_url, order_id)

        # Drop local references to encrypted request values.
        run_data.clear()
        run_data = None

        final_result = {
            "scenario_id": scenario_id,
            "order_id": order_id,
            "actual_status": (
                result.get("status")
                or result.get("automation_status")
                or "UNKNOWN"
            ),
            "status": result.get("status"),
            "automation_status": result.get("automation_status"),
            "message": result.get("message"),
            "error": None,
            "error_type": result.get("error_type"),
            "scenario": result.get("scenario"),
            "stage": result.get("stage"),
            "portal_message": result.get("portal_message"),
            "portal_message_detected": result.get(
                "portal_message_detected"
            ),
            "portal_order_id": result.get("portal_order_id"),
            "current_url": result.get("current_url"),
            "steps": result.get("steps", []),
            "screenshot": result.get("screenshot"),
        }

        validation = validate_scenario_result(
            scenario_id,
            final_result,
        )

        final_result["validation"] = validation
        final_result["passed"] = validation["passed"]

        return final_result

    except Exception as exc:
        return {
            "scenario_id": scenario_id,
            "group": scenario["group"],
            "order_id": order_id,
            "expected_outcome": scenario["expected_outcome"],
            "actual_status": "RUNNER_ERROR",
            "stage": None,
            "portal_message": None,
            "message": "Regression runner could not complete this scenario.",
            "error": "Scenario execution failed. Check backend logs.",
            "error_type": type(exc).__name__,
            "current_url": None,
            "decision_required": False,
            "runner_error": True,
            "validation": {
                "validation_status": "FAIL",
                "passed": False,
                "reason": "The scenario runner encountered an execution error.",
            },
            "passed": False,
        }

def build_report_summary(results: list[dict]) -> dict:
    total = len(results)

    passed = sum(
        1 for item in results
        if item.get("validation", {}).get("validation_status") == "PASS"
    )

    failed = sum(
        1 for item in results
        if item.get("validation", {}).get("validation_status") == "FAIL"
    )

    not_assertable = sum(
        1 for item in results
        if item.get("validation", {}).get("validation_status")
        == "NOT_ASSERTABLE"
    )

    runner_errors = sum(
        1 for item in results
        if item.get("runner_error") is True
    )

    return {
        "total_scenarios": total,
        "passed": passed,
        "failed": failed,
        "not_assertable": not_assertable,
        "runner_errors": runner_errors,
    }

def save_report(results: list[dict]) -> str:
    import json
    from datetime import datetime
    from pathlib import Path

    report_dir = (
        Path(__file__).resolve().parent / "reports"
    )
    report_dir.mkdir(parents=True, exist_ok=True)

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")

    report_path = report_dir / f"regression_{timestamp}.json"

    report = {
        "report_type": "INTERNET_ORDER_REGRESSION",
        "generated_at": datetime.now().astimezone().isoformat(),
        "summary": build_report_summary(results),
        "results": results,
    }

    with report_path.open("w", encoding="utf-8") as file:
        json.dump(
            report,
            file,
            indent=4,
            ensure_ascii=False,
        )

    print("\n========== REGRESSION SUMMARY ==========")
    print(f"Total scenarios : {report['summary']['total_scenarios']}")
    print(f"Passed          : {report['summary']['passed']}")
    print(f"Failed          : {report['summary']['failed']}")
    print(
        f"Not assertable  : "
        f"{report['summary']['not_assertable']}"
    )
    print(f"Runner errors   : {report['summary']['runner_errors']}")
    print("========================================")
    print(f"Report saved: {report_path}")

    return str(report_path)


def main():
    print("SIMULATOR REGRESSION RUNNER")
    print("Use only with your local Concert simulator.")

    base_url = input(
        f"Simulator API URL [{DEFAULT_BASE_URL}]: "
    ).strip() or DEFAULT_BASE_URL

    base_url = base_url.rstrip("/")

    if base_url not in {
        "http://127.0.0.1:8000",
        "http://localhost:8000",
        "http://[::1]:8000",
    }:
        raise ValueError(
            "This initial runner is restricted to the local simulator."
        )

    print("\n1. Run one scenario")
    print("2. Run an entire scenario group")
    print("3. Run all registered scenarios")

    mode = input("Choose mode [1/2/3]: ").strip()

    if mode == "1":
        scenario_id = input("Scenario ID (example A4): ").strip().upper()
        scenario_ids = [scenario_id]
    elif mode == "2":
        group = input(
            "Group (ADDRESS, PRICE_PRODUCT, INSTALLATION, CUSTOMER, "
            "CREDIT_PAYMENT, PORTAL_TECHNICAL, POST_SUBMISSION): "
        ).strip().upper()
        scenario_ids = [
            item["scenario_id"]
            for item in get_scenarios_by_group(group)
        ]
    elif mode == "3":
        scenario_ids = list(SCENARIO_REGISTRY.keys())
    else:
        raise ValueError("Invalid run mode.")

    if not scenario_ids:
        raise ValueError("No scenarios were found for that selection.")

    print(f"\nSelected {len(scenario_ids)} scenario(s).")
    confirmation = input(
        "Confirm these are simulator-only test orders? (yes/no): "
    ).strip().lower()

    if confirmation != "yes":
        print("Regression run cancelled.")
        return

    public_key = get_public_key(base_url)
    results = []

    for scenario_id in scenario_ids:
        result = run_scenario(base_url, public_key, scenario_id)
        results.append(result)

        print(
            f"\n{scenario_id}: "
            f"{result.get('actual_status') or result.get('status') or 'UNKNOWN'} "
            f"(order: {result.get('order_id') or 'not created'})"
        )

    report_path = save_report(results)

    print("\nREGRESSION RUN FINISHED")
    print(f"Scenarios processed: {len(results)}")
    print(f"Report: {report_path}")


if __name__ == "__main__":
    main()
