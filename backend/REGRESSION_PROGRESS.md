# Regression Progress

## User-confirmed working
- Base cases: 2/2
- Address scenarios A1–A4: 4/4
- Customer qualification C1–C5: 5/5
- WebSocket scenarios WS1–WS7: 7/7

## Remaining groups

| Group | Total | Verified | Status |
|---|---:|---:|---|
| P1–P15 | 15 | 0 | NOT_RUN |
| I1–I3 | 3 | 0 | NOT_RUN |
| K1–K21 | 21 | 0 | NOT_RUN |
| T1–T7 | 7 | 0 | NOT_RUN |
| S1–S5 | 5 | 0 | NOT_RUN |

Remaining scenarios: 51.

## Pending technical work
- Verify C4 corrected-name database persistence after confirmed portal acceptance.
- Verify installation alternative handling.
- Add missing regression assertions.
- Preserve existing working workflows.

## Current task
Start with P1–P15. Inspect existing implementation and scenario registry, identify reusable handlers, implement minimal changes and verify against the authorized simulator.

## Changed files
None for the remaining scenario groups yet.

## Test evidence
Previous working scenarios are user-confirmed. Fresh runtime regression verification is pending.

## Blockers
None recorded yet.

## Next action
Run preflight and begin plan and pricing exception implementation.

## P-group implementation update (2026-12-10)
- Status: IMPLEMENTED_NOT_RUN (runtime verification pending).
- Changed: `app/services/browser_service.py` now has structured portal conditions, actual portal-message propagation, validated equipment alternatives, add-on and plan-pricing handling, and credit/payment outcome mapping.
- Evidence: preflight passed; compileall passed; focused handler assertions passed.
- Blocker: no authorized local simulator is listening on port 8000; pytest is not installed in the selected venv.

## Remaining-group implementation update (2026-12-10)
- I1-I3: delayed-date caller decision, self-install-only structured review, and existing installation alternative handling added.
- K1-K21: explicit credit/payment portal-text outcome mapping added without logging secure inputs.
- T1-T7: bounded frame reacquisition with maintenance/session/promotion interruption handling added; additional disclosure decisions use actual portal text.
- S1-S5: final confirmation diagnostics now classify actual duplicate, placement, missing-ID, and order-detail mismatch messages.
- Validation: all 51 remaining scenario IDs now have status assertions. Runtime execution is still NOT_RUN until the authorized simulator is available.

## Runtime verification update (2026-12-10)
- Connectivity: FastAPI `127.0.0.1:8000` reachable; `/docs` returned HTTP 200.
- Automatic simulator login: PASS; credentials were read from environment configuration without exposure, and no username was required by the actual page.
- A1 runtime: PASS workflow evidence. Actual popup message and three actual address options were returned; caller selected an option; the same browser session resumed and reached `ORDER_PLACED` with a portal order ID.
- Assertion correction: A1/A3/A4 now assert terminal outcomes after their required caller decisions; dismissed address popups clear cached portal text.
- Remaining groups: NOT_RUN pending continuation from this verified A1 runtime.
