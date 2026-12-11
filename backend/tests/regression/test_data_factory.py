from __future__ import annotations

from copy import deepcopy
from typing import Any

from .scenario_registry import get_scenario


def _set_nested_value(
    payload: dict[str, Any],
    dotted_path: str,
    value: Any,
) -> None:
    """Set a nested dictionary value using a path such as customer.last_name."""
    parts = dotted_path.split(".")
    current = payload

    for part in parts[:-1]:
        if part not in current or not isinstance(current[part], dict):
            raise ValueError(
                f"Cannot apply scenario override '{dotted_path}': "
                f"'{part}' is missing or is not an object."
            )
        current = current[part]

    current[parts[-1]] = value


def build_scenario_payload(
    base_payload: dict[str, Any],
    scenario_id: str,
) -> dict[str, Any]:
    """
    Build an isolated order payload for a simulator scenario.

    `base_payload` must be a valid baseline order-creation payload.
    The function copies it and applies only the registered overrides.
    """
    if not isinstance(base_payload, dict):
        raise TypeError("base_payload must be a dictionary.")

    scenario = get_scenario(scenario_id)
    payload = deepcopy(base_payload)

    for dotted_path, value in scenario["payload_overrides"].items():
        _set_nested_value(payload, dotted_path, value)

    # A4: Request 1 Gig, while the simulator offers only 300 and 500 Mbps.
    if scenario_id == "A4":
        payload["order"]["internet_speed_mbps"] = 1000

    return payload


def get_scenario_secure_input_ref(scenario_id: str) -> str | None:
    """
    Return the secure configuration key needed by a scenario.

    This returns a key name only, never an SSN, DOB, card number or CVV.
    """
    scenario = get_scenario(scenario_id)
    return scenario.get("secure_input_ref")