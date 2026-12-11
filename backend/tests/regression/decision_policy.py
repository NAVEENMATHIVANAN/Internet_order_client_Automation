import json
import os


def _load_json_env(name: str) -> dict:
    raw_value = os.getenv(name, "").strip()

    if not raw_value:
        return {}

    try:
        value = json.loads(raw_value)
    except json.JSONDecodeError as exc:
        raise ValueError(
            f"{name} must contain valid JSON."
        ) from exc

    if not isinstance(value, dict):
        raise ValueError(f"{name} must contain a JSON object.")

    return value


def _normalise(value) -> str:
    return str(value or "").strip().upper()


def _get_option_id(option: dict) -> str:
    return str(option.get("option_id", "")).strip()


def _get_option_text(option: dict) -> str:
    return " ".join([
        str(option.get("option_id", "")),
        str(option.get("label", "")),
    ]).upper()


def _find_preferred_option(options: list[dict], preference: str):
    preference = _normalise(preference)

    for option in options:
        if _normalise(_get_option_id(option)) == preference:
            return option

    return None


def _select_by_caller_preference(
    options: list[dict],
    preference: str,
):
    """
    Select an option only when the configured caller preference
    identifies it unambiguously.
    """

    preference = _normalise(preference)

    if preference in {"ACCEPT", "YES", "CONTINUE"}:
        positive_terms = (
            "ACCEPT",
            "CONTINUE",
            "CONFIRM",
            "PROCEED",
            "AGREE",
            "YES",
        )
        negative_terms = (
            "REJECT",
            "CANCEL",
            "DECLINE",
            "NO",
        )
    elif preference in {"REJECT", "NO", "CANCEL"}:
        positive_terms = (
            "REJECT",
            "CANCEL",
            "DECLINE",
            "NO",
        )
        negative_terms = (
            "ACCEPT",
            "CONTINUE",
            "CONFIRM",
            "PROCEED",
            "AGREE",
            "YES",
        )
    else:
        return None

    candidates = [
        option
        for option in options
        if any(
            term in _get_option_text(option)
            for term in positive_terms
        )
        and not any(
            term in _get_option_text(option)
            for term in negative_terms
        )
    ]

    if len(candidates) == 1:
        return candidates[0]

    return None


def _build_input_values(
    selected_option: dict,
    configured_inputs: dict,
):
    input_fields = selected_option.get("input_fields") or []
    values = {}

    for field in input_fields:
        field_id = str(field.get("field_id", "")).strip()

        if not field_id:
            return None

        configured_value = configured_inputs.get(field_id)

        if configured_value is not None:
            configured_value = str(configured_value).strip()

        if configured_value:
            if field.get("input_type") == "select":
                allowed_options = field.get("options") or []

                if (
                    allowed_options
                    and configured_value not in allowed_options
                ):
                    raise ValueError(
                        f"Configured value for {field_id} "
                        "is not an allowed option."
                    )

            values[field_id] = configured_value
            continue

        if field.get("required", True):
            # Do not invent required caller details such as dates.
            return None

    return values


def get_scripted_decision(
    decision_type: str,
    options: list[dict],
):
    """
    Return a caller decision for simulator regression.

    Returns:
        {
            "option_id": str,
            "input_values": dict,
            "source": "scripted_policy"
        }

    Returns None when the configured policy cannot safely
    determine the decision or required inputs.
    """

    if os.getenv("REGRESSION_DECISION_MODE", "interactive").lower() != "scripted":
        return None

    if not isinstance(options, list) or not options:
        return None

    preferences = _load_json_env(
        "REGRESSION_DECISION_PREFERENCES"
    )
    configured_inputs = _load_json_env(
        "REGRESSION_DECISION_INPUTS"
    )

    decision_key = _normalise(decision_type)

    # First, try an exact option ID configured for this decision type.
    preferred_option_id = preferences.get(decision_key)

    selected_option = None

    if preferred_option_id:
        selected_option = _find_preferred_option(
            options,
            preferred_option_id,
        )

        if selected_option is None:
            raise ValueError(
                f"Configured option '{preferred_option_id}' "
                f"was not returned for decision '{decision_key}'."
            )

    # Otherwise, apply the general simulated-caller preference.
    if selected_option is None:
        caller_preference = os.getenv(
            "REGRESSION_DEFAULT_DECISION",
            "ACCEPT",
        )

        selected_option = _select_by_caller_preference(
            options,
            caller_preference,
        )

    # A single available option is unambiguous.
    if selected_option is None and len(options) == 1:
        selected_option = options[0]

    # Do not guess when multiple options remain.
    if selected_option is None:
        return None

    input_values = _build_input_values(
        selected_option,
        configured_inputs,
    )

    if input_values is None:
        return None

    return {
        "option_id": _get_option_id(selected_option),
        "input_values": input_values,
        "source": "scripted_policy",
    }