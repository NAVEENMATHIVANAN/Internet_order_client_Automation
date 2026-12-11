import json
from collections import Counter
from datetime import datetime
from pathlib import Path

from backend.tests.regression.scenario_registry import (
    get_scenario,
    list_scenario_ids,
)


# Only mark a scenario VERIFIED when its behaviour has
# already been confirmed through the project work.

VERIFIED_SCENARIOS = {
    "A1": "Address suggestions and caller selection verified.",
    "A2": "Missing apartment unit handling verified.",
    "A3": "Unavailable provider and alternative selection verified.",
    "A4": "Unavailable requested plan and caller selection verified.",
}

PARTIALLY_IMPLEMENTED = {
    "I1": "Professional installation alternative decision exists; full scenario regression not confirmed.",
    "I2": "Installation date handling exists; delayed availability scenario not confirmed.",
    "I3": "Installation option handling exists; self-install-only scenario not confirmed.",
}

INFRASTRUCTURE_ONLY = {
    "P1": "General portal-message and result infrastructure exists; price discrepancy handling not verified.",
    "P2": "General decision infrastructure exists; promotion expiry handling not verified.",
    "P3": "General decision infrastructure exists; unavailable phone add-on handling not verified.",
    "P4": "General decision infrastructure exists; unavailable TV add-on handling not verified.",
    "P5": "General decision infrastructure exists; equipment stock handling not verified.",
    "P6": "General portal-message infrastructure exists; price reduction handling not verified.",
    "P7": "General portal-message infrastructure exists; disappearing plan handling not verified.",
    "P8": "General plan-selection infrastructure exists; incorrect preselection handling not verified.",
    "P9": "General portal-message infrastructure exists; unexpected fee handling not verified.",
    "P10": "Installation workflow exists; installation price discrepancy handling not verified.",
    "P11": "Duplicate-plan selection policy exists; portal integration not verified.",
    "P12": "Autopay qualification fields exist; conditional pricing handling not verified.",
    "P13": "Plan matching policy exists; renamed plan handling not verified.",
    "P14": "Provider selection exists; call-for-pricing handling not verified.",
    "P15": "General price verification infrastructure exists; monthly-total discrepancy handling not verified.",
}

TECHNICAL_INFRASTRUCTURE = {
    "T1": "Frame loading behaviour not independently verified.",
    "T2": "Retry behaviour not independently verified.",
    "T3": "Session recovery behaviour not independently verified.",
    "T4": "Popup handling not independently verified.",
    "T5": "Changed layout and selector recovery not independently verified.",
    "T6": "Additional mandatory disclosure handling not independently verified.",
    "T7": "Maintenance handling not independently verified.",
}


def classify_scenario(scenario_id: str) -> dict:
    if scenario_id in VERIFIED_SCENARIOS:
        return {
            "coverage": "VERIFIED",
            "details": VERIFIED_SCENARIOS[scenario_id],
        }

    if scenario_id in PARTIALLY_IMPLEMENTED:
        return {
            "coverage": "PARTIALLY_IMPLEMENTED",
            "details": PARTIALLY_IMPLEMENTED[scenario_id],
        }

    if scenario_id in INFRASTRUCTURE_ONLY:
        return {
            "coverage": "INFRASTRUCTURE_ONLY",
            "details": INFRASTRUCTURE_ONLY[scenario_id],
        }

    if scenario_id in TECHNICAL_INFRASTRUCTURE:
        return {
            "coverage": "NOT_VERIFIED",
            "details": TECHNICAL_INFRASTRUCTURE[scenario_id],
        }

    if scenario_id.startswith("C"):
        return {
            "coverage": "NOT_VERIFIED",
            "details": "Customer qualification scenario needs implementation verification.",
        }

    if scenario_id.startswith("K"):
        return {
            "coverage": "NOT_VERIFIED",
            "details": "Credit or payment scenario needs implementation verification.",
        }

    if scenario_id.startswith("S"):
        return {
            "coverage": "NOT_VERIFIED",
            "details": "Post-submission scenario needs implementation verification.",
        }

    return {
        "coverage": "NOT_VERIFIED",
        "details": "No verified implementation evidence recorded.",
    }


def build_coverage_report() -> dict:
    scenario_ids = list_scenario_ids()

    results = []
    group_counts = Counter()
    coverage_counts = Counter()

    for scenario_id in scenario_ids:
        scenario = get_scenario(scenario_id) or {}
        classification = classify_scenario(scenario_id)

        group = scenario.get("group", "UNASSIGNED")
        coverage = classification["coverage"]

        group_counts[group] += 1
        coverage_counts[coverage] += 1

        results.append({
            "scenario_id": scenario_id,
            "group": group,
            "coverage": coverage,
            "details": classification["details"],
            "expected_stage": scenario.get("expected_stage"),
            "expected_outcome": scenario.get("expected_outcome"),
        })

    return {
        "report_type": "SCENARIO_COVERAGE_AUDIT",
        "generated_at": datetime.now().astimezone().isoformat(),
        "total_scenarios": len(results),
        "coverage_summary": dict(coverage_counts),
        "group_summary": dict(group_counts),
        "scenarios": results,
    }


def save_coverage_report(report: dict) -> str:
    report_dir = Path(__file__).resolve().parent / "reports"
    report_dir.mkdir(parents=True, exist_ok=True)

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    path = report_dir / f"coverage_audit_{timestamp}.json"

    with path.open("w", encoding="utf-8") as file:
        json.dump(report, file, indent=4, ensure_ascii=False)

    return str(path)


def main():
    report = build_coverage_report()

    print("\n========== SCENARIO COVERAGE AUDIT ==========")
    print(f"Total scenarios: {report['total_scenarios']}")

    for status, count in sorted(
        report["coverage_summary"].items()
    ):
        print(f"{status}: {count}")

    print("\nScenario groups:")

    for group, count in sorted(report["group_summary"].items()):
        print(f"{group}: {count}")

    print("\nScenario details:")

    for item in report["scenarios"]:
        print(
            f"{item['scenario_id']:5} | "
            f"{item['coverage']:24} | "
            f"{item['details']}"
        )

    report_path = save_coverage_report(report)

    print("\n=============================================")
    print(f"Coverage report saved: {report_path}")
    print("Audit completed. This is not an execution report.")


if __name__ == "__main__":
    main()