# Client workflow parity

Reference: local `backend/app/services/browser_service.py` (6,363 lines). Simulator: `lemon-forest-0915c3c1e.6.azurestaticapps.net`.

### Secure simulator Start payload (0.6.0)

Retrieve and prepare the order, enable synthetic mode, fill the required masked popup fields, and select Start. The popup builds this internal JSON shape automatically; there is no JSON entry field. Each placeholder is a separate Base64 RSA-OAEP SHA-256 ciphertext using `GET /api/secure-data/public-key`.

```json
{
  "order_id": "<prepared order ID>",
  "encrypted_identity": {"encrypted_ssn": "<RSA>", "encrypted_dob": "<RSA>"},
  "encrypted_payment": {
    "encrypted_card_type": "<RSA>",
    "encrypted_card_number": "<RSA>",
    "encrypted_cardholder_name": "<RSA>",
    "encrypted_expiry_month": "<RSA>",
    "encrypted_expiry_year": "<RSA>"
  },
  "encrypted_cvv": "<RSA>"
}
```

For non-EZ, the form requires identity and makes the conditional test card optional. For EZ, the form requires the test card and never displays identity. Card collection requires confirmation that billing matches the service address. Separate billing addresses stop for review because the Python implementation does not verify alternate address fields. On Start the popup clears plaintext controls before public-key fetch/encryption. After stage consent, the worker POSTs only relevant encrypted fields as `{"synthetic_authorized":true,...}` to `/api/client-automation/orders/{order_id}/simulator-input/{credit|payment}` using the existing bearer token.

### Audit of the 69 original cases

Inventory: two base cases and seven WebSocket cases from the backend regression handoff, plus 60 named cases from the Python registry. “Supported” below means code/fixture coverage, **not live verification of every trigger**.

| IDs | Client handling | Limits |
| --- | --- | --- |
| Base 1–2 | Non-EZ credit and EZ checkout through simulated confirmation | Both exercised in intercepted Chromium; live account/receipt markup unverified |
| A1 | Popup lists actual suggestions, or rejects and stops | Chromium address mismatch/explicit selection |
| A2 | Fills unit details when supplied, handles recognized address suggestions | Standalone missing-unit validation is manual; no verified selector |
| A3–A4 | Offered provider and plan callbacks | Node tests exercise alternative choices |
| C1–C4 | Existing account, past-due stop, moving-service choice, name correction | Node covers recognized post-qualification popups. Unexpected/early qualification messages remain fail-closed as in the Python guard |
| C5 | Uses the order's account-holder response; separate address and unknown role/consent conditions stop | No invented account-holder confirmation dialog |
| WS1–WS7 | Functional delivery replaced by extension session/activity, in-memory choices, cancellation and navigation binding | Python WebSocket wire protocol is **not** implemented in the extension |
| P1, P6, P9, P10, P12, P15 | Final charge and selection reconciliation | A verified final price change requires explicit synthetic approval; unsupported charge layouts and inconsistent totals stop. Live variants not asserted |
| P2, P8, P11, P13 | Offers available plans when exact selection is unavailable or ambiguous; matches Gigabit variants | Does not silently adopt a preselected lower speed |
| P3–P4 | Known unavailable add-ons stop | No substitutes without a supported portal decision |
| P5, P7 | Available equipment alternatives and bounded plan replacement | Existing Node flows exercised |
| P14 | Call-for-pricing stops for manual review | No invented price |
| I1–I3 | Pro-install alternative with explicit appointment choice, delayed-date decision, self-install-only review | Live date availability and self-install selector unsupported |
| K1–K4, K6 | Synthetic credit approval, decline, deposit, identity/age review | Browser fixtures verify approval/decline; other outcomes are pattern-based, not live-proven |
| K5 | Credit-service failure stops for review | No automated credit rerun |
| K7, K18, K20 | Test payment, one explicitly authorized transient retry, bounded delayed-result wait | Browser verifies payment/retry; no live delayed-payment evidence |
| K8–K17, K19, K21 | Stops on non-transient card errors, billing mismatches, lockouts, persistent outage and insufficient funds | Uses portal messages; no bypass or replacement with real credentials |
| T1–T2 | Bounded frame discovery and authorized rebind | Failed checkout frame without a verified destination stops; no speculative retry |
| T3, T7 | Expired session/maintenance stop safely | No automatic relogin or unverified refresh |
| T4–T6 | Recognized promotion dismissal, known selector variants, explicit extra-disclosure choice | Unknown layouts stop; no generic cross-origin injection |
| S1–S5 | Placement failure/missing-ID review, delayed wait, duplicate lock, mismatch review | Native fixture confirms exactly one Submit and Place; distinct live receipt markup/delays remain unverified |

