import re
from typing import Any


def _normalise(value: Any) -> str:
    if value is None:
        return ""

    return re.sub(
        r"\s+",
        " ",
        str(value).strip().upper(),
    )


def _get_value(item: dict, *keys: str):
    for key in keys:
        value = item.get(key)

        if value is not None and str(value).strip():
            return value

    return None


def _result_select(option: dict, reason: str) -> dict:
    return {
        "action": "SELECT",
        "option": option,
        "reason": reason,
    }


def _result_caller_selection(
    options: list[dict],
    reason: str,
) -> dict:
    return {
        "action": "CALLER_SELECTION_REQUIRED",
        "options": options,
        "reason": reason,
    }


def select_exact_address(
    requested_address: dict,
    suggestions: list[dict],
) -> dict:
    """
    Select an address only when exactly one suggestion matches
    all supplied address components.
    """

    if not isinstance(requested_address, dict) or not suggestions:
        return _result_caller_selection(
            suggestions or [],
            "Address suggestions require caller review.",
        )

    fields = {
        "address_line_1": (
            "address_line_1",
            "street",
            "street_address",
            "address",
        ),
        "unit_number": ("unit_number", "unit", "apartment"),
        "city": ("city",),
        "state": ("state",),
        "zip_code": ("zip_code", "postal_code", "zip"),
    }

    requested = {}

    for field, aliases in fields.items():
        value = _get_value(requested_address, *aliases)

        if value is not None:
            requested[field] = _normalise(value)

    if not requested:
        return _result_caller_selection(
            suggestions,
            "The requested address has insufficient details for matching.",
        )

    matches = []

    for suggestion in suggestions:
        if not isinstance(suggestion, dict):
            continue

        candidate = {}

        for field, aliases in fields.items():
            value = _get_value(suggestion, *aliases)

            if value is not None:
                candidate[field] = _normalise(value)

        if all(
            candidate.get(field) == value
            for field, value in requested.items()
        ):
            matches.append(suggestion)

    if len(matches) == 1:
        return _result_select(
            matches[0],
            "Exactly one address suggestion matches the requested address.",
        )

    return _result_caller_selection(
        suggestions,
        "No unique exact address match was found.",
    )


def select_requested_provider(
    requested_provider: str,
    providers: list[dict],
) -> dict:
    """
    Select the requested provider only when exactly one provider
    matches. Otherwise require caller selection.
    """

    if not requested_provider or not providers:
        return _result_caller_selection(
            providers or [],
            "The requested provider could not be matched.",
        )

    requested = _normalise(requested_provider)

    matches = [
        provider
        for provider in providers
        if isinstance(provider, dict)
        and _normalise(
            _get_value(
                provider,
                "provider",
                "provider_name",
                "name",
                "label",
            )
        ) == requested
    ]

    if len(matches) == 1:
        return _result_select(
            matches[0],
            "The requested provider is available.",
        )

    return _result_caller_selection(
        providers,
        "The requested provider is unavailable or has multiple matching entries.",
    )


def _extract_speed(item: dict):
    value = _get_value(
        item,
        "internet_speed_mbps",
        "speed_mbps",
        "speed",
    )

    if value is not None:
        match = re.search(r"\d+", str(value))

        if match:
            return int(match.group())

    label = " ".join(
        str(item.get(key, ""))
        for key in ("label", "name", "description", "plan_name")
    )

    match = re.search(
        r"(\d+(?:\.\d+)?)\s*(GBPS|GIG|MBPS)",
        label.upper(),
    )

    if not match:
        return None

    speed = float(match.group(1))
    unit = match.group(2)

    if unit in {"GBPS", "GIG"}:
        return int(speed * 1000)

    return int(speed)


def _normalise_term(value: Any) -> str:
    term = _normalise(value)

    aliases = {
        "1 YEAR": "1_YEAR",
        "1-YEAR": "1_YEAR",
        "1 YEAR PRICING": "1_YEAR",
        "1-YEAR PRICING": "1_YEAR",
        "5 YEAR": "5_YEAR",
        "5-YEAR": "5_YEAR",
        "5 YEAR PRICE GUARANTEE": "5_YEAR",
        "5-YEAR PRICE GUARANTEE": "5_YEAR",
    }

    return aliases.get(term, term)


def _extract_term(item: dict):
    value = _get_value(
        item,
        "pricing_term",
        "term",
        "contract_term",
    )

    if value is not None:
        return _normalise_term(value)

    label = " ".join(
        str(item.get(key, ""))
        for key in ("label", "name", "description", "plan_name")
    ).upper()

    if "1-YEAR" in label or "1 YEAR" in label:
        return "1_YEAR"

    if "5-YEAR" in label or "5 YEAR" in label:
        return "5_YEAR"

    return None


def select_requested_plan(
    requested_speed_mbps: int,
    requested_pricing_term: str,
    plans: list[dict],
) -> dict:
    """
    Select only one exact speed + pricing-term match.

    Duplicate matching plans are returned for caller selection.
    """

    if not plans:
        return _result_caller_selection(
            [],
            "No plans were returned by the portal.",
        )

    try:
        requested_speed = int(requested_speed_mbps)
    except (TypeError, ValueError):
        return _result_caller_selection(
            plans,
            "The requested internet speed is invalid.",
        )

    requested_term = _normalise_term(requested_pricing_term)

    matches = []

    for plan in plans:
        if not isinstance(plan, dict):
            continue

        speed = _extract_speed(plan)
        term = _extract_term(plan)

        if (
            speed == requested_speed
            and term == requested_term
        ):
            matches.append(plan)

    if len(matches) == 1:
        return _result_select(
            matches[0],
            "Exactly one plan matches the requested speed and pricing term.",
        )

    return _result_caller_selection(
        plans,
        "The requested plan is unavailable or multiple matching plans exist.",
    )