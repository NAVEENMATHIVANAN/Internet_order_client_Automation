from collections import Counter

from backend.tests.regression.baseline_order import get_baseline_order
from backend.tests.regression.scenario_registry import (
    get_scenario,
    list_scenario_ids,
)
from backend.tests.regression.test_data_factory import (
    build_scenario_payload,
)


EXPECTED_SCENARIO_COUNT = 60


def run_preflight() -> bool:
    print("\n========== REGRESSION PREFLIGHT ==========\n")

    errors = []
    scenario_ids = list_scenario_ids()

    # 1. Verify scenario registry.
    print("[1/5] Checking scenario registry...")

    if len(scenario_ids) != EXPECTED_SCENARIO_COUNT:
        errors.append(
            f"Expected {EXPECTED_SCENARIO_COUNT} scenarios, "
            f"found {len(scenario_ids)}."
        )
    else:
        print(f"Registered scenarios: {len(scenario_ids)}")

    # 2. Verify baseline payload.
    print("\n[2/5] Checking baseline payload...")

    try:
        baseline = get_baseline_order()

        required_sections = {
            "customer",
            "service_address",
            "order",
            "qualification",
            "installation",
            "disclosures",
        }

        missing = required_sections - set(baseline.keys())

        if missing:
            errors.append(
                f"Baseline payload missing sections: {sorted(missing)}"
            )
        else:
            print("Baseline payload structure: OK")

    except Exception:
        errors.append("Unable to load baseline payload.")
        baseline = None

    # 3. Verify all scenario definitions and payloads.
    print("\n[3/5] Checking scenario payload generation...")

    group_counts = Counter()

    for scenario_id in scenario_ids:
        try:
            scenario = get_scenario(scenario_id)

            if not scenario:
                errors.append(
                    f"{scenario_id}: scenario definition not found."
                )
                continue

            payload = build_scenario_payload(
                baseline,
                scenario_id,
            )

            required_sections = {
                "customer",
                "service_address",
                "order",
                "qualification",
                "installation",
                "disclosures",
            }

            if not required_sections.issubset(payload.keys()):
                errors.append(
                    f"{scenario_id}: generated payload is incomplete."
                )
                continue

            group = scenario.get("group", "UNASSIGNED")
            group_counts[group] += 1

        except Exception:
            errors.append(
                f"{scenario_id}: payload generation failed."
            )

    print(f"Payloads checked: {len(scenario_ids)}")

    # 4. Verify A4 configuration.
    print("\n[4/5] Checking A4 requested plan...")

    try:
        a4_payload = build_scenario_payload(
            baseline,
            "A4",
        )

        a4_speed = a4_payload["order"]["internet_speed_mbps"]
        a4_zip = a4_payload["service_address"]["zip_code"]

        if a4_speed != 1000:
            errors.append(
                f"A4 must request 1000 Mbps, found {a4_speed}."
            )

        if str(a4_zip) != "99904":
            errors.append(
                f"A4 must use ZIP 99904, found {a4_zip}."
            )

        if a4_speed == 1000 and str(a4_zip) == "99904":
            print("A4 configuration: OK (ZIP 99904, 1000 Mbps)")

    except Exception:
        errors.append("Unable to validate A4 configuration.")

    # 5. Display scenario groups.
    print("\n[5/5] Scenario group distribution...")

    for group, count in sorted(group_counts.items()):
        print(f"{group}: {count}")

    print("\n==========================================")

    if errors:
        print("PREFLIGHT FAILED")

        for error in errors:
            print(f"- {error}")

        print("\nResolve the issues before running regression.")
        return False

    print("PREFLIGHT PASSED")
    print("Regression payloads are ready for execution.")

    return True


if __name__ == "__main__":
    success = run_preflight()
    raise SystemExit(0 if success else 1)