# Internet Order Automation — Agent Instructions

## Objective
Complete remaining regression scenarios using minimal changes and token-efficient execution.

## Preserve existing functionality
- Base cases 1–2, A1–A4, C1–C5 and WS1–WS7 are user-confirmed working.
- Preserve REST contracts, WebSocket events, session management and final submission workflow.
- Never overwrite unrelated user changes or perform unnecessary refactoring.

## Portal handling
- Detect actual visible popups, alerts, warnings and validation messages.
- Return actual portal information through existing API and WebSocket mechanisms.
- Informational messages: notify, acknowledge safely and continue.
- Decision-required messages: publish actual options and required inputs, pause, validate caller response, apply it and resume the same browser session.
- Blocking messages: return actual portal information and appropriate terminal status.
- Unknown messages: inspect and classify before proceeding.
- Never invent portal messages, options, prices or successful outcomes.
- Never hardcode scenario ZIP codes into production handlers.

## Implementation
- Reuse existing decision_callback, event_callback, session manager and decision schemas.
- Reuse shared handlers across related scenarios.
- Reacquire active frames and locators when necessary.
- Verify field values and page transitions.
- Use bounded retries for safe, recoverable operations.
- Never blindly retry payment or final order submission.
- Do not add a new final submission confirmation gate.
- Do not bypass provider validation.

## Testing
- Use the existing regression registry as the source of truth.
- Execute only authorized simulator tests.
- Never submit real orders or payments.
- Complete each scenario group before proceeding.
- Run syntax checks, preflight, targeted tests and representative existing regression cases.
- Strengthen missing assertions without weakening existing tests.
- Mark PASS only with runtime evidence and assertions.
- Distinguish PASS, FAIL, BLOCKED and NOT_RUN.

## Token optimization
- Inspect only relevant methods using targeted searches.
- Avoid repeatedly reading entire source files.
- Exclude dependencies, virtual environments, caches and generated artifacts.
- Use minimal patches and concise terminal output.
- Do not reproduce complete source files in responses.
- Limit debugging to three focused attempts per blocker before recording evidence.
- Maintain REGRESSION_PROGRESS.md after each implementation group.
- Stop safely before exceeding available context or usage limits.
- Resume from recorded progress instead of repeating analysis.

## Security
- Never expose credentials, SSNs, card numbers, CVVs or API keys.
- Never print .env contents.
- Redact sensitive portal information before publishing or logging.
- No production deployment or Git push without approval.

## Execution order
P1–P15 → I1–I3 → K1–K21 → T1–T7 → S1–S5 → final regression verification.

Report only changed files, scenario results, blockers and next actions.