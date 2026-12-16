# Internet Order Automation Platform

A browser automation platform for processing internet service orders through an authorized US telecom simulator. It converts agent-provided order details into a guided browser workflow, tracks execution, requests operator decisions, and captures the portal-generated order ID.

**Developer:** Naveen Kumar M  
**Repository:** [Internet_order_client_Automation](https://github.com/NAVEENMATHIVANAN/Internet_order_client_Automation)

## 1. Execution modes

| Mode | Description |
| --- | --- |
| Managed browser (current primary mode) | FastAPI launches Playwright in a server-managed browser. The agent uses the web dashboard without opening a visible portal tab. |
| Chrome extension | Manifest V3 client-side automation running in an existing authorized simulator tab. The extension retrieves order details from the backend and executes the workflow in that tab. |
| Interactive browser access (planned) | On-demand access to the same managed browser session for authorized manual intervention. Not implemented yet. |

The extension is not required for managed-browser execution. Do not run both engines against the same order.

## 2. Technology stack

| Layer | Technology |
| --- | --- |
| Backend | Python 3.12, FastAPI, Uvicorn |
| Validation | Pydantic |
| Database | SQLite, SQLAlchemy |
| Browser automation | Playwright, Chrome/Chromium |
| Client automation | Chrome Manifest V3, JavaScript, content scripts, service worker |
| Frontend | HTML, CSS, vanilla JavaScript |
| Live updates | WebSocket, status polling, safe screenshot preview |
| Secure input | RSA-OAEP encryption, authenticated API, temporary sensitive-input handling |
| Testing | Node.js test runner, Python tests, Playwright browser fixtures |

## 3. Architecture

```mermaid
flowchart TD
    A[Call agent] --> F[Web order form]
    F --> B[FastAPI backend]
    B --> D[(SQLite)]
    B --> P[Managed Playwright browser]
    P --> S[Authorized simulator]
    P --> W[Status events and safe screenshots]
    W --> U[Execution dashboard]
    U -->|Operator decisions| B
    E[Chrome extension] -->|Authenticated order retrieval| B
    E -->|Client-side execution| T[Existing simulator tab]
```

The managed browser and extension are alternative execution paths. The backend is responsible for order data, validation and managed execution; the extension uses its own browser-side runner.

## 4. Workflow

1. Collect customer, service address, lead ID, provider, plan and installation preferences.
2. Validate and create the order.
3. Authenticate with the simulator and start the session.
4. Fill basic information and validate the address.
5. Select customer type, provider, available plan, equipment and requested add-ons.
6. Complete account-holder qualification and required disclosures.
7. Execute the applicable EZ enrollment branch.
8. Configure installation and complete applicable secure payment and authorization steps.
9. Reconcile order details and charges; request final price approval in managed mode.
10. Submit only after required authorization and capture the actual portal-generated order ID.

### EZ enrollment branches (managed browser)

| EZ Yes | EZ No |
| --- | --- |
| Account qualification | Account qualification |
| Skip credit verification where applicable | Credit verification |
| Installation configuration | Installation configuration |
| Secure payment | Continue through applicable payment requirements |
| Authorization and final price review | Authorization and final price review |
| Operator approval, submission and confirmation | Operator approval, submission and confirmation |

Conditional stages depend on simulator responses. Unavailable selections, rejected decisions, invalid inputs and uncertain transitions must stop or request review rather than silently proceed. An uncertain final submission must not be retried automatically.

## 5. Dashboard

- Schema-driven order entry form and validation.
- Compact evidence-based execution timeline with timestamps, active/completed/pending/failure states, conditional stages and duplicate prevention.
- Live safe browser screenshots with fit/zoom/fullscreen controls.
- Workflow State, Activity and Decisions panel with WebSocket updates and independent activity scrolling.
- Pause, Resume and Stop controls for managed execution.
- Final price Confirm/Reject controls.
- Elapsed duration, actual portal order ID and sanitized log copying.
- Timeline restoration after refresh/reconnect and normal webpage scrolling.
- Preview suppression during sensitive identity/payment stages and restoration only after a verified safe destination.

## 6. Repository layout

Key paths (not an exhaustive directory listing):

```text
internet-order-client-automation/
├── backend/
│   ├── app/
│   │   ├── main.py
│   │   ├── routes/
│   │   ├── schemas/
│   │   └── services/
│   │       ├── browser_service.py
│   │       └── order_automation_service.py
│   ├── requirements.txt
│   └── .env                  # Local only; never commit
├── extension/
│   ├── manifest.json
│   ├── background.js
│   ├── content.js
│   ├── api.js
│   ├── popup.html
│   ├── popup.js
│   ├── popup.css
│   └── automation/
│       ├── lifecycle.js
│       ├── portal.js
│       ├── session.js
│       ├── secure-input.js
│       └── engine/
├── tests/
│   ├── run-scenario-suite.ps1
│   ├── create-test-orders.ps1
│   ├── browser-acceptance.mjs
│   └── test_client_secure_input.py
└── README.md
```

The managed frontend includes `index.html`, `app.js`, `dashboard.html`, `dashboard.js` and `app.css`, served under `/static/`. Managed runtime and frontend integration tests are also maintained in the current project.

## 7. Local installation (Windows PowerShell)

### Prerequisites

- Python 3.12
- Node.js (a supported LTS release for extension tests)
- Google Chrome
- Git
- Authorized simulator credentials and synthetic test data

### Clone and install

```powershell
git clone https://github.com/NAVEENMATHIVANAN/Internet_order_client_Automation.git
cd Internet_order_client_Automation
py -3.12 -m venv .venv
& .\.venv\Scripts\python.exe -m pip install --upgrade pip
& .\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
& .\.venv\Scripts\python.exe -m playwright install chromium
```

For an existing checkout, use its existing virtual environment and skip cloning. If dependency resolution fails, inspect the current requirements file for conflicting pins before changing dependencies.

### Configure environment

Create or update `backend/.env` locally. Preserve existing database, encryption-key and other project-specific settings. Example managed-browser settings:

```dotenv
PORTAL_URL=https://lemon-forest-0915c3c1e.6.azurestaticapps.net/allconnect/
AUTOMATION_HEADLESS=true
AUTOMATION_BROWSER_CHANNEL=chrome
AUTOMATION_VIEWPORT_WIDTH=1920
AUTOMATION_VIEWPORT_HEIGHT=1080
SIMULATOR_AUTO_LOGIN=true
SIMULATOR_PASSWORD=<authorized-simulator-password>
SECURE_API_TOKEN=<random-local-development-token>
```

Replace placeholders locally. Set `SIMULATOR_USERNAME` if required by the simulator. Disable automatic login if not configured. Generate a development token using:

```powershell
& .\.venv\Scripts\python.exe -c "import secrets; print(secrets.token_urlsafe(48))"
```

Use the project's configured RSA key pair for encrypted inputs. Ensure the public and private keys match; never commit the private key. Follow the current repository's key configuration rather than replacing an existing pair blindly.

## 8. Run the managed-browser application

From the repository root:

```powershell
cd backend
$env:AUTOMATION_HEADLESS="true"
$env:AUTOMATION_VIEWPORT_WIDTH="1920"
$env:AUTOMATION_VIEWPORT_HEIGHT="1080"
& ..\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

| Resource | URL |
| --- | --- |
| Order entry | http://127.0.0.1:8000/static/ |
| API documentation | http://127.0.0.1:8000/docs |
| Health check | http://127.0.0.1:8000/health |

Open the order entry page, enter authorized synthetic details, select the required plan and enrollment options, and click **Send Order**. The dashboard opens for the created order. Monitor the timeline and preview, respond to decisions, and verify the returned portal order ID. Do not use real payment or identity data for simulator tests.

For visible-browser debugging, stop the server and set `AUTOMATION_HEADLESS=false` before restarting. This affects newly launched browsers, not existing sessions.

## 9. Run the Chrome extension

Keep the backend running on port 8000.

1. Open `chrome://extensions/` in Chrome.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the repository's `extension` directory.
4. Pin Internet Order Automation to the toolbar.
5. Create a synthetic order using the API documentation or the existing test-order script. Do not start managed execution for that order.
6. Open the authorized simulator at `https://lemon-forest-0915c3c1e.6.azurestaticapps.net/allconnect/` and authenticate as required.
7. Open the extension popup, enter the internal order ID and click **Check Backend Connection**.
8. Enter the configured API token and click **Retrieve Order**.
9. Click **Connect Active Portal**, then **Prepare Automation**.
10. For authorized simulator testing, enable synthetic mode and supply required test-only inputs. Click **Start Automation**.
11. Respond to applicable decisions and monitor Activity. Verify the actual confirmation ID when the supported flow completes.

Use Stop Automation to cancel and Reset Session to clear the extension session as appropriate. Reload the unpacked extension after changing its files. The extension's synthetic workflow and approval behavior are separate from the managed dashboard; do not assume identical coverage.

## 10. API integration

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/health` | Backend health |
| POST | `/api/orders/create` | Create validated order |
| GET | `/api/client-automation/orders/{order_id}` | Authenticated extension order retrieval |
| POST | `/api/orders/{order_id}/pause` | Request managed pause |
| POST | `/api/orders/{order_id}/resume` | Resume managed execution |
| POST | `/api/orders/{order_id}/stop` | Cancel managed execution |

Use `/docs` for the current request schemas and remaining start, status, decision and secure-input endpoints. WebSocket events deliver execution progress and decision updates. Do not send identity or payment secrets in ordinary order creation payloads.

## 11. Testing

Run from the repository root. The existing scenario runner uses local browser fixtures and covers extension lifecycle, secure-input API and browser acceptance cases.

```powershell
powershell -ExecutionPolicy Bypass -File tests/run-scenario-suite.ps1
```

To run the Node regression tests independently:

```powershell
node --experimental-vm-modules --test tests/phase9-*.test.mjs
```

To run the RSA API regression independently:

```powershell
$env:PYTHONPATH="backend"
& .\.venv\Scripts\python.exe tests/test_client_secure_input.py
```

To run the extension browser acceptance fixture independently:

```powershell
$env:CHROME_CHANNEL="chrome"
$playwrightPath=".venv/Lib/site-packages/playwright/driver/package"
node tests/browser-acceptance.mjs $playwrightPath --synthetic --non-ez --full-extension
```

With the backend running, the existing synthetic-order creation script can be used after reviewing its parameters and payloads:

```powershell
Get-Content tests/create-test-orders.ps1
powershell -ExecutionPolicy Bypass -File tests/create-test-orders.ps1
```

Review the current runner for additional managed-runtime and frontend integration commands. Use unique lead IDs for test orders. Fixture tests do not establish live provider availability or production readiness.

## 12. Troubleshooting

| Issue | Check |
| --- | --- |
| Backend not reachable | Confirm Uvicorn is running and `/health` responds. |
| Module import failure | Launch from `backend` using `app.main:app` and the project virtual environment. |
| Browser launch failure | Check Chrome installation and Playwright browser installation. |
| Extension cannot connect | Check active simulator URL, site permissions, extension reload and API token. |
| Authentication required | Check authorized simulator credentials and auto-login settings. |
| Secure-input error | Check matching RSA keys and required test fields. Do not bypass validation. |
| Preview unavailable | Check workflow state; sensitive-stage suppression is intentional. |
| Old frontend displayed | Hard refresh with Ctrl+Shift+R. |
| Uncertain submission | Review portal status manually; do not retry blindly. |

Managed backend logs are rotated locally under `backend/logs/` in the reported current implementation. From `backend`, inspect the latest sanitized log:

```powershell
$latest = Get-ChildItem .\logs -Filter *.log -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($latest) { Get-Content $latest.FullName -Tail 100 -Wait }
```

## 13. Security and operational boundaries

- Authorized simulator and synthetic identity/payment inputs only for automated credit, payment and submission tests.
- Keep tokens, passwords, private keys, customer records, database files, logs and screenshots out of Git.
- Never persist raw card numbers or CVV; exclude sensitive identity and payment data from logs and previews.
- Preserve explicit operator decisions, safe destination checks and duplicate-submission protections.
- Use order-scoped browser sessions and access controls; validate isolation before concurrent deployment.
- Local development token authentication is not a substitute for production user authentication and authorization.
- Do not expose the development server or browser debugging endpoints publicly.

## 14. Current status and roadmap

Reported live simulator verification: both managed EZ Yes and EZ No workflows completed with portal-generated order IDs. The extension has also completed a live simulator order in earlier development. Reported regression tests cover lifecycle, secure inputs, browser fixtures and managed dashboard behavior. The compact 12-milestone timeline was tested at 1920×1080, 1440×900 and 1366×768.

Remaining work:

- **Next: on-demand interactive browser access.** Keep the dashboard as the default interface; provide authorized access to the same active managed browser session when intervention is necessary.
- Validate additional plan, TV/NOW TV/phone, equipment and installation combinations against actual simulator availability.
- Test concurrent orders, session isolation, cancellation and recovery.
- Prepare secure deployment with HTTPS, authentication, monitoring, persistent storage and fixed public IP where required.

### Planned interactive access design

Playwright cannot toggle an existing headless browser into headed mode. A candidate design is to launch a headed browser on an isolated virtual display (Linux), stream it through an authenticated noVNC gateway, and keep it invisible on the agent's desktop until requested. Pause automation at a verified safe checkpoint before granting manual control; revoke access before resuming. Prevent interactive access during protected stages, isolate each order, expire access grants, and preserve submission locks. This requires implementation and validation; it is not part of the current release.