All implemented Python decision categories use the popup broker: address, provider/plan, qualification/name correction, account/service, equipment, disclosures, installation and appointment, payment retry/review, final price and synthetic submission. An in-memory, single-use decision ID survives popup reopening. Closing the popup does not answer it. Stop, tab invalidation or expiry revokes it. Unexpected or unsupported layouts are not assigned guessed actions.

| Python function / branch | JavaScript equivalent | Status | Mock verification | Live verification | Remaining work |
| --- | --- | --- | --- | --- | --- |
| `_login_and_start`, basic field entry in `_fill_basic_information` | `runner.js`, `customer.js` | Existing baseline preserved | Portal regression passes | Previously verified; not rerun | Simulator login remains manual |
| Address validation, `_address_dialog`, `_get_address_suggestions`, `_select_address_suggestion` | `address.js`, `decision.js`, navigation grants | Matched and mismatch flows; explicit suggestion or rejection; revalidate before click | Matched, accepted, rejected, ambiguous/stale and aborted cases pass; callback injected | Not run | Confirm live popup markup and same-/new-document transition |
| `_select_customer_type` | `address.js`, `recommendations.js`, `runner.js` | NEW/TRANSFER, verified Forward, existing-service decision, unique visible gold table on a Recommendations route (no dependency on simultaneous outer heading) | NEW, TRANSFER checkbox, existing-service callback, real Chromium nested/delayed frame and headingless destination | Login gate only | Confirm live frame and popup markup |
| `_detect_available_providers`, `_select_provider_and_plan`, `_select_internet_plan_from_catalogue` | `provider.js`, `plan.js` | Same-origin frame discovery, SVG/metadata provider matching, exact plan or explicit selection, unavailable/replacement loop, checkout-entry verification | Provider/frame replacement, inaccessible frame exclusion, exact/alternative plans, replacement approval/rejection, cancellation and checkout passed | Not run | Live SVG and frame verification; pricing/maintenance/promotion variants not exercised |
| `_checkout_and_account` through Account Holder Forward | `checkout.js`, `post-checkout.js` | Continuous checkout with bound resume. Revalidates account controls before authorized Forward; authorized non-EZ synthetic flows redeem their prepared fixture at Credit Check | Earlier checkout and Stop tested; Account Holder Forward exercised in Chromium with synthetic pages and replacement iframes | Not run | Live qualification markup and binding |
| Post-Forward qualification helpers | `post-checkout.js` | Three name-correction attempts, account/service choices, past-due acknowledgement and stop. Cancel and past-due do not click portal controls. | Dedicated synthetic fixtures for all four popup types | Not run | Verify actual popup markup and full-document handoffs |
| Credit, installation and payment | `post-checkout.js`, `synthetic.js` | Scope synthetic credit/card entry, shipping/pro install, offered appointment and delay/alternative decisions; ordinary mode retains credit/payment boundaries | Native-DOM non-EZ credit approval/decline, direct review, EZ/non-EZ test cards, deposit stop, transient payment retry; Node pro alternate time and zero-payment recognition | Not run | Verify live approved fixtures, billing/card layouts, and remaining portal variants |
| Final review and portal order ID | `post-checkout.js`, `reconciliation.js`, `synthetic.js` | Reconcile plan, installation and charge totals; one synthetic decision binds the reviewed terms and disclosure; verify Summary before Place and require receipt ID | Chromium covers compact pricing, changed/unknown earlier prices, document replacement, Cancel, changed Summary, and missing ID | Login gate only | Verify actual live catalogue, summary and receipt; unsupported layouts stop for review |

Start Automation continues through checkout when supported data is present. Existing `CHECKOUT_ENTRY` and `ACCOUNT_HOLDER_VERIFIED` checkpoints allow authenticated resume in the bound document at the expected stage. Ordinary mode stops for credit/payment or after final price approval. Explicit synthetic mode on 0915 enables fixed test fixtures and separately authorized simulated submission; it does not accept real identity or payment credentials. Choices and contact data stay in memory.

### Scenario inventory for the remaining boundary

- Implemented routes: `ADDON_UNAVAILABLE` (stop), `EQUIPMENT_STOCK` (explicit choice), `ADDITIONAL_DISCLOSURE` (acknowledge or stop). The latter two have local decision mocks; none have live verification.
- Mock-tested, not live-tested: `CUSTOMER_NAME_MISMATCH`, `CUSTOMER_ACCOUNT_EXISTS`, `CUSTOMER_PAST_DUE`, and both placements of `CUSTOMER_EXISTING_SERVICE`. Past-due acknowledgement is extension-only; the order does not continue.
- Implemented but not directly fixture-tested: `INSTALLATION_DATE_DELAY`, `SELF_INSTALL_ONLY`, `INSTALLATION_ALTERNATIVE`. Separate mailing and shipping remain unsupported: Python stops explicitly because verified selectors do not exist. The API does not retrieve separate address payloads.
- Credit (K1–K6): non-EZ fills the scoped SSN/DOB inputs only with a fixed synthetic fixture and consent; verifies all three approval indicators. Decline, deposit, identity/age restrictions and unavailable credit service stop for review (no second credit attempt). The live mapping from the fixed fixture to a provider-approved result is unverified.
- Payment (K7–K21): no-prepayment Forward, fixed-card selection/validation, conditional billing consent and one explicitly authorized retry of a transient failure. Deposit, insufficient funds, expired/invalid card, CVV, billing mismatches, unsupported type, missing holder, lockout and persistent failures stop; an unverified alternate billing address is not populated. A longer result wait covers delayed payment; individually enumerated live error fixtures remain unverified.
- `FINAL_ORDER_REVIEW` / `FINAL_PRICE_CONFIRMATION`: mock-tested with labeled reconciliation rows and an explicit Read checkbox. Missing selection evidence (including legacy resume), unknown markup, or discrepancy → `FINAL_RECONCILIATION_REVIEW` or `FINAL_AUTHORIZATION_UNAVAILABLE`, never approval.
- Other original identifiers: `SIMULATOR_LOGIN` remains manual; `PORTAL_MAINTENANCE` stops for review; `A3` uses the explicit missing-provider choice; `PLAN_SELECTION` and `PLAN_UNAVAILABLE` use the mock-tested catalogue and replacement callbacks; `PLAN_PRICING_UNAVAILABLE` stops for review. Submission (S1–S5) requires verified review, one explicit final authorization, Submit → Order Summary → Place → confirmation, and a duplicate lock. Negative receipt text, missing ID and conflicting displayed Internet plan go to review or fail closed. Supported receipt routes must remain under the existing 0915 portal scope.

Known differences: only supported same-origin frames are accessed; no cross-origin frame injection. Expired sessions and maintenance stop for manual review rather than reloading automatically. `PLAN_PRICING_UNAVAILABLE` stops for review. The Python fallback Internet-link branch is not migrated: its preceding catalogue wait already requires visible Details buttons.

Navigation: runner destination waits are bounded to 60 seconds and worker grants to 66 seconds, including same-document confirmation or authorized replacement. Only an expected stage in the bound tab can resume; blocked, expired, ambiguous or unsupported layouts are not treated as success.

Verification command: `powershell -ExecutionPolicy Bypass -File tests/run-scenario-suite.ps1`. It runs 24 Node regressions, one real-RSA API test, twelve intercepted Chromium workflows and two unpacked MV3 extension lifecycles. The MV3 cases run the actual popup, content script and worker against isolated portal and RSA backend fixtures, including compact review and approval across Summary and receipt document replacement. No external transactions or live portal claims. Use Playwright's installed Chromium for the MV3 runs or set `EXTENSION_CHROMIUM_PATH` to a compatible Chromium executable.
