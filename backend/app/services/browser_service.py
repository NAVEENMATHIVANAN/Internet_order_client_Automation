from __future__ import annotations
import os, re, json, random, time
from urllib.parse import urlsplit
from html import unescape
from pathlib import Path
from typing import Any
from dotenv import load_dotenv
from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeoutError

load_dotenv()
PORTAL_URL = os.getenv('PORTAL_URL', 'https://lemon-forest-0915c3c1e.6.azurestaticapps.net/allconnect')
AUTHORIZED_SIMULATOR_ORIGIN = 'https://lemon-forest-0915c3c1e.6.azurestaticapps.net'
DATA_DIR = Path('portal_data')
DATA_DIR.mkdir(exist_ok=True)

STATE_NAMES = {
'AL':'Alabama','AK':'Alaska','AZ':'Arizona','AR':'Arkansas','CA':'California','CO':'Colorado','CT':'Connecticut','DE':'Delaware','DC':'District Of Columbia','FL':'Florida','GA':'Georgia','HI':'Hawaii','ID':'Idaho','IL':'Illinois','IN':'Indiana','IA':'Iowa','KS':'Kansas','KY':'Kentucky','LA':'Louisiana','ME':'Maine','MD':'Maryland','MA':'Massachusetts','MI':'Michigan','MN':'Minnesota','MS':'Mississippi','MO':'Missouri','MT':'Montana','NE':'Nebraska','NV':'Nevada','NH':'New Hampshire','NJ':'New Jersey','NM':'New Mexico','NY':'New York','NC':'North Carolina','ND':'North Dakota','OH':'Ohio','OK':'Oklahoma','OR':'Oregon','PA':'Pennsylvania','RI':'Rhode Island','SC':'South Carolina','SD':'South Dakota','TN':'Tennessee','TX':'Texas','UT':'Utah','VT':'Vermont','VA':'Virginia','WA':'Washington','WV':'West Virginia','WI':'Wisconsin','WY':'Wyoming'}

class AddressSelectionDeclined(Exception):
    pass


class CallerRejectedOrder(Exception):
    """Raised when the caller rejects the final order pricing."""
    pass


class PortalCondition(Exception):
    """A portal condition with a safe, structured automation result."""

    def __init__(self, *, status, scenario, stage, message,
                 portal_message=None, options=None):
        super().__init__(message)
        self.status = status
        self.scenario = scenario
        self.stage = stage
        self.message = message
        self.portal_message = portal_message
        self.options = options or []


class BrowserService:
    """Full portal workflow runner. Login is entered manually; all later pages are driven from order data."""
    def __init__(self):
        self.playwright = None
        self.browser = None
        self.context = None
        self.page = None
        self.steps: list[str] = []
        self._run_succeeded = False
        self._sensitive_data_active = False
        self._last_portal_message = None
        self.event_callback = None
        self.pause_callback = None
        self.order_id = None
        self.preview_path = None

    def _pause_checkpoint(self):
        if callable(self.pause_callback):
            self.pause_callback()

    def _update_live_preview(self):
        if not callable(self.event_callback) or self.preview_path is None:
            return
        if not self.page or self._sensitive_data_active:
            try:
                self.preview_path.unlink(missing_ok=True)
            except OSError:
                pass
            self._publish_automation_event(
                self.event_callback,
                "browser_preview",
                available=False,
                protected=bool(self._sensitive_data_active),
            )
            return
        try:
            self.page.screenshot(path=str(self.preview_path), full_page=False)
            self._publish_automation_event(
                self.event_callback,
                "browser_preview",
                available=True,
                protected=False,
            )
        except Exception:
            self._publish_automation_event(
                self.event_callback,
                "browser_preview",
                available=False,
                protected=False,
            )

    def _step(self, name: str):
        self._pause_checkpoint()
        self.steps.append(name)
        print(f'[AUTOMATION] {name}')

        self._publish_automation_event(
            self.event_callback,
            "automation_progress",
            stage=name,
            message=name,
        )
        self._update_live_preview()

    def _read_portal_message(self, root=None) -> str | None:
        """
        Read actual visible portal messages from the supplied page or frame.
        Defaults to the parent page to preserve existing callers.
        """
        target = root if root is not None else self.page

        if target is None:
            return None

        selectors = [
            '[role="alert"]',
            '[role="dialog"]',
            '.ui-dialog-content',
            '.ui-dialog',
            '.alert',
            '.error',
            '.error-message',
            '.validation-error',
            '.field-validation-error',
            '.toast',
            '.notification',
            '.message',
            '.modal.show',
        ]

        for selector in selectors:
            try:
                elements = target.locator(selector)

                for index in range(min(elements.count(), 10)):
                    element = elements.nth(index)

                    if not element.is_visible():
                        continue

                    message = element.inner_text(timeout=1500).strip()

                    if message:
                        normalized_message = " ".join(message.split())

                        if normalized_message != self._last_portal_message:
                            self._last_portal_message = normalized_message

                        return normalized_message

            except Exception:
                continue

        return None

    def _portal_condition(
        self,
        *,
        status,
        scenario,
        stage,
        message,
        root=None,
        options=None,
        safe_portal_message=None,
    ):
        """Return the actual visible portal text for a terminal condition."""
        portal_message = safe_portal_message or self._read_portal_message(root=root)
        if not portal_message and root is not None:
            portal_message = self._read_portal_message(root=self.page)
        self._last_portal_message = portal_message or self._last_portal_message
        return PortalCondition(
            status=status,
            scenario=scenario,
            stage=stage,
            message=message,
            portal_message=portal_message or self._last_portal_message,
            options=options,
        )

    def _wait_for_checkout_stage(self, pattern, timeout=30000):
        """Wait for textual stage evidence across the current/replaced frame."""
        deadline = time.monotonic() + timeout / 1000
        self._last_checkout_frame = None
        while time.monotonic() < deadline:
            for candidate in self.page.frames:
                if 'allconnect-frame' not in candidate.url or 'checkout' not in candidate.url:
                    continue
                self._last_checkout_frame = candidate
                try:
                    if pattern.search(candidate.locator('body').inner_text(timeout=500)):
                        return candidate
                except Exception:
                    continue
            self.page.wait_for_timeout(250)
        raise PlaywrightTimeoutError('Verified checkout destination was not detected.')

    def _authorization_evidence(self, frame):
        """Return verified Step 4 evidence, excluding hidden/stale payment DOM."""
        if frame is None:
            return False
        try:
            body = frame.locator('body').inner_text(timeout=500)
            heading = bool(re.search(r'ORDER\s+REVIEW|AUTHORIZATION|STEP\s*4', body, re.I))
            payment_panels = frame.locator(
                '.box.payinfo:visible, [aria-label*="Payment Information" i]:visible'
            ).count()
            sensitive_controls = frame.locator(
                'input:visible, select:visible, textarea:visible'
            ).evaluate_all("""
                fields => fields.filter(field => {
                    const label = [...(field.labels || [])].map(x => x.innerText).join(' ');
                    return /ssn|social|birth|dob|card|cvv|security|expiration|payment/i.test(
                        [field.id, field.name, field.getAttribute('aria-label'), label].join(' ')
                    );
                }).length
            """)
            authorization_read = frame.locator(
                'input[type="checkbox"]:visible'
            ).evaluate_all("""
                boxes => boxes.some(box => {
                    const label = [...(box.labels || [])].map(x => x.innerText).join(' ');
                    return /read|authorize|authorization|terms/i.test(label || box.parentElement?.innerText || '');
                })
            """)
            return heading and payment_panels == 0 and sensitive_controls == 0 and (
                authorization_read or bool(re.search(r'ORDER\s+REVIEW|AUTHORIZATION', body, re.I))
            )
        except Exception:
            return False

    def _restore_safe_preview(self, frame):
        """Leave protected mode only after verified authorization has no sensitive controls."""
        if not self._authorization_evidence(frame):
            return False
        return self._restore_preview_after_safe_document()

    def _restore_preview_after_safe_document(self):
        """Restore preview only when no accessible portal document exposes sensitive controls."""
        for candidate in self.page.frames if self.page else []:
            try:
                count = candidate.locator(
                    'input:visible, select:visible, textarea:visible'
                ).evaluate_all("""
                    fields => fields.filter(field => {
                        const label = [...(field.labels || [])].map(x => x.innerText).join(' ');
                        return /ssn|social|birth|dob|card|cvv|security|expiration|payment/i.test(
                            [field.id, field.name, field.getAttribute('aria-label'), label].join(' ')
                        );
                    }).length
                """)
                if count:
                    return False
            except Exception:
                return False
        self._sensitive_data_active = False
        self._update_live_preview()
        return True

    def _continue_payment_to_authorization(self, timeout=30000):
        """Use the portal's payment Forward control and verify Step 4."""
        frame = self._checkout_frame()

        # The portal owns this shared navigation control outside the payment
        # form.  Keep the original EZ selector and last-control semantics;
        # form ownership is not a valid discriminator for this portal.
        forward = frame.locator(
            'input[type="button"][value*="Forward"]:visible'
        ).last
        forward.wait_for(state='visible', timeout=20000)
        if not forward.is_enabled():
            raise RuntimeError('Payment Forward button is disabled.')

        diagnostics = self._payment_transition_diagnostics(frame)
        if not diagnostics['continue_visible'] or not diagnostics['continue_enabled']:
            raise RuntimeError('PAYMENT_CONTINUE_UNAVAILABLE: payment Continue is not actionable.')
        if diagnostics['invalid_required_fields']:
            raise RuntimeError('PAYMENT_VALIDATION_FAILED: required payment fields are invalid.')

        self._step('Continue from payment page to Step 4 Authorization')
        self._human_click(forward)
        try:
            deadline = time.monotonic() + timeout / 1000
            current = None
            while time.monotonic() < deadline:
                for candidate in self.page.frames:
                    if 'allconnect-frame' not in candidate.url or 'checkout' not in candidate.url:
                        continue
                    current = candidate
                    if self._authorization_evidence(candidate):
                        if not self._restore_safe_preview(candidate):
                            break
                        return candidate
                self.page.wait_for_timeout(250)
            raise PlaywrightTimeoutError('Verified Step 4 authorization evidence was not detected.')
        except PlaywrightTimeoutError:
            frame = current or getattr(self, '_last_checkout_frame', None)
            diagnostics = self._payment_transition_diagnostics(frame)
            diagnostics['detected_destination'] = 'PAYMENT' if frame else 'UNKNOWN'
            self._step(json.dumps({
                'payment_transition': 'DESTINATION_NOT_CONFIRMED',
                **diagnostics,
            }, separators=(',', ':')))
            payment_condition = self._visible_payment_condition(frame)
            if payment_condition:
                raise payment_condition
            raise self._portal_condition(
                status='PAYMENT_AUTHORIZATION_TIMEOUT',
                scenario='PAYMENT_AUTHORIZATION_TIMEOUT',
                stage='PAYMENT',
                message='Payment authorization was not verified after Continue.',
                root=frame,
                safe_portal_message='PAYMENT_AUTHORIZATION_TIMEOUT',
            )

    def _payment_transition_diagnostics(self, frame):
        diagnostics = {
            'frame_path': urlsplit(frame.url).path if frame else None,
            'top_level_path': urlsplit(self.page.url).path if self.page else None,
            'continue_visible': False,
            'continue_enabled': False,
            'invalid_required_fields': None,
            'detected_destination': 'UNKNOWN',
        }
        if frame is None:
            return diagnostics
        try:
            forward = frame.locator('input[type="button"][value*="Forward"]:visible').last
            diagnostics['continue_visible'] = forward.count() == 1 and forward.is_visible()
            diagnostics['continue_enabled'] = diagnostics['continue_visible'] and forward.is_enabled()
            diagnostics['invalid_required_fields'] = frame.locator(
                'input:visible[required], select:visible[required], textarea:visible[required]'
            ).evaluate_all('fields => fields.filter(field => !field.checkValidity()).length')
            body = frame.locator('body').inner_text(timeout=500)
            if re.search(r'ORDER\s+REVIEW', body, re.I):
                diagnostics['detected_destination'] = 'ORDER_REVIEW'
            elif re.search(r'PAYMENT\s+INFORMATION', body, re.I):
                diagnostics['detected_destination'] = 'PAYMENT'
        except Exception:
            pass
        return diagnostics

    def _visible_payment_condition(self, frame):
        """Classify only a visible portal error, never ordinary page copy."""
        message = self._read_portal_message(root=frame) if frame else None
        if not message:
            return None
        return self._condition_from_text(message, stage='PAYMENT', root=frame)

    def _decision_options_from_radios(self, frame, group_name):
        radios = frame.locator(
            f'input[type="radio"][name="{group_name}"]:visible'
        )
        options = []
        for index in range(radios.count()):
            radio = radios.nth(index)
            label = radio.evaluate("""el => {
                const labels = Array.from(el.labels || []).map(x => x.innerText.trim());
                return (labels[0] || el.parentElement?.innerText || el.value || '').trim();
            }""")
            if label:
                options.append({"option_id": f"{group_name}_{index}", "label": " ".join(label.split())})
        return options

    def _condition_from_text(self, text, *, stage, root=None):
        """Map explicit portal outcome text to a structured condition."""
        if stage == 'PAYMENT':
            payment_rules = (
                ('card number.*(invalid|mistyped)|mistyped.*card', 'CARD_NUMBER_INVALID'),
                ('expiry.*(past|invalid)|expiration.*(past|invalid)', 'CARD_EXPIRY_INVALID'),
                ('declined|rejected', 'PAYMENT_DECLINED'),
                ('temporary|transient|try again|retry', 'RETRY_THEN_CONTINUE'),
            )
            for pattern, status in payment_rules:
                if re.search(pattern, text or '', re.I):
                    return self._portal_condition(
                        status=status,
                        scenario=status,
                        stage=stage,
                        message='The portal reported a payment condition.',
                        root=root,
                        safe_portal_message=status,
                    )
        rules = (
            ('deposit', 'DEPOSIT_REQUIRED'),
            ('under 18|minor|age requirement', 'AGE_RESTRICTION'),
            ('identity.*(unable|cannot|could not)|verification.*failed', 'IDENTITY_UNVERIFIED'),
            ('declined|rejected', 'CREDIT_DECLINED'),
            ('insufficient funds', 'INSUFFICIENT_FUNDS'),
            ('expired', 'CARD_EXPIRED'),
            ('security code|cvv', 'SECURITY_CODE_INVALID'),
            ('billing.*zip|zip.*match', 'BILLING_ZIP_MISMATCH'),
            ('billing.*street|street.*match', 'BILLING_STREET_MISMATCH'),
            ('unsupported.*card|card.*unsupported', 'CARD_TYPE_UNSUPPORTED'),
            ('cardholder.*required|name.*required', 'CARDHOLDER_NAME_REQUIRED'),
            ('payment.*locked|three.*attempt', 'PAYMENT_LOCKED'),
            ('payment.*unavailable|service.*unavailable', 'PAYMENT_SERVICE_UNAVAILABLE'),
        )
        for pattern, status in rules:
            if re.search(pattern, text or '', re.I):
                return self._portal_condition(
                    status=status,
                    scenario=status,
                    stage=stage,
                    message='The portal reported a payment or qualification condition.',
                    root=root,
                    safe_portal_message=status,
                )
        return None

    def _check_qualification_portal_message(self, frame):
        """
        Check the checkout frame and parent page for an actual
        portal qualification message.

        If one is displayed, preserve the message and stop before
        continuing to credit check, installation or payment.
        """
        self.page.wait_for_timeout(600)

        portal_message = self._read_portal_message(root=frame)

        if not portal_message:
            portal_message = self._read_portal_message(root=self.page)

        if portal_message:
            self._last_portal_message = portal_message

            self._step(
                'Provider qualification message detected'
            )

            raise RuntimeError(
                'Provider portal returned a customer qualification '
                'message. Automation stopped for manual review.'
            )


    
    def _human_type(self, locator, value: str, delay: int = 75):
        """Type text character by character so the action is visible."""
        self._pause_checkpoint()
        locator.wait_for(state="visible", timeout=15000)

        if not locator.is_enabled():
            raise RuntimeError("Cannot type into a disabled field.")

        locator.click()
        locator.fill("")
        locator.press_sequentially(str(value), delay=delay)

        self.page.wait_for_timeout(250)

    def _human_select(self, locator, value: str = None, label: str = None):
        """Select a dropdown option with a visible pause."""
        self._pause_checkpoint()
        locator.wait_for(state="visible", timeout=15000)
        self.page.wait_for_timeout(random.randint(300, 600))

        if label is not None:
            locator.select_option(label=label)
        else:
            locator.select_option(value=value)

        self.page.wait_for_timeout(random.randint(400, 700))

    def _human_click(self, locator):
        """Perform a visible click with a short pause."""
        self._pause_checkpoint()
        locator.wait_for(state="visible", timeout=15000)

        if not locator.is_enabled():
            raise RuntimeError("Cannot click a disabled control.")

        self.page.wait_for_timeout(random.randint(300, 600))
        locator.click()
        self.page.wait_for_timeout(random.randint(400, 700))

    def _human_check(self, locator):
        """Check a checkbox or radio button visibly."""
        self._pause_checkpoint()
        locator.wait_for(state="visible", timeout=15000)

        if not locator.is_checked():
            self.page.wait_for_timeout(random.randint(300, 600))
            locator.check()
            self.page.wait_for_timeout(random.randint(400, 700))

    
    def _review_pause(self, section: str):
        delay = random.randint(10, 12)

        print(
            f"\n[REVIEW] {section} is ready."
            f"\nCheck the browser and correct any information."
            f"\nAutomation will continue in {delay} seconds."
        )

        self.page.wait_for_timeout(delay * 1000)
    

    def _screenshot(self, name: str):
      if self.page and not self._sensitive_data_active:
        self.page.screenshot(
            path=str(DATA_DIR / f"{name}.png"),
            full_page=True
        )
      self._update_live_preview()

    def _wait_text(self, text: str, timeout: int = 60000):
        self.page.get_by_text(re.compile(re.escape(text), re.I)).first.wait_for(state='visible', timeout=timeout)

    def _forward_main(self):
        candidates = [self.page.locator('#forward'), self.page.locator('#basicInfoForward'), self.page.locator('#addressFoundForward')]
        for loc in candidates:
            if loc.count() and loc.first.is_visible() and loc.first.is_enabled():
                loc.first.click(); return
        loc = self.page.locator('input[type="button"][value*="Forward"],input[type="submit"][value*="Forward"]')
        for i in range(loc.count()):
            if loc.nth(i).is_visible() and loc.nth(i).is_enabled():
                loc.nth(i).click(); return
        raise RuntimeError('No enabled Forward control found on the current main portal page.')

    def _login_and_start(self):
        self._step('Open portal and verify simulator authentication')
        self.page.goto(PORTAL_URL, wait_until='domcontentloaded', timeout=90000)

        password = self.page.locator(
            '#site-password, input[type="password"]:visible'
        ).first

        if password.count() and password.is_visible():
            portal_origin = f"{urlsplit(PORTAL_URL).scheme}://{urlsplit(PORTAL_URL).netloc}"
            if portal_origin != AUTHORIZED_SIMULATOR_ORIGIN:
                raise self._portal_condition(
                    status='AUTHENTICATION_FAILED',
                    scenario='SIMULATOR_LOGIN',
                    stage='PORTAL_ACCESS',
                    message='Automatic simulator authentication is restricted to the authorized simulator origin.',
                    root=self.page,
                )
            auto_login = os.getenv(
                'SIMULATOR_AUTO_LOGIN', ''
            ).strip().casefold() in {'1', 'true', 'yes', 'on'}

            if auto_login:
                simulator_password = os.getenv(
                    'SIMULATOR_PASSWORD', ''
                )

                if not simulator_password:
                    raise self._portal_condition(
                        status='AUTHENTICATION_FAILED',
                        scenario='SIMULATOR_LOGIN',
                        stage='PORTAL_ACCESS',
                        message='Simulator automatic login credentials are not configured.',
                        root=self.page,
                    )

                username = self.page.locator(
                    'input[name*="user" i], input[id*="user" i], '
                    'input[type="email"]:visible'
                ).first
                if username.count() and username.is_visible():
                    simulator_username = os.getenv(
                        'SIMULATOR_USERNAME', ''
                    )
                    if not simulator_username:
                        raise self._portal_condition(
                            status='AUTHENTICATION_FAILED',
                            scenario='SIMULATOR_LOGIN',
                            stage='PORTAL_ACCESS',
                            message='Simulator username is required but not configured.',
                            root=self.page,
                        )
                    self._human_type(username, simulator_username)

                self._human_type(password, simulator_password)
                login_buttons = self.page.get_by_role(
                    'button',
                    name=re.compile(r'log\s*in|sign\s*in|submit', re.I),
                )
                login_button = None
                for index in range(login_buttons.count()):
                    candidate = login_buttons.nth(index)
                    if candidate.is_visible() and candidate.is_enabled():
                        login_button = candidate
                        break
                if login_button is None:
                    submit_buttons = self.page.locator(
                        'input[type="submit"]:visible, '
                        'button[type="submit"]:visible'
                    )
                    for index in range(submit_buttons.count()):
                        candidate = submit_buttons.nth(index)
                        if candidate.is_visible() and candidate.is_enabled():
                            login_button = candidate
                            break
                if login_button is None:
                    raise self._portal_condition(
                        status='AUTHENTICATION_FAILED',
                        scenario='SIMULATOR_LOGIN',
                        stage='PORTAL_ACCESS',
                        message='Simulator login control was not found.',
                        root=self.page,
                    )

                self._human_click(login_button)
                try:
                    password.wait_for(state='hidden', timeout=15000)
                except PlaywrightTimeoutError:
                    raise self._portal_condition(
                        status='AUTHENTICATION_FAILED',
                        scenario='SIMULATOR_LOGIN',
                        stage='PORTAL_ACCESS',
                        message='Simulator authentication failed.',
                        root=self.page,
                    )
            else:
                headless = os.getenv('AUTOMATION_HEADLESS', 'true').strip().lower() not in {'0', 'false', 'no'}
                if headless:
                    raise self._portal_condition(
                        status='AUTHENTICATION_REQUIRED',
                        scenario='SIMULATOR_LOGIN',
                        stage='PORTAL_ACCESS',
                        message='Portal authentication is required. Configure authorized simulator credentials or run headed authentication.',
                        root=self.page,
                    )
                print('\nPortal authentication required in the headed browser window.')
                password.wait_for(state='hidden', timeout=300000)

        self.page.wait_for_load_state('domcontentloaded', timeout=60000)
        self.page.wait_for_timeout(1500)
        start = self.page.locator('#startCall')
        if start.count() and start.is_visible():
            self._step('Start Session from Idle Page')
            start.click()
        self.page.locator('#forward').wait_for(state='visible', timeout=60000)
        self._step('Continue through Greetings')
        self.page.locator('#forward').click()
        self.page.locator('#firstName').wait_for(state='visible', timeout=60000)

    def _find_qualification_last_name_field(
        self,
        timeout=15000,
    ):
        import time

        deadline = time.monotonic() + timeout / 1000

        selector = (
            'input[aria-label="Account holder last name"]'
        )

        while time.monotonic() < deadline:

            matches = []

            # Search all currently active browser frames.
            for current_frame in self.page.frames:

                try:
                    fields = current_frame.locator(selector)

                    for index in range(fields.count()):

                        candidate = fields.nth(index)

                        if candidate.is_visible():
                            matches.append(
                                (current_frame, candidate)
                            )

                except Exception:
                    continue

            if len(matches) > 1:
                raise RuntimeError(
                    "Multiple visible Account Holder "
                    "Last Name fields were found."
                )

            if len(matches) == 1:

                current_frame, field = matches[0]

                print(
                    "[C4] Last Name field found in DOM.",
                    flush=True,
                )

                # Scroll to the Last Name section.
                field.scroll_into_view_if_needed(
                    timeout=5000
                )

                field.wait_for(
                    state="visible",
                    timeout=5000,
                )

                if not field.is_editable():
                    raise RuntimeError(
                        "Account Holder Last Name "
                        "field is not editable."
                    )

                print(
                    "[C4] Scrolled to editable Last Name field.",
                    flush=True,
                )

                return current_frame, field

            self.page.wait_for_timeout(250)

        raise RuntimeError(
            "Account Holder Last Name field "
            "was not found in any active frame."
        )

    def _handle_customer_name_mismatch(
        self,
        frame,
        data,
        decision_callback,
        detection_timeout=5000,
    ):
        import re
        import time

        message_pattern = re.compile(
            r"The name entered doesn['’]t match "
            r"our records for this customer\.",
            re.IGNORECASE,
        )
        roots = [frame, self.page]

        def find_mismatch(timeout):
            deadline = time.monotonic() + timeout / 1000
            while time.monotonic() < deadline:
                for root in roots:
                    try:
                        matches = root.get_by_text(message_pattern)
                        for index in range(matches.count()):
                            candidate = matches.nth(index)
                            if candidate.is_visible():
                                return root, candidate
                    except Exception:
                        continue
                time.sleep(0.2)
            return None, None

        popup_root, message_locator = find_mismatch(detection_timeout)
        if message_locator is None:
            return False

        correction_attempt = 0
        max_corrections = 3
        while message_locator is not None:
            actual_message = " ".join(message_locator.inner_text().split())
            self._last_portal_message = actual_message
            self._step(
                "Customer name mismatch detected "
                "during Account Holder Qualification"
            )
            self._publish_portal_message_event(
                self.event_callback,
                stage="ACCOUNT_HOLDER_QUALIFICATION",
            )

            if decision_callback is None:
                raise RuntimeError(
                    "Customer name correction requires a caller decision."
                )
            if correction_attempt >= max_corrections:
                raise RuntimeError(
                    "Maximum customer name correction attempts exceeded."
                )
            correction_attempt += 1

            popup = message_locator.locator(
                "xpath=ancestor::*["
                "@role='dialog' or "
                "contains(concat(' ', normalize-space(@class), ' '), "
                "' ui-dialog ')][1]"
            )
            ok_pattern = re.compile(r"^\s*OK\s*$", re.IGNORECASE)
            search_roots = ([popup] if popup.count() > 0 else []) + [popup_root]
            clicked = False
            for root in search_roots:
                candidates = [
                    root.get_by_role("button", name=ok_pattern),
                    root.locator('input[type="button"], input[type="submit"]'),
                    root.get_by_text(ok_pattern, exact=True),
                ]
                for locator in candidates:
                    for index in range(locator.count()):
                        candidate = locator.nth(index)
                        try:
                            if not candidate.is_visible() or not candidate.is_enabled():
                                continue
                            tag_name = candidate.evaluate("el => el.tagName")
                            if tag_name.upper() == "INPUT":
                                value = candidate.get_attribute("value") or ""
                                if not ok_pattern.fullmatch(value):
                                    continue
                            candidate.click(timeout=5000)
                            clicked = True
                            break
                        except Exception:
                            continue
                    if clicked:
                        break
                if clicked:
                    break

            if not clicked:
                raise RuntimeError("Name mismatch popup OK button could not be clicked.")
            message_locator.wait_for(state="hidden", timeout=15000)
            self._step("Name mismatch popup acknowledged")

            correction_option_id = f"CORRECT_LAST_NAME_{correction_attempt}"
            decision = {
                "scenario": "CUSTOMER_NAME_MISMATCH",
                "stage": "ACCOUNT_HOLDER_QUALIFICATION",
                "decision_type": "CUSTOMER_NAME_CORRECTION",
                "message": "Provide the correct customer last name.",
                "portal_message": actual_message,
                "available_options": [
                    {
                        "option_id": correction_option_id,
                        "label": "Enter correct last name",
                        "input_fields": [{
                            "field_id": "last_name",
                            "label": "Correct customer last name",
                            "input_type": "text",
                            "required": True,
                        }],
                    },
                    {"option_id": "CANCEL_ORDER", "label": "Cancel order"},
                ],
            }
            self._step("Waiting for caller name correction")
            selected_option_id = decision_callback(decision)
            if selected_option_id == "CANCEL_ORDER":
                raise CallerRejectedOrder(
                    "Caller cancelled customer name correction."
                )
            if selected_option_id != correction_option_id:
                raise RuntimeError("Invalid customer name correction decision.")

            input_values = getattr(decision_callback, "last_input_values", {}) or {}
            corrected_last_name = str(input_values.get("last_name") or "").strip()
            if not corrected_last_name:
                raise ValueError("Corrected last name is required.")
            if len(corrected_last_name) > 100:
                raise ValueError("Corrected last name exceeds allowed length.")

            print(
                "[C4] Caller correction received.",
                flush=True,
            )

            # Find the current qualification frame and field.
            frame, last_name_field = (
                self._find_qualification_last_name_field(
                    timeout=15000,
                )
            )

            # Refresh the roots used for popup detection.
            roots = [frame, self.page]

            self._step(
                "Account Holder Last Name field identified"
            )

            # Scroll to the Last Name field.
            last_name_field.scroll_into_view_if_needed(
                timeout=10000
            )

            print(
                "[C4] Entering corrected last name...",
                flush=True,
            )

            # Replace the incorrect name.
            last_name_field.click(timeout=10000)

            last_name_field.fill(
                corrected_last_name,
                timeout=10000,
            )

            # Trigger normal portal field validation.
            last_name_field.press("Tab")

            self.page.wait_for_timeout(500)

            # Verify the corrected name.
            if (
                last_name_field.input_value().strip()
                != corrected_last_name
            ):
                raise RuntimeError(
                    "Corrected last name could not be verified."
                )

            self._step(
                "Corrected account holder last name entered"
            )

            print(
                "[C4] Searching for Forward button...",
                flush=True,
            )

            # Locate Forward in the current qualification frame.
            forward_button = frame.locator(
                'input[type="button"][value*="Forward"]:visible'
            )

            forward_button.wait_for(
                state="visible",
                timeout=15000,
            )

            if forward_button.count() != 1:
                raise RuntimeError(
                    "Could not uniquely identify "
                    "qualification Forward button."
                )

            print(
                "[C4] Forward button identified.",
                flush=True,
            )

            # Scroll back to the Forward button.
            forward_button.scroll_into_view_if_needed(
                timeout=10000
            )

            print(
                "[C4] Scrolled to Forward button.",
                flush=True,
            )

            # Check normal button actionability.
            forward_button.click(
                trial=True,
                timeout=10000,
            )

            # Click Forward once.
            forward_button.click(
                timeout=15000
            )

            self._step(
                "Forward clicked after customer name correction"
            )

            print(
                "[C4] Forward click completed.",
                flush=True,
            )
            
            popup_root, message_locator = find_mismatch(detection_timeout)

        self._step("Name mismatch popup did not reappear")
        self._last_portal_message = None
        return True

    def _fill_basic_information(
        self,
        data: dict[str, Any],
        address_selection_callback=None,
        decision_callback=None,
    ):
        
        c, a = data['customer'], data['service_address']
        self._step('Fill Basic Information')

        
        # Prefix is optional. Match the portal's actual options
        # instead of assuming that its labels match our API values.
        prefix = (c.get('prefix') or '').strip()

        if prefix:
            prefix_select = self.page.locator('#namePrefixList')
            prefix_select.wait_for(state='visible', timeout=15000)

            normalize = lambda value: re.sub(
                r'[^a-z0-9]',
                '',
                (value or '').lower()
            )

            requested_prefix = normalize(prefix)
            matched_value = None

            options = prefix_select.locator('option')

            for index in range(options.count()):
                option = options.nth(index)

                option_text = option.inner_text().strip()
                option_value = option.get_attribute('value') or ''

                if (
                    requested_prefix
                    and requested_prefix in {
                        normalize(option_text),
                        normalize(option_value)
                    }
                ):
                    matched_value = option_value
                    break

            if matched_value is not None:
                prefix_select.select_option(value=matched_value)
                self._step('Customer prefix selected')
            else:
                self._step(
                    'Optional prefix not available in portal - skipped'
                )
        else:
            self._step('Optional customer prefix skipped')


        self._human_type(
            self.page.locator('#firstName'),
            c['first_name']
        )

        if c.get('middle_initial'):
            self._human_type(
                self.page.locator('#middleName'),
                c['middle_initial']
            )

        self._human_type(
            self.page.locator('#lastName'),
            c['last_name']
        )

        if c.get('suffix'):
            self._human_select(
                self.page.locator('#nameSuffixList'),
                label=c['suffix']
            )

        # Initial ZIP prompt
        self._human_type(
            self.page.locator('#ssZipCode'),
            a['zip_code'][:5]
        )

        self.page.locator('#ssZipCode').press('Tab')

        self.page.wait_for_function(
            "() => { const e=document.querySelector('#address1'); "
            "return e && !e.disabled; }",
            timeout=30000
        )

        self._human_type(
            self.page.locator('#address1'),
            a['address_line_1']
        )

        if a.get('unit_type'):
            self._human_select(
                self.page.locator('#unitTypeList'),
                label=a['unit_type']
            )

        if a.get('unit_number'):
            self._human_type(
                self.page.locator('#unitNumber'),
                a['unit_number']
            )

        self._human_type(
            self.page.locator('#city'),
            a['city']
        )

        state = a['state'].upper()

        self._human_select(
            self.page.locator('#stateList'),
            label=STATE_NAMES.get(state, state)
        )

        self._human_type(
            self.page.locator('#zipcode'),
            a['zip_code']
        )

                # Select dwelling type using the actual portal options.
        dwelling_dropdown = self.page.locator(
            '#serviceAddressTypeList'
        )

        dwelling_dropdown.wait_for(
            state='visible',
            timeout=15000
        )

        available_options = dwelling_dropdown.locator(
            'option'
        ).evaluate_all("""
            options => options.map(option => ({
                text: option.textContent.trim(),
                value: option.value,
                disabled: option.disabled
            }))
        """)

        print("\\n[DWELLING TYPE] Available portal options:")
        print(json.dumps(available_options, indent=2))

        dwelling_map = {
            'HOUSE': ['House'],
            'CONDO': ['Condo'],
            'DUPLEX': ['Duplex'],
            'APARTMENT': ['Apartment'],
            'MOBILE_HOME': ['Mobile Home']
        }

        requested_type = a['dwelling_type'].upper()
        candidates = dwelling_map.get(requested_type)

        if not candidates:
            raise RuntimeError(
                f'Unsupported dwelling type: {requested_type}'
            )

        selected_option = next(
            (
                option for option in available_options
                if option['text'].strip().casefold()
                in [candidate.casefold() for candidate in candidates]
                and not option['disabled']
            ),
            None
        )

        if not selected_option:
            raise RuntimeError(
                f'Could not find dwelling type {requested_type}. '
                f'Actual portal options: {available_options}'
            )

        dwelling_dropdown.select_option(
            value=selected_option['value']
        )

        print(
            f"[DWELLING TYPE] Selected: "
            f"{selected_option['text']}"
        )
        self.page.locator('#rentOwnList').select_option(label={'OWN':'Own','RENT':'Rent'}[a['ownership']])
                # Fill Lead ID
        lead_id = data['order'].get('lead_id')

        if not lead_id:
            raise RuntimeError(
                'Lead ID is missing from the order data.'
            )

        self._human_type(
            self.page.locator('#rvCallID'),
            lead_id
        )

        self._step('Lead ID entered')
        self.page.locator('#customerMove').select_option(label='Yes' if a['moving_status'] else 'No')
                # Fill move-in date only when the customer is moving.
        if a.get('moving_status'):
            move_date = a.get('move_in_date')

            if not move_date:
                raise RuntimeError(
                    'Moving customer requires a move-in date.'
                )

            self.page.locator('#datepicker').wait_for(
                state='visible',
                timeout=15000
            )

            self.page.locator('#datepicker').fill(move_date)

        
        self._screenshot('full_flow_01_basic_information')
        self._step('Submit service address for portal validation')
        self._review_pause('Basic Information')

        self.page.locator('#basicInfoForward').click()
        
        dialog = self._address_dialog()
        address_popup_message = self._read_portal_message()
        deadline = time.monotonic() + 15
        while (
            time.monotonic() < deadline
            and not dialog.is_visible()
            and not (
                address_popup_message
                and re.search(r'address not matched|did you mean', address_popup_message, re.I)
            )
        ):
            self.page.wait_for_timeout(250)
            dialog = self._address_dialog()
            address_popup_message = self._read_portal_message()

        if (
            dialog.is_visible()
            or (
                address_popup_message
                and re.search(r'address not matched|did you mean', address_popup_message, re.I)
            )
        ):
            self._step('Address mismatch detected')
            self._publish_portal_message_event(
                self.event_callback,
                stage='ADDRESS_VALIDATION',
            )
            suggestions = self._get_address_suggestions()

            if address_selection_callback is None:
                raise RuntimeError(
                    'Address selection is required, but no selection handler exists.'
                )

            # This blocks the browser worker, not the API selection endpoint.
            selected_id = address_selection_callback(suggestions)

            if selected_id == 'NONE_OF_THESE':
                raise AddressSelectionDeclined(
                    'Caller rejected all suggested addresses.'
                )

            selected = next(
                (
                    item for item in suggestions
                    if item['suggestion_id'] == selected_id
                ),
                None
            )

            if selected is None:
                raise RuntimeError('Invalid address selection returned.')

            self._step(
                f"Caller selected address: {selected['suggestion_id']}"
            )
            self._select_address_suggestion(selected['address'])

            # The selected suggestion directly navigates to Customer Type.
            self.page.locator(
                'input[type="radio"][value="New"],'
                'input[type="radio"][value="Transfer"]'
            ).first.wait_for(
                state='visible',
                timeout=60000
            )

        else:
            # Preserve the existing successful address-validation workflow.
            self._step('Address Matched')

            self.page.locator('p.green').filter(
                has_text='Proceed to the next screen'
            ).wait_for(
                state='visible',
                timeout=60000
            )

            self._review_pause('Address Validation')

            self.page.locator('#addressFoundForward').click()

            self.page.locator(
                'input[type="radio"][value="New"],'
                'input[type="radio"][value="Transfer"]'
            ).first.wait_for(
                state='visible',
                timeout=60000
            )

    
    def _provider_name_from_image(self, image) -> str | None:
        """
        Read the provider label from a recommendation logo.

        The simulator renders provider names inside SVG files referenced by
        <img> elements, so the name is not available through inner_text().
        """
        image_info = image.evaluate("""
            el => ({
                src: el.currentSrc || el.src || "",
                alt: el.getAttribute("alt") || "",
                title: el.getAttribute("title") || "",
                ariaLabel: el.getAttribute("aria-label") || "",
                dataProvider: el.getAttribute("data-provider") || ""
            })
        """)

        def normalize_provider(value: str) -> str | None:
            value = unescape(re.sub(r"<[^>]*>", "", value or ""))
            value = re.sub(r"\s+", " ", value).strip()
            match = re.fullmatch(
                r"Provider\s*([A-Za-z0-9][A-Za-z0-9_-]*)",
                value,
                flags=re.IGNORECASE,
            )
            if not match:
                return None
            return "Provider" + match.group(1)

        # First use any accessible image metadata.
        for key in ("alt", "title", "ariaLabel", "dataProvider"):
            provider = normalize_provider(image_info.get(key, ""))
            if provider:
                return provider

        src = image_info.get("src", "").strip()
        if not src:
            print("[PROVIDER SVG] Image has no resolved src attribute.")
            return None

        print(f"[PROVIDER SVG] Fetching logo: {src}")
        response = self.page.request.get(src, timeout=15000)
        print(f"[PROVIDER SVG] HTTP status: {response.status}")

        if not response.ok:
            print(
                f"[PROVIDER SVG] Could not retrieve logo "
                f"(HTTP {response.status}): {src}"
            )
            return None

        svg_content = response.text()

        # Provider names in this portal are rendered in SVG <text> nodes.
        text_nodes = re.findall(
            r"<text\b[^>]*>(.*?)</text\s*>",
            svg_content,
            flags=re.IGNORECASE | re.DOTALL,
        )

        # Also inspect SVG title/desc as a fallback for accessible variants.
        text_nodes.extend(
            re.findall(
                r"<(?:title|desc)\b[^>]*>(.*?)</(?:title|desc)\s*>",
                svg_content,
                flags=re.IGNORECASE | re.DOTALL,
            )
        )

        for raw_text in text_nodes:
            provider = normalize_provider(raw_text)
            if provider:
                print(f"[PROVIDER SVG] Extracted provider: {provider}")
                return provider

        print(
            "[PROVIDER SVG] No provider label found in SVG. "
            f"Content preview: {svg_content[:350]!r}"
        )
        return None

    def _recommendation_provider_images(self, recommendations_frame):
        """Return visible provider-logo images from all recommendation ranks."""
        images = recommendations_frame.locator(
            "#goldTable th.tableHead img, "
            "#silverTable th.tableHead img, "
            "#bronzeTable th.tableHead img"
        )
        return images

    def _detect_available_providers(self, recommendations_frame):
        """Detect every provider actually displayed in the recommendation cards."""
        providers = []
        seen = set()
        images = self._recommendation_provider_images(recommendations_frame)

        print(
            "[PROVIDER DETECTION] Visible recommendation logo count:",
            images.count(),
        )

        for index in range(images.count()):
            image = images.nth(index)
            try:
                if not image.is_visible():
                    continue

                provider = self._provider_name_from_image(image)
                if not provider:
                    continue

                key = provider.casefold()
                if key not in seen:
                    seen.add(key)
                    providers.append(provider)
                    print(f"[PROVIDER DETECTION] Added: {provider}")

            except Exception as exc:
                print(
                    f"[PROVIDER DETECTION] Logo {index} could not be read: "
                    f"{exc!r}"
                )

        print("[PROVIDER DETECTION] Final available providers:", providers)
        return providers

    def _click_selected_provider(
        self,
        recommendations_frame,
        selected_provider: str,
    ):
        """Click only the logo whose SVG identifies the selected provider."""
        requested = selected_provider.strip().casefold()
        images = self._recommendation_provider_images(recommendations_frame)

        matches = []
        for index in range(images.count()):
            image = images.nth(index)
            try:
                if not image.is_visible():
                    continue

                actual_provider = self._provider_name_from_image(image)
                if actual_provider and actual_provider.casefold() == requested:
                    matches.append(image)
            except Exception as exc:
                print(
                    f"[PROVIDER CLICK] Could not inspect logo {index}: "
                    f"{exc!r}"
                )

        if not matches:
            raise RuntimeError(
                f"No visible provider logo matched {selected_provider!r}. "
                "No recommendation card was clicked."
            )

        if len(matches) > 1:
            print(
                f"[PROVIDER CLICK] {len(matches)} cards show "
                f"{selected_provider}; selecting the first visible match."
            )

        print(f"[PROVIDER CLICK] Clicking exact logo for {selected_provider}.")
        self._human_click(matches[0])




    




    
    def _address_dialog(self):
        candidates = self.page.locator(
            'div[data-ac-notice].ui-dialog-content:visible, '
            'div.ui-dialog-content:visible, [role="dialog"]:visible'
        )
        for index in range(candidates.count()):
            candidate = candidates.nth(index)
            if candidate.locator('input[type="button"]').count():
                return candidate

        message = self._read_portal_message()
        if message and re.search(r'address not matched|did you mean', message, re.I):
            text = self.page.get_by_text(
                re.compile(r'address not matched|did you mean', re.I)
            ).first
            if text.count():
                ancestor = text.locator(
                    'xpath=ancestor::*[.//input[@type="button"]][1]'
                )
                if ancestor.count():
                    return ancestor

        return candidates.first

    def _get_address_suggestions(self):
        """Extract address choices from the portal's clarification popup."""

        dialog = self._address_dialog()

        dialog.wait_for(
            state="visible",
            timeout=15000
        )

        buttons = dialog.locator(
            'input[type="button"], button, [role="button"]'
        )
        if not buttons.count():
            buttons = self.page.locator(
                'input[type="button"]:visible, button:visible, [role="button"]:visible'
            )

        suggestions = []

        for index in range(buttons.count()):
            button = buttons.nth(index)

            if not button.is_visible():
                continue

            address = (
                button.get_attribute("value")
                or button.inner_text()
                or button.get_attribute("aria-label")
                or ""
            ).strip()

            if not address:
                continue

            if address.casefold() == "none of these":
                continue

            suggestions.append({
                "suggestion_id": f"address_{index + 1}",
                "address": address
            })

        if not suggestions:
            raise RuntimeError(
                "Address clarification popup appeared, "
                "but no address suggestions were found."
            )

        self._step(
            f"Captured {len(suggestions)} address suggestions"
        )

        return suggestions

    
    def _select_address_suggestion(self, selected_address: str):
        """Select the exact address chosen by the caller."""

        dialog = self._address_dialog()
        dialog.wait_for(state="visible", timeout=15000)

        buttons = dialog.locator(
            'input[type="button"], button, [role="button"]'
        )
        if not buttons.count():
            buttons = self.page.locator(
                'input[type="button"]:visible, button:visible, [role="button"]:visible'
            )
        matching_buttons = []
        for index in range(buttons.count()):
            button = buttons.nth(index)
            if (
                button.is_visible()
                and (
                    button.get_attribute("value")
                    or button.inner_text()
                    or button.get_attribute("aria-label")
                    or ""
                ).strip() == selected_address
            ):
                matching_buttons.append(button)

        if not matching_buttons:
            raise RuntimeError(
                "The selected address is not available in the portal popup."
            )
        if len(matching_buttons) != 1:
            raise RuntimeError(
                "Could not uniquely identify the selected address."
            )

        self._human_click(matching_buttons[0])
        dialog.wait_for(state="hidden", timeout=15000)
        self._last_portal_message = None
        self._step(
            f"Selected and confirmed address: {selected_address}"
        )


    
    
    def _select_customer_type(
        self,
        data: dict[str, Any],
        decision_callback=None,
    ):
        customer_type = data["customer_type"]

        self._step("Select Customer Type")

        if customer_type == "NEW":
            self.page.locator(
                'input[type="radio"][value="New"]:visible'
            ).check()

        elif customer_type == "TRANSFER":
            self.page.locator(
                'input[type="radio"][value="Transfer"]:visible'
            ).check()

            # Wait for the provider section.
            provider_section = self.page.locator(
                "#existingProviderDiv"
            )

            provider_section.wait_for(
                state="visible",
                timeout=15000,
            )

            # Locate ProviderXX using its actual HTML name.
            provider_checkbox = self.page.locator(
                '#existingProvidersSpan '
                'input[type="checkbox"][name="ProviderXX"]'
            )

            provider_checkbox.wait_for(
                state="visible",
                timeout=15000,
            )

            # Select ProviderXX.
            provider_checkbox.check()

            # Verify selection.
            if not provider_checkbox.is_checked():
                raise RuntimeError(
                    "ProviderXX checkbox selection failed."
                )

            print("[SUCCESS] ProviderXX selected.")

            self._review_pause(
                "Transfer Provider Selection"
            )

        else:
            raise ValueError(
                f"Unsupported customer type: {customer_type}"
            )

        # Continue the existing portal flow.
        self._forward_main()

        # Wait for the ProviderXX recommendations card.
        # Handle any Existing Service popup while waiting.
        recommendations_frame = None
        provider_card = None
        existing_service_handled = False

        for _ in range(60):
            # Check for a blocking Existing Service popup.
            if not existing_service_handled:
                existing_service_handled = (
                    self._handle_existing_service_popup(
                        self.page,
                        decision_callback,
                        detection_timeout=200,
                    )
                )

            # Locate the recommendations iframe.
            recommendations_frame = next(
                (
                    frame
                    for frame in self.page.frames
                    if "/allconnect/recommendations/" in frame.url
                ),
                None,
            )

            if recommendations_frame is not None:
                provider_card = recommendations_frame.locator(
                    "#goldTable"
                )

                if provider_card.count() and provider_card.is_visible():
                    break

            self.page.wait_for_timeout(500)

        else:
            raise RuntimeError(
                "ProviderXX recommendation card did not appear "
                "after customer type selection."
            )

        self._step(
            "ProviderXX recommendation card is visible"
        )

        # Wait for the visible Recommendations page heading.
        recommendations_heading = self.page.locator(
            "#content_header span.pageTitle"
        )

        recommendations_heading.wait_for(
            state="visible",
            timeout=30000,
        )

        heading_text = recommendations_heading.inner_text().strip()

        if "Recommendations" not in heading_text:
            raise RuntimeError(
                f"Unexpected page heading: {heading_text}"
            )

        print("[SUCCESS] Recommendations page loaded.")

    
    def _select_provider_and_plan(
        self,
        order: dict[str, Any],
        provider_selection_callback=None,
        decision_callback=None,
    ):
        self._step('Select available provider and open its internet catalogue')

        # ---------------------------------------------------------
        # STEP 1: Find recommendations frame.
        # ---------------------------------------------------------
        recommendations_frame = None

        for frame in self.page.frames:
            try:
                if (
                    '/tellcom/recommendations/' in frame.url
                    or '/allconnect/recommendations/' in frame.url
                ):
                    recommendations_frame = frame
                    break
            except Exception:
                continue

        if recommendations_frame is None:
            raise RuntimeError(
                'Recommendations frame not found. '
                f'Current URL: {self.page.url}'
            )

        print('[PROVIDER] Recommendations URL:', recommendations_frame.url)

        # ---------------------------------------------------------
        # STEP 2: Detect available providers.
        # ---------------------------------------------------------
        providers = self._detect_available_providers(recommendations_frame)

        print('[PROVIDER] Detected providers:', providers)

        if not providers:
            raise RuntimeError(
                'No providers detected from the recommendations page.'
            )

        # Read the requested provider from the order.
        # Supports common field names without assuming one schema name.
        requested_provider = None

        for key in (
            'provider',
            'internet_provider',
            'provider_name',
            'provider_code',
            'selected_provider',
        ):
            value = order.get(key)

            if isinstance(value, str) and value.strip():
                requested_provider = value.strip()
                break

        def normalize_provider(value):
            return re.sub(r'[^A-Z0-9]', '', str(value).upper())

        matched_provider = None

        if requested_provider:
            requested_normalized = normalize_provider(requested_provider)

            matched_provider = next(
                (
                    provider
                    for provider in providers
                    if normalize_provider(provider) == requested_normalized
                ),
                None,
            )

        # ---------------------------------------------------------
        # STEP 3: Automatically use requested provider when available.
        # Otherwise publish provider choices and wait.
        # ---------------------------------------------------------
        if matched_provider:
            print(
                '[PROVIDER] Requested provider is available. '
                'Selecting automatically:',
                matched_provider,
            )

        else:
            print(
                '[PROVIDER] Requested provider is unavailable or was not '
                'specified. Available providers:',
                providers,
            )

            if decision_callback is not None:
                provider_options = [
                    {
                        'option_id': f'provider_{index}',
                        'label': provider,
                    }
                    for index, provider in enumerate(providers)
                ]

                provider_option_map = {
                    f'provider_{index}': provider
                    for index, provider in enumerate(providers)
                }

                decision = {
                    'scenario': order.get('scenario') or 'A3',
                    'stage': 'PROVIDER_SELECTION',
                    'message': (
                        f"Requested provider '{requested_provider}' is not "
                        "available. Choose an available provider to continue."
                        if requested_provider
                        else 'Choose an available Internet provider to continue.'
                    ),
                    'portal_message': None,
                    'decision_type': 'PROVIDER_SELECTION',
                    'available_options': provider_options,
                }

                self._step('Wait for caller provider selection')

                selected_option_id = decision_callback(decision)

                matched_provider = provider_option_map.get(
                    selected_option_id
                )

            elif provider_selection_callback is not None:
                # Backward compatibility with the previous provider callback.
                matched_provider = provider_selection_callback(providers)

            else:
                raise RuntimeError(
                    'Provider selection is required, but no decision '
                    'callback is configured.'
                )

            if not isinstance(matched_provider, str):
                raise RuntimeError('Invalid provider selection received.')

            matched_provider = next(
                (
                    provider
                    for provider in providers
                    if provider.casefold() == matched_provider.strip().casefold()
                ),
                None,
            )

            if matched_provider is None:
                raise RuntimeError(
                    'The selected provider is not in the available provider list.'
                )

            print('[PROVIDER] Caller selected:', matched_provider)

        self._step(f'Select provider: {matched_provider}')

        self._click_selected_provider(
            recommendations_frame,
            matched_provider,
        )

        print('[PROVIDER] Provider selected successfully.')

        # ---------------------------------------------------------
        # STEP 4: Wait for Internet catalogue.
        # ---------------------------------------------------------
        self._step('Wait for selected provider Internet catalogue')

        catalogue_frame = self._wait_for_internet_catalogue(timeout=60000)

        print('[PLAN] Internet catalogue frame URL:', catalogue_frame.url)

        details_buttons = catalogue_frame.locator(
            'input.ViewDetailsBtn:visible'
        )

        if details_buttons.count() == 0:
            internet_link = catalogue_frame.locator('a:visible').filter(
                has_text=re.compile(r'^\s*Internet\s*$', re.I)
            )

            if internet_link.count():
                self._human_click(internet_link.first)

                catalogue_frame = self._wait_for_internet_catalogue(
                    timeout=45000
                )

                details_buttons = catalogue_frame.locator(
                    'input.ViewDetailsBtn:visible'
                )

        if details_buttons.count() == 0:
            raise RuntimeError(
                'Internet plan View Details buttons were not found. '
                f'Visible controls: {self._collect_visible_controls()}'
            )

        return self._select_internet_plan_from_catalogue(
            order=order,
            matched_provider=matched_provider,
            catalogue_frame=catalogue_frame,
            decision_callback=decision_callback,
        )

    def _select_internet_plan_from_catalogue(
        self,
        order,
        matched_provider,
        catalogue_frame,
        decision_callback=None,
        replacement_required=False,
        replacement_message=None,
        replacement_attempt=0,
    ):
        details_buttons = catalogue_frame.locator(
            'input.ViewDetailsBtn:visible'
        )

        def normalize_provider(value):
            return re.sub(
                r'[^A-Z0-9]',
                '',
                str(value).upper()
            )

        # ---------------------------------------------------------
        # STEP 5: Read requested plan information.
        # ---------------------------------------------------------
        self._step('Find requested Internet plan')

        speed = int(order['internet_speed_mbps'])
        term = str(order['pricing_term']).strip().upper()

        if term not in {'1_YEAR', '5_YEAR'}:
            raise RuntimeError(f'Unsupported pricing term: {term}')

        if speed not in {300, 500, 1000, 2000}:
            raise RuntimeError(f'Unsupported Internet speed: {speed} Mbps')

        print('[PLAN] Requested provider:', matched_provider)
        print('[PLAN] Requested speed:', speed, 'Mbps')
        print('[PLAN] Requested term:', term)

        # ---------------------------------------------------------
        # STEP 6: Identify provider-specific plans.
        # ---------------------------------------------------------
        provider_key = normalize_provider(matched_provider)

        provider_id_aliases = {
            'PROVIDERXX': ['PROVIDERXX'],
            'PROVIDERVZ': ['PROVIDERVZ', 'PROVIDERVZIG'],
            'PROVIDERSP': ['PROVIDERSP'],
            'PROVIDERAT': ['PROVIDERAT'],
            'PROVIDERTM': ['PROVIDERTM'],
            'PROVIDERWO': ['PROVIDERWO'],
            'PROVIDERFR': ['PROVIDERFR'],
            'PROVIDEREL': ['PROVIDEREL'],
        }

        provider_identifiers = provider_id_aliases.get(
            provider_key,
            [provider_key],
        )

        if speed == 1000:
            speed_pattern = (
                r'(?:1\s*gig(?:abit)?|1000\s*(?:mbps|mb)?|' 
                r'gigabit\s+connection)' 
            )
        elif speed == 2000:
            speed_pattern = (
                r'(?:2\s*gig(?:abit)?|2000\s*(?:mbps|mb)?)'
            )
        else:
            speed_pattern = rf'(?<!\d){speed}\s*(?:mbps|mb)?'

        if term == '1_YEAR':
            term_pattern = r'1\s*[- ]?\s*year\s+pricing'
        else:
            term_pattern = r'5\s*[- ]?\s*year\s+price\s+guarantee'

        matching_plans = []
        visible_plans = []

        for index in range(details_buttons.count()):
            button = details_buttons.nth(index)

            try:
                button_id = button.get_attribute('id') or ''
                button_id_upper = button_id.upper()

                provider_matches = any(
                    identifier in button_id_upper
                    for identifier in provider_identifiers
                )

                if not provider_matches:
                    continue

                card = button.locator(
                    "xpath=ancestor::dir[contains(" 
                    "@class, 'syncbdlmain')]"
                )

                if card.count() != 1:
                    print(
                        f'[PLAN] Skipping button {index + 1}: '
                        'plan card not uniquely identified.'
                    )
                    continue

                card_text = card.inner_text(timeout=5000)

                normalized = re.sub(
                    r'\s+',
                    ' ',
                    card_text,
                ).strip()

                plan = {
                    'button_id': button_id,
                    'text': normalized,
                    'button': button,
                }

                visible_plans.append(plan)

                speed_match = re.search(
                    speed_pattern,
                    normalized,
                    re.I,
                )

                term_match = re.search(
                    term_pattern,
                    normalized,
                    re.I,
                )

                if speed_match and term_match:
                    matching_plans.append(plan)

            except Exception as exc:
                print(
                    f'[PLAN] Could not inspect button {index + 1}: {exc!r}'
                )

        print('[PLAN] Provider plans detected:', len(visible_plans))
        print('[PLAN] Exact matching plans:', len(matching_plans))

        if not visible_plans:
            raise RuntimeError(
                f'No Internet plans were detected for provider {matched_provider}.'
            )

        priced_plans = [
            plan for plan in visible_plans
            if 'call for pricing' in plan['text'].casefold()
        ]
        if priced_plans:
            raise self._portal_condition(
                status='MANUAL_REVIEW_REQUIRED',
                scenario='PLAN_PRICING_UNAVAILABLE',
                stage='PLAN_SELECTION',
                message='The portal did not provide a price for the displayed plan.',
                root=catalogue_frame,
                options=[{'option_id': 'MANUAL_REVIEW', 'label': 'Review plan pricing manually'}],
            )

        # ---------------------------------------------------------
        # STEP 7: Decide whether automatic selection is possible.
        # ---------------------------------------------------------
        if (
            len(matching_plans) == 1
            and not replacement_required
        ):
            selected_plan = matching_plans[0]

            print('[PLAN] Exact requested plan found.')
            print('[PLAN] Automatically selected:', selected_plan['text'])

        else:
            # If no exact match exists, show all plans for the selected provider.
            # If multiple exact matches exist, show only those matching plans.
            decision_plans = (
                visible_plans
                if replacement_required
                else (
                    matching_plans
                    if len(matching_plans) > 1
                    else visible_plans
                )
            )

            if replacement_required:
                message = (
                    'The previously selected plan is no longer '
                    'available. Choose a replacement plan to continue.'
                )

                self._step(
                    'Publishing available replacement Internet plans'
                )

            elif len(matching_plans) == 0:
                message = (
                    f'The requested {speed} Mbps {term} plan is unavailable '
                    f'from {matched_provider}. Choose one of the available plans.'
                )
                print('[PLAN] Requested plan unavailable. Publishing alternatives.')

            else:
                message = (
                    'Multiple plans match the requested speed and pricing term. '
                    'Choose the plan you want to continue with.'
                )
                print('[PLAN] Multiple exact matches. Publishing choices.')

            if decision_callback is None:
                raise RuntimeError(
                    'Plan selection is required, but no decision callback '
                    'is configured. Available plans: '
                    + str([
                        {
                            'button_id': plan['button_id'],
                            'text': plan['text'][:300],
                        }
                        for plan in decision_plans
                    ])
                )

            available_options = []
            plan_option_map = {}

            for index, plan in enumerate(decision_plans):
                option_id = (
                    f'replacement_{replacement_attempt}_plan_{index}'
                    if replacement_required
                    else f'plan_{index}'
                )

                # Keep the full locator and button ID inside this running
                # browser method. Only the option ID and label go to the API.
                label = plan['text'][:220]

                available_options.append({
                    'option_id': option_id,
                    'label': label,
                })

                plan_option_map[option_id] = plan

            if replacement_required:
                available_options.append({
                    'option_id': 'CANCEL_ORDER',
                    'label': 'Cancel order',
                })

            decision = {
                'scenario': (
                    'PLAN_UNAVAILABLE'
                    if replacement_required
                    else (
                        order.get('scenario')
                        or 'PLAN_SELECTION'
                    )
                ),
                'stage': 'INTERNET_PLAN_SELECTION',
                'message': message,
                'portal_message': replacement_message,
                'decision_type': 'PLAN_SELECTION',
                'available_options': available_options,
            }

            self._step('Wait for caller Internet plan selection')

            selected_option_id = decision_callback(decision)

            if selected_option_id == 'CANCEL_ORDER':
                raise CallerRejectedOrder(
                    'Caller rejected replacement Internet plans.'
                )

            selected_plan = plan_option_map.get(selected_option_id)

            if selected_plan is None:
                raise RuntimeError(
                    'Invalid Internet plan selection received.'
                )

            print('[PLAN] Caller selected:', selected_plan['text'])

        # ---------------------------------------------------------
        # STEP 8: Open selected plan details.
        # ---------------------------------------------------------
        self._step('Open selected Internet plan details')

        selected_button = selected_plan['button']

        if selected_button.count() != 1 or not selected_button.is_visible():
            raise RuntimeError(
                'Selected Internet plan button is no longer available.'
            )

        self._human_click(selected_button)

        # ---------------------------------------------------------
        # STEP 9: Find Add to Order across frames.
        # ---------------------------------------------------------
        add_frame, add_button = self._wait_for_locator_in_frames(
            '#addToOrderAndCheckout',
            timeout=45000,
        )

        print(
            '[PLAN] Add-to-order control found in frame:',
            add_frame.url,
        )

        self._screenshot('full_flow_02_product_details')

        # ---------------------------------------------------------
        # STEP 10: Review and add the plan exactly once.
        # ---------------------------------------------------------
        self._step('Review selected Internet plan')

        self._review_pause(
            'Provider and Internet Plan Selection'
        )

        add_frame, add_button = self._wait_for_locator_in_frames(
            '#addToOrderAndCheckout',
            timeout=30000,
        )

        self._step('Add selected plan and proceed to checkout')

        self._human_click(add_button)

        replacement_message = (
            self._wait_for_checkout_or_plan_replacement(
                timeout=60000,
            )
        )

        if replacement_message is not None:

            if replacement_attempt >= 3:
                raise RuntimeError(
                    'Maximum replacement plan attempts exceeded.'
                )

            self._step(
                'Waiting for refreshed Internet catalogue'
            )

            catalogue_frame = (
                self._wait_for_internet_catalogue(
                    timeout=60000,
                )
            )

            self._step(
                'Returned to available Internet plans'
            )

            return self._select_internet_plan_from_catalogue(
                order=order,
                matched_provider=matched_provider,
                catalogue_frame=catalogue_frame,
                decision_callback=decision_callback,
                replacement_required=True,
                replacement_message=replacement_message,
                replacement_attempt=replacement_attempt + 1,
            )

        self._last_portal_message = None

        self._step(
            'Internet plan added successfully. Checkout detected.'
        )

    def _find_plan_popup(self, pattern):
        """Detect plan messages in active portal overlays."""

        for root in self.page.frames:
            try:
                overlays = root.locator(
                    '.notice-overlay:visible, '
                    '[role="dialog"]:visible, '
                    '[role="alertdialog"]:visible, '
                    '.ui-dialog:visible'
                )

                for index in range(overlays.count()):
                    overlay = overlays.nth(index)

                    actual_text = " ".join(
                        overlay.inner_text(
                            timeout=1500
                        ).split()
                    )

                    if pattern.search(actual_text):
                        messages = overlay.get_by_text(pattern)

                        for msg_index in range(messages.count()):
                            message = messages.nth(msg_index)

                            if message.is_visible():
                                return root, message

                        return root, overlay

            except Exception:
                continue

        return None, None


    def _acknowledge_plan_popup(self, root, message):
        """Publish actual popup text and acknowledge it."""

        actual_message = " ".join(
            message.inner_text().split()
        )

        self._last_portal_message = actual_message

        self._publish_portal_message_event(
            self.event_callback,
            stage='INTERNET_PLAN_SELECTION',
        )

        popup = message.locator(
            "xpath=ancestor::*["
            "@role='dialog' or "
            "@role='alertdialog' or "
            "contains(concat(' ', normalize-space(@class), ' '), "
            "' ui-dialog ')][1]"
        )

        ok_pattern = re.compile(
            r'^\s*OK\s*$',
            re.I,
        )

        search_roots = (
            [popup, root]
            if popup.count()
            else [root]
        )

        for search_root in search_roots:
            buttons = search_root.get_by_role(
                'button',
                name=ok_pattern,
            )

            available_buttons = []

            for index in range(buttons.count()):
                button = buttons.nth(index)

                if (
                    button.is_visible()
                    and button.is_enabled()
                ):
                    available_buttons.append(button)

            if len(available_buttons) == 1:
                self._human_click(available_buttons[0])

                message.wait_for(
                    state='hidden',
                    timeout=15000,
                )

                self._step(
                    'Plan information popup acknowledged'
                )

                return actual_message

        raise RuntimeError(
            'Could not uniquely identify the plan popup OK button.'
        )


    def _wait_for_checkout_or_plan_replacement(
        self,
        timeout=60000,
    ):
        """Wait for checkout or a required plan replacement."""

        unavailable_pattern = re.compile(
            r'(?:selected|chosen)\s+plan'
            r'.*?(?:not\s+available|unavailable|no longer available)',
            re.I,
        )

        replacement_pattern = re.compile(
            r'select\s+a\s+new\s+plan\s+to\s+continue',
            re.I,
        )

        deadline = time.monotonic() + timeout / 1000

        popup_messages = []

        while time.monotonic() < deadline:

            # Popup 1: Selected plan is unavailable.
            root, message = self._find_plan_popup(
                unavailable_pattern
            )

            if message is not None:
                self._step(
                    'Selected Internet plan unavailable'
                )

                popup_messages.append(
                    self._acknowledge_plan_popup(
                        root,
                        message,
                    )
                )

                break

            # Normal checkout readiness.
            for frame in self.page.frames:
                try:
                    video = frame.locator(
                        'input[type="radio"][name="video"]'
                    )

                    phone = frame.locator(
                        'input[type="radio"][name="phone"]'
                    )

                    if video.count() and phone.count():

                        overlay_visible = any(
                            current_frame.locator(
                                '.notice-overlay:visible'
                            ).count() > 0
                            for current_frame in self.page.frames
                        )

                        if overlay_visible:
                            self.page.wait_for_timeout(250)
                            continue

                        return None

                except Exception:
                    continue

            self.page.wait_for_timeout(250)

        else:
            raise RuntimeError(
                'Neither checkout controls nor a plan '
                'unavailability popup appeared.'
            )

        # Popup 2: Select a new plan to continue.
        deadline = time.monotonic() + 30

        while time.monotonic() < deadline:

            root, message = self._find_plan_popup(
                replacement_pattern
            )

            if message is not None:
                popup_messages.append(
                    self._acknowledge_plan_popup(
                        root,
                        message,
                    )
                )

                self._step(
                    'Portal requested replacement plan selection'
                )

                return '\n'.join(popup_messages)

            self.page.wait_for_timeout(250)

        raise RuntimeError(
            'Expected replacement plan instruction did not appear.'
        )



    
    def _wait_for_internet_catalogue(self, timeout=60000):
        """
        Wait until the selected provider's Internet catalogue appears.
        Searches the main page and all child frames.
        """
        import time

        deadline = time.monotonic() + (timeout / 1000)

        while time.monotonic() < deadline:
            for frame in self.page.frames:
                try:
                    buttons = frame.locator(
                        'input.ViewDetailsBtn:visible'
                    )

                    if buttons.count() > 0:
                        return frame

                except Exception:
                    continue

            self.page.wait_for_timeout(500)

        raise RuntimeError(
            'Timed out waiting for Internet catalogue. '
            f'Current page URL: {self.page.url}. '
            f'Frame URLs: {[frame.url for frame in self.page.frames]}'
        )


    def _wait_for_locator_in_frames(
        self,
        selector: str,
        timeout=30000,
    ):
        """
        Find a visible locator in the parent page or any child frame.
        Returns (frame, locator).
        """
        import time

        deadline = time.monotonic() + (timeout / 1000)

        while time.monotonic() < deadline:
            for frame in self.page.frames:
                try:
                    locator = frame.locator(
                        f'{selector}:visible'
                    )

                    if locator.count() > 0:
                        return frame, locator.first

                except Exception:
                    continue

            self.page.wait_for_timeout(500)

        raise RuntimeError(
            f'Could not find visible control: {selector}. '
            f'Current page URL: {self.page.url}. '
            f'Frame URLs: {[frame.url for frame in self.page.frames]}'
        )

    def _find_unique_plan_control(
        self,
        label,
        timeout=15000,
        preferred_root=None,
    ):
        pattern = re.compile(
            rf'^\s*{re.escape(label)}\s*$',
            re.I,
        )

        deadline = time.monotonic() + timeout / 1000

        while time.monotonic() < deadline:

            roots = list(self.page.frames)

            if preferred_root is not None:
                roots.insert(0, preferred_root)

            for root in roots:
                try:
                    controls = root.get_by_role(
                        'button',
                        name=pattern,
                    ).or_(
                        root.get_by_role(
                            'link',
                            name=pattern,
                        )
                    )

                    matches = []

                    for index in range(controls.count()):
                        control = controls.nth(index)

                        if (
                            control.is_visible()
                            and control.is_enabled()
                        ):
                            matches.append(control)

                    if len(matches) == 1:
                        return matches[0]

                    if len(matches) > 1:
                        raise RuntimeError(
                            f'Multiple visible {label} controls found.'
                        )

                except RuntimeError:
                    raise

                except Exception:
                    continue

            self.page.wait_for_timeout(250)

        raise RuntimeError(
            f'Could not locate the {label} control.'
        )

    


    def _wait_for_checkout_or_plan_replacement(
        self,
        timeout=60000,
    ):
        unavailable_pattern = re.compile(
            r'(?:selected|chosen)\s+plan'
            r'.*?(?:not\s+available|unavailable|'
            r'no longer available)',
            re.I,
        )

        confirmation_pattern = re.compile(
            r'are\s+you\s+sure',
            re.I,
        )

        deadline = time.monotonic() + timeout / 1000

        popup_messages = []

        # STEP 1: Detect unavailable plan popup.
        while time.monotonic() < deadline:

            root, message = self._find_plan_popup(
                unavailable_pattern
            )

            if message is not None:

                self._step(
                    'Selected Internet plan unavailable'
                )

                popup_messages.append(
                    self._acknowledge_plan_popup(
                        root,
                        message,
                    )
                )

                self._step(
                    'Plan unavailable popup acknowledged'
                )

                break

            # Check for normal checkout controls.
            for frame in self.page.frames:
                try:
                    video = frame.locator(
                        'input[type="radio"][name="video"]:visible'
                    )

                    phone = frame.locator(
                        'input[type="radio"][name="phone"]:visible'
                    )

                    if video.count() and phone.count():
                        return None

                except Exception:
                    continue

            self.page.wait_for_timeout(250)

        else:
            raise RuntimeError(
                'Neither checkout controls nor a plan '
                'unavailability popup appeared.'
            )

        # STEP 2: Cancel the unavailable plan checkout.
        self._step(
            'Locate Cancel control for unavailable plan'
        )

        cancel_button = self._find_unique_plan_control(
            label='Cancel',
            timeout=15000,
            preferred_root=root,
        )

        cancel_button.scroll_into_view_if_needed(
            timeout=10000
        )

        self._human_click(cancel_button)

        self._step(
            'Cancel clicked for unavailable plan checkout'
        )

        # STEP 3: Wait for cancellation confirmation.
        deadline = time.monotonic() + 30

        while time.monotonic() < deadline:

            confirmation_root, confirmation_message = (
                self._find_plan_popup(
                    confirmation_pattern
                )
            )

            if confirmation_message is not None:
                break

            self.page.wait_for_timeout(250)

        else:
            raise RuntimeError(
                'Plan cancellation confirmation '
                'popup was not detected.'
            )

        # STEP 4: Capture actual confirmation message.
        actual_message = " ".join(
            confirmation_message.inner_text().split()
        )

        popup_messages.append(actual_message)

        self._last_portal_message = actual_message

        self._publish_portal_message_event(
            self.event_callback,
            stage='INTERNET_PLAN_SELECTION',
        )

        self._step(
            'Plan cancellation confirmation detected'
        )

        # STEP 5: Locate Yes inside the confirmation dialog.
        confirmation_dialog = confirmation_message.locator(
            "xpath=ancestor::*["
            "@role='dialog' or "
            "@role='alertdialog' or "
            "contains(concat(' ', normalize-space(@class), ' '), "
            "' ui-dialog ')][1]"
        )

        yes_pattern = re.compile(
            r'^\s*Yes\s*$',
            re.I,
        )

        if confirmation_dialog.count() == 1:

            yes_button = confirmation_dialog.get_by_role(
                'button',
                name=yes_pattern,
            )

        else:

            yes_button = confirmation_root.get_by_role(
                'button',
                name=yes_pattern,
            )

        yes_button = yes_button.filter(visible=True)

        yes_button.wait_for(
            state='visible',
            timeout=15000,
        )

        if yes_button.count() != 1:
            raise RuntimeError(
                'Could not uniquely identify '
                'the plan cancellation Yes button.'
            )

        self._human_click(yes_button)

        confirmation_message.wait_for(
            state='hidden',
            timeout=15000,
        )

        self._step(
            'Unavailable plan cancellation confirmed'
        )

        # STEP 6: Verify return to Internet catalogue.
        self._wait_for_internet_catalogue(
            timeout=60000,
        )

        self._step(
            'Returned to available Internet plans page'
        )

        return '\n'.join(popup_messages)


    def _collect_visible_controls(self):
        """
        Collect visible controls from all frames for diagnostics.
        """
        results = []

        for frame in self.page.frames:
            try:
                controls = frame.locator(
                    'button:visible, '
                    'a:visible, '
                    'input:visible, '
                    '[role="button"]:visible'
                ).evaluate_all("""
                    elements => elements.slice(0, 50).map(el => ({
                        tag: el.tagName,
                        id: el.id || '',
                        value: el.value || '',
                        text: (
                            el.innerText ||
                            el.textContent ||
                            ''
                        ).trim().slice(0, 120),
                        className: String(el.className || '')
                    }))
                """)

                if controls:
                    results.append({
                        'frame_url': frame.url,
                        'controls': controls
                    })

            except Exception:
                continue

        return results




    def _checkout_frame(self):
        for _ in range(30):
            self._handle_portal_interruptions()
            for frame in self.page.frames:
                if 'allconnect-frame' in frame.url and 'checkout' in frame.url:
                    return frame
            self.page.wait_for_timeout(1000)
        raise RuntimeError('Embedded Allconnect checkout iframe did not load.')

    def _handle_portal_interruptions(self):
        """Handle safe informational portal interruptions before reacquiring frames."""
        for root in [self.page, *self.page.frames]:
            message = self._read_portal_message(root=root)
            if not message:
                continue
            if re.search(r'maintenance|temporarily unavailable', message, re.I):
                raise self._portal_condition(
                    status='MANUAL_REVIEW_REQUIRED',
                    scenario='PORTAL_MAINTENANCE',
                    stage='PORTAL_ACCESS',
                    message='The portal is unavailable for maintenance.',
                    root=root,
                )
            if re.search(r'session.*(expired|timed out)', message, re.I):
                controls = root.get_by_role('button', name=re.compile(r'OK|Reload|Continue', re.I))
                if controls.count():
                    self._human_click(controls.first)
                    self._step('Portal session interruption acknowledged; reacquiring checkout frame')
                    return True
            if re.search(r'promotion|special offer', message, re.I):
                controls = root.get_by_role('button', name=re.compile(r'Close|Dismiss|No Thanks|OK', re.I))
                if controls.count():
                    self._human_click(controls.first)
                    self._step('Unexpected portal promotion popup dismissed')
                    return True
        return False

    
    
    
    
    def _choose_radio_by_label(self, frame, group_name, option_pattern):
        """Select and verify a radio using its group name and visible label."""

        pattern = re.compile(option_pattern, re.IGNORECASE)

        radios = frame.locator(
            f'input[type="radio"][name="{group_name}"]'
        )

        count = radios.count()

        if count == 0:
            raise RuntimeError(
                f"No radio buttons found for group '{group_name}'. "
                f"Current URL: {frame.url}"
            )

        matches = []

        for index in range(count):
            radio = radios.nth(index)

            details = radio.evaluate("""
                el => {
                    const labels = Array.from(el.labels || [])
                        .map(label => label.innerText.trim());

                    return {
                        labels,
                        parentText: (
                            el.parentElement?.innerText || ''
                        ).trim(),
                        visible: !!(
                            el.offsetWidth ||
                            el.offsetHeight ||
                            el.getClientRects().length
                        ),
                        disabled: el.disabled
                    };
                }
            """)

            label_text = ' '.join(details['labels']).strip()
            if not label_text:
                label_text = details['parentText']
            label_text = re.sub(r'\s+', ' ', label_text).strip()

            if pattern.search(label_text):
                matches.append((radio, label_text, details))

        if not matches:
            available = []

            for index in range(count):
                radio = radios.nth(index)
                label = radio.evaluate("""
                el => ({
                    labels: Array.from(el.labels || [])
                        .map(label => label.innerText.trim()),
                    parentText: (
                        el.parentElement?.innerText || ''
                    ).trim()
                })
                """)

                available.append(label)

            raise RuntimeError(
                f"Could not match '{option_pattern}' in radio group "
                f"'{group_name}'. Available options: {available}"
            )

        if len(matches) > 1:
            raise RuntimeError(
                f"Multiple radio options matched '{option_pattern}' "
                f"in group '{group_name}'. Refusing ambiguous selection."
            )

        radio, label_text, details = matches[0]

        if not details['visible']:
            raise RuntimeError(
                f"Matching radio option '{label_text}' is not visible."
            )

        if details['disabled']:
            raise RuntimeError(
                f"Matching radio option '{label_text}' is disabled."
            )

        if not radio.is_checked():
            radio.check()

        if not radio.is_checked():
            raise RuntimeError(
                f"Radio selection could not be verified: "
                f"group='{group_name}', option='{label_text}'."
            )

        print(
            f"[AUTOMATION] Verified '{label_text}' "
            f"in radio group '{group_name}'."
        )

    
    def _handle_existing_provider_account_popup(
        self,
        frame,
        decision_callback,
    ) -> bool:
        """
        Detect an existing ProviderXX account popup and ask the caller
        whether to add the order to the existing account or cancel it.
        """

        portal_message = (
            "An active ProviderXX account already exists at this address."
        )

        popup = None
        popup_root = None

        # The popup may appear inside the checkout frame or on the main page.
        for root in (frame, self.page):
            message_locator = root.get_by_text(
                portal_message,
                exact=False,
            ).first

            try:
                message_locator.wait_for(
                    state="visible",
                    timeout=5000,
                )
                popup = message_locator
                popup_root = root
                break
            except Exception:
                continue

        # No existing-account popup: continue the normal workflow.
        if popup is None:
            return False

        # Preserve the actual message displayed by the portal.
        self._last_portal_message = portal_message

        self._step(
            "Existing ProviderXX account popup detected"
        )

        if decision_callback is None:
            raise RuntimeError(
                "Existing ProviderXX account requires caller selection."
            )

        
        decision = {
            "scenario": "CUSTOMER_ACCOUNT_EXISTS",
            "stage": "ACCOUNT_HOLDER_QUALIFICATION",
            "decision_type": "CUSTOMER_ACCOUNT_EXISTS",
            "message": portal_message,
            "portal_message": portal_message,
            "available_options": [
                {
                    "option_id": "ADD_TO_EXISTING",
                    "label": "Add to existing",
                },
                {
                    "option_id": "CANCEL_ORDER",
                    "label": "Cancel order",
                },
            ],
        }


        selected_option = decision_callback(decision)

        if selected_option not in {
            "ADD_TO_EXISTING",
            "CANCEL_ORDER",
        }:
            raise RuntimeError(
                "Invalid caller selection for existing ProviderXX account."
            )

        button_label = (
            "Add to existing account"
            if selected_option == "ADD_TO_EXISTING"
            else "Cancel order"
        )


        print("\n[DEBUG] EXISTING ACCOUNT POPUP DOM")

        print("[DEBUG] Selected option:", selected_option)
        print("[DEBUG] Popup root:", "frame" if popup_root == frame else "page")

        try:
            popup_details = popup.evaluate("""
                el => {
                    const ancestors = [];
                    let node = el;

                    for (let i = 0; node && i < 6; i++, node = node.parentElement) {
                        ancestors.push({
                            tag: node.tagName,
                            id: node.id,
                            className: node.className,
                            html: node.outerHTML.slice(0, 12000)
                        });
                    }

                    return ancestors;
                }
            """)

            print("[DEBUG] Popup ancestors:", popup_details)

        except Exception as exc:
            print("[DEBUG] Popup inspection error:", type(exc).__name__)

        for root_name, root in (("frame", frame), ("page", self.page)):
            try:
                controls = root.locator(
                    "button, input, a, [role='button'], [onclick]"
                ).evaluate_all("""
                    elements => elements.map(el => ({
                        tag: el.tagName,
                        type: el.getAttribute("type"),
                        text: (el.innerText || "").trim(),
                        value: el.value || "",
                        id: el.id,
                        className: el.className,
                        role: el.getAttribute("role"),
                        visible: !!(
                            el.offsetWidth ||
                            el.offsetHeight ||
                            el.getClientRects().length
                        ),
                        html: el.outerHTML.slice(0, 1500)
                    }))
                """)

                print(f"[DEBUG] {root_name} clickable controls:", controls)

            except Exception as exc:
                print(
                    f"[DEBUG] {root_name} control inspection error:",
                    type(exc).__name__
                )


        # Locate the actual portal option. Support button, input-button,
        # and text-based controls without assuming a particular HTML layout.
        candidates = [
            popup_root.get_by_role(
                "button",
                name=button_label,
                exact=True,
            ),
            popup_root.locator(
                f'input[type="button"][value="{button_label}"]'
            ),
            popup_root.locator(
                f'input[type="submit"][value="{button_label}"]'
            ),
            popup_root.get_by_text(
                button_label,
                exact=True,
            ),
        ]

        clicked = False

        for candidate in candidates:
            try:
                if candidate.count() > 0 and candidate.first.is_visible():
                    candidate.first.click(timeout=10000)
                    clicked = True
                    break
            except Exception:
                continue

        if not clicked:
            raise RuntimeError(
                f"Portal option '{button_label}' was not found or clickable."
            )

        if selected_option == "CANCEL_ORDER":
            self._step(
                "Caller selected Cancel order for existing ProviderXX account"
            )

            raise CallerRejectedOrder(
                "Caller selected Cancel order."
            )

        # Wait for the popup to close before continuing the same session.
        popup.wait_for(
            state="hidden",
            timeout=15000,
        )

        self._step(
            "Caller selected Add to existing; portal popup dismissed"
        )

        return True

    
    def _handle_past_due_balance_popup(
        self,
        frame,
        decision_callback,
    ) -> bool:
        """
        Detect the ProviderXX past-due balance popup, ask the caller
        to acknowledge it, click the portal OK button, and resume.
        """

        portal_message = (
            "This customer has a past-due balance of $245.67 "
            "with ProviderXX. The order can't continue until "
            "the balance is paid."
        )

        popup = None
        popup_root = None
        popup_container = None

        # Search both checkout frame and main page.
        for root in (frame, self.page):
            message_locator = root.get_by_text(
                portal_message,
                exact=True,
            ).first

            try:
                message_locator.wait_for(
                    state="visible",
                    timeout=5000,
                )

                popup = message_locator
                popup_root = root

                # Prefer a dialog container containing the exact message.
                containers = root.locator(
                    "[role='alertdialog'], [role='dialog'], "
                    ".ui-dialog, .modal.show, .modal"
                ).filter(has_text=portal_message)

                for index in range(containers.count()):
                    candidate = containers.nth(index)
                    if candidate.is_visible():
                        popup_container = candidate
                        break

                # Fallback to the nearest ancestor div containing controls.
                if popup_container is None:
                    ancestors = message_locator.locator(
                        "xpath=ancestor::div[.//button or .//input][1]"
                    )

                    if ancestors.count() > 0:
                        popup_container = ancestors.first

                break

            except Exception:
                continue

        # No past-due popup: continue normal workflow.
        if popup is None:
            return False

        self._last_portal_message = portal_message

        self._step("ProviderXX past-due balance popup detected")

        if decision_callback is None:
            raise RuntimeError(
                "Past-due balance requires caller acknowledgement."
            )

        decision = {
            "scenario": "CUSTOMER_PAST_DUE",
            "stage": "ACCOUNT_HOLDER_QUALIFICATION",
            "decision_type": "CUSTOMER_PAST_DUE",
            "message": portal_message,
            "portal_message": portal_message,
            "available_options": [
                {
                    "option_id": "ACKNOWLEDGE_PAST_DUE",
                    "label": "OK",
                }
            ],
        }

        selected_option = decision_callback(decision)

        if selected_option != "ACKNOWLEDGE_PAST_DUE":
            raise RuntimeError(
                "Invalid caller acknowledgement for past-due balance."
            )

        self._step("Caller acknowledged the past-due balance message")

        # Search for the actual OK control inside the popup.
        search_root = popup_container or popup_root

        candidates = [
            search_root.get_by_role(
                "button",
                name="OK",
                exact=True,
            ),
            search_root.locator(
                'input[type="button"][value="OK"]'
            ),
            search_root.locator(
                'input[type="submit"][value="OK"]'
            ),
            search_root.locator(
                '[role="button"]'
            ).filter(has_text="OK"),
        ]

        clicked = False

        for candidate in candidates:
            try:
                if candidate.count() > 0 and candidate.first.is_visible():
                    candidate.first.click(timeout=10000)
                    clicked = True
                    break
            except Exception:
                continue

        if not clicked:
            raise RuntimeError(
                "The portal past-due popup was detected and acknowledged, "
                "but its actual OK button could not be located or clicked."
            )

        # Confirm the popup has closed.
        popup.wait_for(
            state="hidden",
            timeout=15000,
        )

        self._step(
            "Past-due balance acknowledged; order cannot continue"
        )

        return True

    def _handle_qualification_choice_popup(
        self,
        frame,
        decision_callback,
        *,
        portal_message,
        scenario,
        decision_type,
        options,
        stage="ACCOUNT_HOLDER_QUALIFICATION",
        detection_timeout=5000,
    ):
        
        import re
        import time

        roots = [frame, self.page]

        message_pattern = re.compile(
            r"\s+".join(
                re.escape(word)
                for word in portal_message.split()
            ),
            re.IGNORECASE,
        )

        popup_root = None
        message_locator = None
        actual_message = None

        deadline = time.monotonic() + (
            detection_timeout / 1000
        )

        # Detect the actual simulator message.
        while time.monotonic() < deadline:
            for root in roots:
                if root is None:
                    continue

                try:
                    matches = root.get_by_text(
                        message_pattern
                    )

                    for index in range(matches.count()):
                        candidate = matches.nth(index)

                        if candidate.is_visible():
                            popup_root = root
                            message_locator = candidate
                            actual_message = " ".join(
                                candidate.inner_text().split()
                            )
                            break

                    if message_locator is not None:
                        break

                except Exception:
                    continue

            if message_locator is not None:
                break

            time.sleep(0.2)

        # This popup is not present.
        if message_locator is None:
            return False

        self._last_portal_message = actual_message

        self._step(
            f"Customer qualification decision: {scenario}"
        )

        self._publish_portal_message_event(
            self.event_callback,
            stage=stage,
        )

        if decision_callback is None:
            raise RuntimeError(
                "Customer qualification requires "
                "a caller decision."
            )

        decision = {
            "scenario": scenario,
            "stage": stage,
            "decision_type": decision_type,
            "message": actual_message,
            "portal_message": actual_message,
            "available_options": [
                {
                    "option_id": option["option_id"],
                    "label": option["label"],
                }
                for option in options
            ],
        }

        # Pause the existing browser session.
        selected_option_id = decision_callback(decision)

        selected_option = next(
            (
                option
                for option in options
                if option["option_id"] == selected_option_id
            ),
            None,
        )

        if selected_option is None:
            raise RuntimeError(
                "Invalid customer qualification decision."
            )

        button_label = selected_option["label"]

        button_pattern = re.compile(
            r"^\s*"
            + re.escape(button_label)
            + r"\s*$",
            re.IGNORECASE,
        )

        clicked = False

        # Search the detected popup root first.
        search_roots = [popup_root]

        for root in roots:
            if root is not None and root is not popup_root:
                search_roots.append(root)

        for root in search_roots:
            candidates = [
                root.get_by_role(
                    "button",
                    name=button_pattern,
                ),
                root.get_by_role(
                    "link",
                    name=button_pattern,
                ),
                root.locator(
                    'input[type="button"], '
                    'input[type="submit"]'
                ),
                root.get_by_text(
                    button_pattern,
                    exact=True,
                ),
            ]

            for locator in candidates:
                try:
                    for index in range(locator.count()):
                        candidate = locator.nth(index)

                        if not candidate.is_visible():
                            continue

                        if not candidate.is_enabled():
                            continue

                        tag_name = candidate.evaluate(
                            "(element) => element.tagName"
                        )

                        if tag_name.upper() == "INPUT":
                            value = (
                                candidate.get_attribute("value")
                                or ""
                            )

                            if not button_pattern.fullmatch(
                                value
                            ):
                                continue

                        candidate.click(timeout=5000)

                        clicked = True
                        break

                except Exception:
                    continue

                if clicked:
                    break

            if clicked:
                break

        if not clicked:
            raise RuntimeError(
                "The selected customer qualification "
                "portal action could not be clicked."
            )

        # Confirm that the popup has disappeared.
        message_locator.wait_for(
            state="hidden",
            timeout=15000,
        )

        self._step(
            f"Customer qualification decision applied: "
            f"{selected_option_id}"
        )

        # The popup has been successfully resolved.
        self._last_portal_message = None

        return True

    def _handle_existing_service_popup(
        self,
        frame,
        decision_callback,
        detection_timeout=5000,
    ):
        return self._handle_qualification_choice_popup(
            frame,
            decision_callback,

            portal_message=(
                "This customer has active ProviderXX "
                "service at another address. "
                "Is the customer moving?"
            ),

            scenario="CUSTOMER_EXISTING_SERVICE",

            decision_type="EXISTING_SERVICE_DECISION",

            stage="CUSTOMER_TYPE_SELECTION",

            options=[
                {
                    "option_id": "TRANSFER_SERVICE",
                    "label": "Yes, transfer service",
                },
                {
                    "option_id": "NEW_SERVICE",
                    "label": "No, new service",
                },
            ],

            detection_timeout=detection_timeout,
        )

    def _publish_automation_event(self, event_callback, event, **data):
        if not callable(event_callback):
            return

        try:
            event_callback({
                "event": event,
                **data,
            })
        except Exception as exc:
            # Notification errors must never interrupt browser automation.
            print(f"[WEBSOCKET EVENT ERROR] {type(exc).__name__}")

    def _publish_portal_message_event(
        self,
        event_callback,
        stage=None,
    ):
        message = self._last_portal_message

        if not message:
            return

        self._publish_automation_event(
            event_callback,
            "portal_message",
            stage=stage or (
                self.steps[-1] if self.steps else "UNKNOWN"
            ),
            portal_message=message,
        )


    def _debug_autopay_radios(self, frame):
        radios = frame.locator(
            'input[type="radio"][name="autopay"]'
        )

        print("\n[AUTOPAY RADIO DIAGNOSTIC]")
        print("Radio count:", radios.count())

        for index in range(radios.count()):
            details = radios.nth(index).evaluate("""
                el => {
                    const labels = Array.from(el.labels || [])
                        .map(label => label.innerText.trim());

                    let ancestors = [];
                    let node = el;

                    for (let i = 0; i < 4 && node; i++) {
                        ancestors.push({
                            tag: node.tagName,
                            id: node.id,
                            className: String(node.className || ""),
                            text: (node.innerText || "").trim().slice(0, 250)
                        });
                        node = node.parentElement;
                    }

                    return {
                        value: el.value,
                        checked: el.checked,
                        disabled: el.disabled,
                        id: el.id,
                        labels,
                        ancestors
                    };
                }
            """)

            print(f"Radio {index + 1}:", details)

    
    
    
    def _select_installation_radio(
        self,
        frame,
        option_value: str,
        option_label: str
    ):
        """
        Select installation option using the actual portal HTML.
        Radio inputs have no value or id attributes.
        """

        installation_box = frame.locator(
            'div.box.itype'
        ).first

        installation_box.wait_for(
            state='visible',
            timeout=15000
        )

        option_labels = installation_box.locator(
            'label.g-opt'
        )

        target_label = None

        for index in range(option_labels.count()):
            label = option_labels.nth(index)
            label_text = label.inner_text().strip().upper()

            if option_value.upper() in label_text:
                target_label = label
                break

        if target_label is None:
            raise RuntimeError(
                f'Installation option {option_value} not found.'
            )

        radio = target_label.locator(
            'input[type="radio"]'
        )

        if radio.count() != 1:
            raise RuntimeError(
                f'Expected one radio input for {option_value}.'
            )

        # Select through the actual label.
        if not radio.is_checked():
            target_label.click(timeout=10000)

        # Wait for the portal to update its checked state.
        radio.wait_for(state='attached')

        if not radio.is_checked():
            raise RuntimeError(
                f'{option_label} was not selected by the portal.'
            )

        self._step(
            f'{option_label} selected and verified'
        )


    
    
    
    def _place_order_and_get_portal_id(self, frame):
        """
        Complete the final order submission for both Case 1 and Case 2.

        1. Verify Order Summary.
        2. Click Place Order exactly once.
        3. Wait for final confirmation.
        4. Extract the portal-generated Order ID.
        """
        self._step("ENTERED FINAL PLACE ORDER FUNCTION")

        # --------------------------------------------------
        # 1. Verify Order Summary after navigation
        # --------------------------------------------------

        self._step(
            "Waiting for Order Summary navigation to complete"
        )

        # The previous checkout iframe may be detached after
        # the portal navigates to the Order Summary page.
        # Therefore, do not use the old frame reference here.

        try:
            self.page.wait_for_url(
                    re.compile(r".*/order-summary(?:/|\?).*"),
                    timeout=30000
                )
        except Exception:
            # If already on the Order Summary URL, continue.
            if "/order-summary/" not in self.page.url.lower():
                    raise RuntimeError(
                        "Portal did not navigate to the Order Summary page. "
                        f"Current URL: {self.page.url}"
                    )

        self._step(
            f"Order Summary navigation confirmed: {self.page.url}"
        )

        # --------------------------------------------------
        # 2. Find Place Order on the parent page
        # --------------------------------------------------

        place_order = self.page.locator(
            'form#checkoutForm input#placeOrder'
        )

        place_order.wait_for(
            state="visible",
            timeout=20000
        )

        if place_order.count() != 1:
            raise RuntimeError(
                f"Expected exactly one Place Order button, "
                f"found {place_order.count()}."
            )

        if not place_order.is_visible():
            raise RuntimeError(
                "Place Order button is not visible."
            )

        if not place_order.is_enabled():
            raise RuntimeError(
                "Place Order button is disabled."
            )

        button_info = place_order.evaluate("""
            element => ({
                id: element.id,
                value: element.value,
                disabled: element.disabled,
                formId: element.form?.id,
                formAction: element.form?.action,
                formMethod: element.form?.method,
                eventId: element.form?.querySelector(
                    'input[name="_eventId"]'
                )?.value
            })
        """)

        self._step(
            f"Place Order diagnostics: {button_info}"
        )

        # --------------------------------------------------
        # 3. Capture click and submit events
        # --------------------------------------------------

        self.page.evaluate("""
            () => {
                window.__placeOrderEvents = [];

                const button = document.querySelector(
                    'form#checkoutForm input#placeOrder'
                );

                const form = document.querySelector(
                    'form#checkoutForm'
                );

                if (!button || !form) {
                    throw new Error(
                        'Place Order button or checkout form missing.'
                    );
                }

                button.addEventListener(
                    'click',
                    event => {
                        window.__placeOrderEvents.push({
                            type: 'click',
                            trusted: event.isTrusted
                        });
                    },
                    true
                );

                form.addEventListener(
                    'submit',
                    event => {
                        window.__placeOrderEvents.push({
                            type: 'submit',
                            trusted: event.isTrusted
                        });
                    },
                    true
                );
            }
        """)

        # --------------------------------------------------
        # 4. Click Place Order exactly once
        # --------------------------------------------------

        self._step(
            "Submitting final order using browser interaction"
        )

        place_order.scroll_into_view_if_needed()

        # Do not retry this click automatically.
        place_order.click(timeout=15000)

        self._step("Place Order click completed")

        self.page.wait_for_timeout(2000)

        try:
            event_results = self.page.evaluate(
                "() => window.__placeOrderEvents || []"
            )
        except Exception:
            # The page may have navigated and replaced its document.
            event_results = ["Original document no longer available"]

        self._step(
            f"Place Order browser events: {event_results}"
        )

        self._step(
            f"URL after Place Order: {self.page.url}"
        )

        # --------------------------------------------------
        # 5. Wait for final confirmation and Order ID
        # --------------------------------------------------

        confirmation_patterns = [
            r"Thank\s+you",
            r"Close\s+Call",
            r"order\s+(?:successfully\s+)?placed",
            r"order\s+confirmation"
        ]

        order_id_patterns = [
            (
                r"\b(?:your\s+)?order\s+"
                r"(?:id|number)\s*(?:is\s*)?[:#]?\s*"
                r"([A-Z0-9][A-Z0-9-]{5,})\b"
            ),
            (
                r"\bconfirmation\s+"
                r"(?:id|number)\s*(?:is\s*)?[:#]?\s*"
                r"([A-Z0-9][A-Z0-9-]{5,})\b"
            )
        ]

        confirmation_page = None
        confirmation_frame = None
        confirmation_text = ""
        portal_order_id = None

        self._step(
            "Waiting for final portal confirmation and generated Order ID"
        )

        for attempt in range(60):

            pages = list(self.page.context.pages)

            for current_page in pages:

                for current_frame in current_page.frames:

                    try:
                        body_text = current_frame.locator(
                            "body"
                        ).inner_text(timeout=1500)

                        if not body_text:
                            continue

                        has_confirmation = any(
                            re.search(
                                pattern,
                                body_text,
                                re.I
                            )
                            for pattern in confirmation_patterns
                        )

                        extracted_id = None

                        for pattern in order_id_patterns:

                            match = re.search(
                                pattern,
                                body_text,
                                re.I
                            )

                            if match:
                                extracted_id = match.group(1)
                                break

                        # Both conditions must exist in the same frame.
                        if has_confirmation and extracted_id:

                            confirmation_page = current_page
                            confirmation_frame = current_frame
                            confirmation_text = body_text
                            portal_order_id = extracted_id

                            break

                    except Exception:
                        continue

                if confirmation_page and portal_order_id:
                    break

            if confirmation_page and portal_order_id:
                break

            self.page.wait_for_timeout(1000)

        # --------------------------------------------------
        # 6. Do not report success without the portal ID
        # --------------------------------------------------

        if not confirmation_page or not portal_order_id:

            diagnostic_pages = []

            for current_page in self.page.context.pages:

                page_info = {
                    "url": current_page.url,
                    "frames": []
                }

                for current_frame in current_page.frames:

                    try:
                        text_content = current_frame.locator(
                            "body"
                        ).inner_text(timeout=1000)

                        page_info["frames"].append({
                            "url": current_frame.url,
                            "confirmation_detected": any(
                                re.search(
                                    pattern,
                                    text_content,
                                    re.I
                                )
                                for pattern in confirmation_patterns
                            ),
                            "order_id_detected": any(
                                re.search(
                                    pattern,
                                    text_content,
                                    re.I
                                )
                                for pattern in order_id_patterns
                            )
                        })

                    except Exception:
                        continue

                diagnostic_pages.append(page_info)

            self._step(
                f"Final submission diagnostics: {diagnostic_pages}"
            )

            diagnostic_text = " ".join(
                page.get('url', '') + ' ' + ' '.join(
                    frame.get('url', '') for frame in page.get('frames', [])
                )
                for page in diagnostic_pages
            )
            diagnostic_text += ' ' + (self._read_portal_message() or '')
            try:
                diagnostic_text += ' ' + self.page.locator('body').inner_text(timeout=1500)
            except Exception:
                pass
            post_rules = (
                (r'duplicate|already submitted|second submit', 'DUPLICATE_SUBMISSION_PROTECTION'),
                (r'different speed|speed.*mismatch', 'ORDER_DETAILS_MISMATCH'),
                (r'place order.*(failed|error)|unable to place', 'ORDER_NOT_PLACED'),
                (r'close call|confirmation.*id.*missing', 'CONFIRMATION_ID_MISSING'),
            )
            for pattern, status in post_rules:
                if re.search(pattern, diagnostic_text, re.I):
                    raise self._portal_condition(
                        status=status,
                        scenario=status,
                        stage='ORDER_CONFIRMATION',
                        message='The portal did not provide the expected final order confirmation.',
                        root=self.page,
                    )

            raise RuntimeError(
                "Final order verification incomplete. "
                f"Portal Order ID: {portal_order_id}. "
                f"Current URL: {self.page.url}. "
                "The order may have been submitted, but final "
                "confirmation was not verified. Check the portal "
                "before attempting another submission."
            )

        # --------------------------------------------------
        # 7. Confirm successful order placement
        # --------------------------------------------------

        self._step(
            "Final confirmation page detected"
        )

        self._step(
            f"Portal order successfully placed. "
            f"Order ID: {portal_order_id}"
        )

        return {
            "status": "ORDER_PLACED",
            "portal_order_id": portal_order_id,
            "confirmation_message": (
                "Final confirmation received. "
                "Portal order successfully placed."
            ),
            "current_url": confirmation_page.url,
            "steps": self.steps,
            "screenshot": None
        }

    
    def _capture_checkout_pricing(self, frame):
        """
        Capture visible checkout pricing information.
        Does not read or log customer payment credentials.
        """

        self._step('Capture actual checkout pricing')

        try:
            page_text = frame.locator('body').inner_text(timeout=15000)
        except Exception as exc:
            raise RuntimeError(
                f'Could not read checkout pricing information: {exc}'
            )

        relevant_keywords = (
            'price',
            'monthly',
            'total',
            'fee',
            'installation',
            'discount',
            'autopay',
            'broadband',
            'equipment',
            'gateway',
            'video',
            'phone',
            'gigabit',
            'mbps',
            '1-year',
            '5-year',
            'call for pricing',
        )

        relevant_lines = []

        for line in page_text.splitlines():
            cleaned = ' '.join(line.split())

            if not cleaned:
                continue

            if any(
                keyword in cleaned.casefold()
                for keyword in relevant_keywords
            ):
                relevant_lines.append(cleaned)

            # Extract monetary values for later comparison.
            amounts = re.findall(
                r'\$\s?\d[\d,]*(?:\.\d{2})?',
                page_text
            )

            snapshot = {
                'pricing_lines': relevant_lines,
                'displayed_amounts': amounts,
                'captured': True,
            }

            self._step(
                f'Checkout pricing captured: '
                f'{len(relevant_lines)} relevant lines'
            )

        return snapshot

    
    def _review_final_order_price(self, frame, decision_callback):
        """
        Pause before final submission and ask the caller to confirm
        the actual pricing displayed on the provider's Order Review page.
        """

        self._step("Capturing final order pricing")

        if decision_callback is None:
            raise RuntimeError(
                "Final price confirmation is unavailable. "
                "Order submission has been stopped for safety."
            )

        snapshot = self._capture_checkout_pricing(frame)

        if not snapshot.get("captured"):
            raise RuntimeError(
                "Unable to capture final order pricing. "
                "Order submission has been stopped."
            )

        # Remove personal authorization text and irrelevant page headings.
        ignored_phrases = (
            "mandatory",
            "installation & payment",
        )

        pricing_lines = []
        seen_lines = set()

        for line in snapshot.get("pricing_lines", []):
            clean_line = " ".join(line.split())

            if not clean_line:
                continue

            if any(
                phrase in clean_line.casefold()
                for phrase in ignored_phrases
            ):
                continue

            normalized = clean_line.casefold()

            if normalized not in seen_lines:
                seen_lines.add(normalized)
                pricing_lines.append(clean_line)

        if not pricing_lines:
            raise RuntimeError(
                "No readable pricing details were found on the "
                "Order Review page. Submission has been stopped."
            )

        breakdown = "\n".join(
            f"- {line}" for line in pricing_lines
        )

        message = (
            "FINAL ORDER PRICE REVIEW\n\n"
            "The provider portal is displaying the following "
            "final pricing details:\n\n"
            f"{breakdown}\n\n"
            "Please review the prices and charges carefully. "
            "Confirm to submit this order, or reject to stop "
            "without submitting."
        )

        decision = {
            "scenario": "FINAL_ORDER_REVIEW",
            "stage": "ORDER_REVIEW_BEFORE_SUBMISSION",
            "message": message,
            "portal_message": "\n".join(pricing_lines),
            "decision_type": "FINAL_PRICE_CONFIRMATION",
            "available_options": [
                {
                    "option_id": "CONFIRM_ORDER",
                    "label": "Confirm prices and submit order"
                },
                {
                    "option_id": "REJECT_ORDER",
                    "label": "Reject prices and stop order"
                }
            ]
        }

        self._step("Waiting for caller final price confirmation")

        selected_option = decision_callback(decision)

        if selected_option == "CONFIRM_ORDER":
            self._step("Caller confirmed final order pricing")
            return True

        if selected_option == "REJECT_ORDER":
            self._step("Caller rejected final order pricing")
            raise CallerRejectedOrder(
                "Caller rejected the final order pricing. "
                "The order was not submitted."
            )

        raise RuntimeError(
            "Invalid final price confirmation response. "
            "The order was not submitted."
        )



    def _checkout_and_account(
        self,
        data: dict[str, Any],
        identity_data: dict[str, str] | None = None,
        payment_data: dict[str, str] | None = None,
        cvv: str | None = None,
        decision_callback=None
    ):
        order, q, disclosures = data['order'], data['qualification'], data['disclosures']


        
        # -------------------------------------------------
        # STEP 1 - VIDEO AND PHONE SERVICE SELECTION
        # -------------------------------------------------

        self._step('Configure checkout services')

        # Service-selection controls may be on the parent page or
        # inside one of its frames. Find the frame containing the
        # actual video/phone radio groups.
        frame = self._checkout_frame()


        # Wait for checkout service controls to load.
        self._step('Waiting for checkout video and phone controls')

        video_radios = frame.locator(
            'input[type="radio"][name="video"]'
        )

        phone_radios = frame.locator(
            'input[type="radio"][name="phone"]'
        )

        try:
            video_radios.first.wait_for(
                state='attached',
                timeout=30000
            )

            phone_radios.first.wait_for(
                state='attached',
                timeout=30000
            )

        except Exception as exc:
            radio_details = frame.locator(
                'input[type="radio"]'
            ).evaluate_all("""
                elements => elements.map(el => ({
                    name: el.name,
                    value: el.value,
                    labels: Array.from(el.labels || [])
                        .map(label => label.innerText.trim())
                }))
            """)

            raise RuntimeError(
                'Checkout service controls did not load within 30 seconds. '
                f'Available radio groups: {radio_details}. '
                f'Frame URL: {frame.url}. '
                f'Error type: {type(exc).__name__}'
            ) from None

        self._step('Checkout video and phone controls loaded')

        addon_message = self._read_portal_message(root=frame)
        if addon_message and re.search(
            r'(phone|tv|video).*(unavailable|not available)',
            addon_message,
            re.I,
        ):
            raise self._portal_condition(
                status='ADDON_UNAVAILABLE',
                scenario='ADDON_UNAVAILABLE',
                stage='ADDON_SELECTION',
                message='The portal reported that a requested add-on is unavailable.',
                root=frame,
            )


        self._step('Configure video and phone add-ons')

        video_packages = {
            'ULTIMATE_TV': r'Ultimate TV',
            'POPULAR_TV': r'Popular TV',
            'WORLD_SOCCER_TICKET': r'World Soccer Ticket',
        }

        phone_packages = {
            'PROVIDERXX_VOICE_PREMIER': r'ProviderXX Voice Premier',
        }

        print("\n[DEBUG] CHECKOUT RADIO GROUPS")

        radio_details = frame.locator(
            'input[type="radio"]'
        ).evaluate_all("""
            elements => elements.map(el => ({
                name: el.name,
                value: el.value,
                checked: el.checked,
                labels: Array.from(el.labels || [])
                    .map(label => label.innerText.trim())
            }))
        """)

        print("[DEBUG] Radio inputs:", radio_details)
        print(
            "[DEBUG] Video group count:",
            frame.locator(
                'input[type="radio"][name="video"]'
            ).count()
        )

        print(
            "[DEBUG] Phone group count:",
            frame.locator(
                'input[type="radio"][name="phone"]'
            ).count()
        )

        # Select video only when requested.
        if order.get('video_service', False):
            video_package = order.get('video_package')

            if video_package not in video_packages:
                raise RuntimeError(
                    f'Unsupported video package: {video_package}'
                )

            self._choose_radio_by_label(
                frame,
                'video',
                video_packages[video_package]
            )
        else:
            self._choose_radio_by_label(
                frame,
                'video',
                r'^None$'
            )

        # Select phone only when requested.
        if order.get('phone_service', False):
            phone_package = order.get('phone_package')

            if phone_package not in phone_packages:
                raise RuntimeError(
                    f'Unsupported phone package: {phone_package}'
                )

            self._choose_radio_by_label(
                frame,
                'phone',
                phone_packages[phone_package]
            )
        else:
            self._choose_radio_by_label(
                frame,
                'phone',
                r'^None$'
            )

        self._review_pause('video and phone add-on selections')

        forward = frame.locator(
            'input[type="button"][value*="Forward"]'
        )

        # Temporary P7 diagnostic.
        for current_frame in self.page.frames:
            overlays = current_frame.locator(
                '.notice-overlay:visible'
            )

            for index in range(overlays.count()):
                overlay = overlays.nth(index)

                print(
                    '[P7 DEBUG] Visible notice overlay:',
                    flush=True,
                )

                print(
                    " ".join(
                        overlay.inner_text().split()
                    ),
                    flush=True,
                )

                controls = overlay.locator(
                    'button, input[type="button"], '
                    '[role="button"]'
                )

                for control_index in range(controls.count()):
                    control = controls.nth(control_index)

                    if control.is_visible():
                        print(
                            '[P7 DEBUG] Popup button:',
                            control.get_attribute('value')
                            or control.inner_text(),
                            flush=True,
                        )

        self._human_click(forward)

        # -------------------------------------------------
        # STEP 2 - CHECKOUT FRAME
        # -------------------------------------------------

        frame = self._checkout_frame()

        self._review_pause('checkout service selections')
        frame.wait_for_timeout(500)


        # Broadband labels: select only the choice supplied in the API request.
        label_choice = disclosures['broadband_label_choice']
        self._choose_radio_by_label(frame, 'labels', r'Customer requested' if label_choice == 'REQUESTED' else r'Customer did not request')
        if not disclosures.get('broadband_label_acknowledged', False):
            raise RuntimeError('Customer broadband-label acknowledgement is false; stopped without checking the Read box.')
        # Acknowledgement is represented by the visible Read checkbox on this page.
        read_box = frame.get_by_role('checkbox').first
        self._human_check(read_box)
        equipment_pattern = r'Leased Gateway' if order['equipment_type']=='LEASED_GATEWAY' else r'EQUIPMENT OWN'
        try:
            self._choose_radio_by_label(frame, 'equipment', equipment_pattern)
        except RuntimeError:
            equipment_options = self._decision_options_from_radios(frame, 'equipment')
            if not equipment_options:
                raise self._portal_condition(
                    status='EQUIPMENT_UNAVAILABLE',
                    scenario='EQUIPMENT_STOCK',
                    stage='EQUIPMENT_SELECTION',
                    message='The requested equipment is unavailable in the portal.',
                    root=frame,
                )
            if decision_callback is None:
                raise self._portal_condition(
                    status='DECISION_REQUIRED',
                    scenario='EQUIPMENT_STOCK',
                    stage='EQUIPMENT_SELECTION',
                    message='Choose an available equipment option.',
                    root=frame,
                    options=equipment_options,
                )
            selected = decision_callback({
                'scenario': 'EQUIPMENT_STOCK',
                'stage': 'EQUIPMENT_SELECTION',
                'decision_type': 'EQUIPMENT_SELECTION',
                'message': 'The requested equipment is unavailable. Choose an available option.',
                'portal_message': self._read_portal_message(root=frame),
                'available_options': equipment_options,
            })
            selected_option = next(
                (item for item in equipment_options if item['option_id'] == selected),
                None,
            )
            if selected_option is None:
                raise RuntimeError('Invalid equipment selection received.')
            self._choose_radio_by_label(
                frame, 'equipment', re.escape(selected_option['label'])
            )
        if order.get('now_tv', False): self._choose_radio_by_label(frame, 'nowtv', r'NOW TV')


       
        self._review_pause('checkout broadband label and equipment selections')

        # Click the visible Forward button on the broadband labels/equipment page.
        forward = frame.locator(
            'input[type="button"][value*="Forward"]:visible'
        )

        if forward.count() != 1:
            raise RuntimeError(
                'Expected exactly one visible Forward button on the '
                f'broadband labels/equipment page; found {forward.count()}.'
            )

        if not forward.is_enabled():
            raise RuntimeError(
                'Forward button is disabled on the broadband labels/equipment page.'
            )

        self._human_click(forward)

        self._step('Waiting for Account Holder Qualification')

        # Wait for the actual Account Holder question before using
        # any Account Holder selectors.
        account_holder_question = re.compile(
            r'Verify\s+that\s+you\s+are\s+speaking\s+to\s+the\s+Account\s+Holder',
            re.I
        )

        try:
            frame.get_by_text(
                account_holder_question
            ).first.wait_for(
                state='visible',
                timeout=30000
            )
        except PlaywrightTimeoutError:
            raise RuntimeError(
                'The second Forward button was clicked, but Account Holder '
                'Qualification did not appear. '
                f'Current frame URL: {frame.url}. '
                f'Current page text: {frame.locator("body").inner_text()[:1000]}'
            )

        # Reacquire the checkout frame after the page transition.
        frame = self._checkout_frame()

        frame.get_by_text(
            account_holder_question
        ).first.wait_for(
            state='visible',
            timeout=15000
        )

        self._step('Account Holder Qualification page detected')

        
        # Account holder is pre-populated from Basic Information.
        # Do not modify the name, prefix, middle initial or suffix.

        holder = frame.get_by_role(
            'combobox',
            name='Account holder'
        )

        # Verify whether the agent is speaking to the account holder.
        verified = (
            'Yes' if q['speaking_to_account_holder'] else 'No'
        )

        self._choose_radio_by_label(
            frame,
            'verified',
            rf'^{verified}$'
        )
        self._check_qualification_portal_message(frame)

        self._step(
            f'Account Holder verification selected: {verified}'
        )

        if q['speaking_to_account_holder']:

            # Name details are already populated from Basic Information.
            # Only contact phone and email need to be entered.

            phone_field = frame.get_by_label('Contact phone')
            email_field = frame.get_by_label('Email Address')

            phone_field.wait_for(state='visible', timeout=15000)
            email_field.wait_for(state='visible', timeout=15000)

            self._human_type(
                phone_field,
                data['customer']['phone']
            )

            self._human_type(
                email_field,
                data['customer']['email']
            )

            self._step(
                'Account holder contact phone and email populated'
            )

        else:
            self._step(
                'Agent is not speaking to the account holder; '
                'contact fields skipped'
            )

        self._step('Fill account-holder and contact information')




        # 2. Current ProviderXX customer.
        current_choice = (
            'Yes' if q['existing_provider_customer'] else 'No'
        )
        self._choose_radio_by_label(
            frame, 'current', rf'^{current_choice}$'
        )
        self._check_qualification_portal_message(frame)

        # 3. EZ-Enroll.
        ez_choice = 'Yes' if q['ez_enroll'] else 'No'
        self._choose_radio_by_label(
            frame, 'ez', rf'^{ez_choice}$'
        )

        
        # 4. Automatic Payments and Paperless Billing.
        expected_autopay = (
            'Yes' if q['autopay_paperless_discount'] else 'No'
        )

        autopay_radios = frame.locator(
            'input[type="radio"][name="autopay"]'
        )

        selected_radio = None

        # Identify the radio using its actual associated label.
        for index in range(autopay_radios.count()):
            radio = autopay_radios.nth(index)

            label_text = radio.evaluate("""
                el => Array.from(el.labels || [])
                    .map(label => label.innerText.trim())
                    .join(' ')
            """)

            if label_text.strip().casefold() == expected_autopay.casefold():
                selected_radio = radio
                break

        if selected_radio is None:
            raise RuntimeError(
                f'Automatic Payments option {expected_autopay} '
                'was not found.'
            )

        # If already selected, verify it. Otherwise select it only
        # when the portal allows the action.
        if not selected_radio.is_checked():
            if not selected_radio.is_enabled():
                raise RuntimeError(
                    f'Automatic Payments option {expected_autopay} '
                    'is disabled and not selected.'
                )

            self._human_check(selected_radio)

        if not selected_radio.is_checked():
            raise RuntimeError(
                'Automatic Payments selection could not be verified.'
            )

        self._step(
            f'Automatic Payments selection verified: {expected_autopay}'
        )

        
        # 5. Step 2 – EZ-Enroll disclosures.
        # The current portal displays TWO Read checkboxes when EZ-Enroll = Yes.
        

        # 5. Step 2 – EZ-Enroll disclosures.
        ez_enroll_selected = bool(q.get('ez_enroll', False))

        required_acknowledgements = {
            'account_disclosure_acknowledged': 'Account disclosure',
        }

        if ez_enroll_selected:
            required_acknowledgements.update({
                'ez_enroll_disclosure_acknowledged': 'EZ-Enroll disclosure',
                'autopay_paperless_disclosure_acknowledged':
                    'Automatic Payments and Paperless Billing disclosure',
            })

        for field_name, label in required_acknowledgements.items():
            if not q.get(field_name, False):
                raise RuntimeError(
                    f'{label} has not been acknowledged. '
                    'Stopped before selecting Read checkboxes.'
                )

        # Use the actual associated labels as the primary identification.
        all_visible_checkboxes = frame.locator(
            'input[type="checkbox"]:visible'
        )

        read_checkbox_indexes = []

        for index in range(all_visible_checkboxes.count()):
            checkbox = all_visible_checkboxes.nth(index)

            label_text = checkbox.evaluate("""
                el => {
                    const labels = Array.from(el.labels || [])
                        .map(label => label.innerText.trim());

                    if (labels.length) return labels.join(' ');

                    const parent = el.parentElement;
                    return parent ? parent.innerText.trim() : '';
                }
            """)

            if 'read' in label_text.casefold():
                read_checkbox_indexes.append(index)

        expected_read_count = 2 if ez_enroll_selected else 1

        if len(read_checkbox_indexes) > expected_read_count:
            disclosure_options = [
                {'option_id': 'ACKNOWLEDGE_ADDITIONAL_DISCLOSURE', 'label': 'Acknowledge the additional disclosure'},
                {'option_id': 'REJECT_ADDITIONAL_DISCLOSURE', 'label': 'Do not continue'},
            ]
            if decision_callback is None:
                raise self._portal_condition(
                    status='DECISION_REQUIRED',
                    scenario='ADDITIONAL_DISCLOSURE',
                    stage='DISCLOSURES',
                    message='The portal requires an additional disclosure acknowledgement.',
                    root=frame,
                    options=disclosure_options,
                )
            disclosure_choice = decision_callback({
                'scenario': 'ADDITIONAL_DISCLOSURE',
                'stage': 'DISCLOSURES',
                'decision_type': 'DISCLOSURE_CONFIRMATION',
                'message': 'The portal requires an additional disclosure acknowledgement.',
                'portal_message': self._read_portal_message(root=frame),
                'available_options': disclosure_options,
            })
            if disclosure_choice == 'REJECT_ADDITIONAL_DISCLOSURE':
                raise CallerRejectedOrder('Caller rejected the additional disclosure.')
            if disclosure_choice != 'ACKNOWLEDGE_ADDITIONAL_DISCLOSURE':
                raise RuntimeError('Invalid disclosure decision received.')

        if len(read_checkbox_indexes) < expected_read_count:
            raise RuntimeError(
                f'Step 2: expected {expected_read_count} Read checkbox(es), '
                f'but identified {len(read_checkbox_indexes)}. '
                'Stopped rather than selecting unrelated checkboxes.'
            )

        for number, index in enumerate(read_checkbox_indexes, start=1):
            checkbox = all_visible_checkboxes.nth(index)

            if not checkbox.is_checked():
                self._human_check(checkbox)

            if not checkbox.is_checked():
                raise RuntimeError(
                    f'Step 2 Read checkbox {number} could not be verified.'
                )

            self._step(
                f'Step 2 Read checkbox {number} selected and verified'
            )

        self._step(
            f'Step 2 completed - EZ-Enroll '
            f'{"Yes" if ez_enroll_selected else "No"}'
        )




        # 6. Mailing address.
        mailing_choice = (
            'Yes' if q['mailing_same_as_service'] else 'No'
        )
        self._choose_radio_by_label(
            frame, 'mailing', rf'^{mailing_choice}$'
        )

        # 7. Shipping address.
        shipping_choice = (
            'Yes' if q['shipping_same_as_service'] else 'No'
        )
        self._choose_radio_by_label(
            frame, 'shipping', rf'^{shipping_choice}$'
        )

        if (
            not q['mailing_same_as_service']
            or not q['shipping_same_as_service']
        ):
            raise RuntimeError(
                'Separate mailing/shipping addresses require '
                'verified address selectors. Stopped for manual review.'
            )

        self._step('Account-holder qualification selections completed')
        self._review_pause('checkout account-holder and contact information')
        frame.locator(
            'input[type="button"][value*="Forward"]'
        ).click()

        self._step(
            'Forward clicked after Account Holder Qualification'
        )
        # Handle customer name mismatch and caller correction.
        name_mismatch_handled = (
            self._handle_customer_name_mismatch(
                frame=frame,
                data=data,
                decision_callback=decision_callback,
            )
        )

        # Handle the existing ProviderXX account popup if it appears.
        existing_account_detected = (
            self._handle_existing_provider_account_popup(
                frame,
                decision_callback,
            )
        )

        past_due_detected = self._handle_past_due_balance_popup(
            frame,
            decision_callback,
        )

        if past_due_detected:
            return {
                "status": "MANUAL_REVIEW_REQUIRED",
                "automation_status": "MANUAL_REVIEW_REQUIRED",
                "scenario": "CUSTOMER_PAST_DUE",
                "stage": "ACCOUNT_HOLDER_QUALIFICATION",
                "message": (
                    "The customer has an outstanding ProviderXX balance. "
                    "The order cannot continue until the balance is paid."
                ),
                "portal_message": self._last_portal_message,
                "portal_order_id": None,
            }


        self._step('Continue to installation and payment')
        # Check for a portal qualification response before
        # proceeding to credit check or payment.
        self._check_qualification_portal_message(frame)

        
        # 1. Credit check - conditional based on EZ-Enroll.
        if q.get('ez_enroll', False):
            self._step('EZ-Enroll selected - credit check not required')
            print(
                '\n[EZ-ENROLL]'
                '\nCredit check is skipped.'
                '\nCustomer credit-card information will be collected '
                'in the payment section.'
            )

        else:
            self._step('Automated Credit Check Required')

            if not identity_data:
                raise RuntimeError(
                    'Encrypted identity handoff is missing. '
                    'Stopped before credit check.'
                )

            ssn_value = identity_data.get('ssn')
            dob_value = identity_data.get('dob')

            if not ssn_value or not dob_value:
                raise RuntimeError(
                    'Identity details are incomplete. '
                    'Stopped before credit check.'
                )

            # The portal's visible labels are not programmatically
            # associated with their input elements. Locate each input
            # using the text label immediately before it.
            
            # Identify the Credit Check panel using its visible heading.
            credit_heading = frame.get_by_text(
                'CREDIT CHECK',
                exact=True
            ).first

            credit_heading.wait_for(
                state='visible',
                timeout=15000
            )

            # Locate the nearest panel containing the credit-check inputs.
            credit_panel = credit_heading.locator(
                "xpath=ancestor::*[.//input"
                "[not(@type='button') and not(@type='submit')]][1]"
            )

            # DOB has a visible, distinctive placeholder in the portal.
            dob_field = credit_panel.locator(
                'input[placeholder="MM/DD/YYYY"]'
            )

            # The SSN field is the other editable input in this panel.
            ssn_field = credit_panel.locator(
                'input:not([type="button"]):not([type="submit"]):not([type="hidden"]):not([placeholder="MM/DD/YYYY"])'
            )

            if (
                dob_field.count() != 1
                or ssn_field.count() != 1
                or not dob_field.is_visible()
                or not ssn_field.is_visible()
                or not dob_field.is_enabled()
                or not ssn_field.is_enabled()
            ):
                raise RuntimeError(
                    'Credit Check SSN/DOB fields could not be identified '
                    'inside the Credit Check panel.'
                )

            self._step('Credit-check identity fields identified')


            # Enter identity directly into the provider portal.
            # Values are not printed, saved, or included in screenshots.
            self._sensitive_data_active = True
            self._update_live_preview()
            self._human_type(ssn_field, ssn_value)
            self._human_type(dob_field, dob_value)

            self._step('Credit-check identity fields populated')

            # Locate the Run Credit Check control.
            run_credit_check = frame.get_by_role(
                'button',
                name=re.compile(r'Run Credit Check', re.I)
            )

            if run_credit_check.count() == 0:
                run_credit_check = frame.locator(
                    'input[type="button"][value*="Run Credit Check"], '
                    'input[type="submit"][value*="Run Credit Check"]'
                )

            if (
                run_credit_check.count() != 1
                or not run_credit_check.is_visible()
                or not run_credit_check.is_enabled()
            ):
                raise RuntimeError(
                    'Run Credit Check button was not found uniquely '
                    'or is disabled. Stopped for manual review.'
                )

            self._human_click(run_credit_check)
            self._step('Run Credit Check submitted')

            # Wait for an explicit approved or unsuccessful result.
            try:
                frame.wait_for_function(
                    """() => {
                        const text = document.body.innerText;

                        const approved =
                            /Credit Check Status:\\s*APPROVED/i.test(text) &&
                            /Processing Status:\\s*SUCCESS/i.test(text) &&
                            /LineItem Status:\\s*SUCCESS/i.test(text);

                        const unsuccessful =
                            /Credit Check Status:\\s*(DECLINED|REJECTED|FAILED|ERROR)/i.test(text) ||
                            /Processing Status:\\s*(FAILURE|FAILED|ERROR)/i.test(text) ||
                            /LineItem Status:\\s*(FAILURE|FAILED|ERROR)/i.test(text);

                        return approved || unsuccessful;
                    }""",
                    timeout=120000
                )

            except PlaywrightTimeoutError:
                raise RuntimeError(
                    'Credit-check result was not confirmed within '
                    '120 seconds. Stopped for manual review.'
                )

            # Read only status indicators. Do not log the page contents.
            credit_result = frame.evaluate(
                """() => {
                    const text = document.body.innerText;

                    return {
                        approved:
                            /Credit Check Status:\\s*APPROVED/i.test(text) &&
                            /Processing Status:\\s*SUCCESS/i.test(text) &&
                            /LineItem Status:\\s*SUCCESS/i.test(text),

                        unsuccessful:
                            /Credit Check Status:\\s*(DECLINED|REJECTED|FAILED|ERROR)/i.test(text) ||
                            /Processing Status:\\s*(FAILURE|FAILED|ERROR)/i.test(text) ||
                            /LineItem Status:\\s*(FAILURE|FAILED|ERROR)/i.test(text)
                    };
                }"""
            )

            if not credit_result.get('approved'):
                credit_condition = self._condition_from_text(
                    frame.locator('body').inner_text(),
                    stage='CREDIT_CHECK',
                    root=frame,
                )
                if credit_condition:
                    raise credit_condition
                raise RuntimeError(
                    'Credit check was not approved. '
                    'Stopped for manual review; installation and '
                    'payment workflow will not continue.'
                )

            self._step(
                'Credit Check APPROVED - Processing SUCCESS - LineItem SUCCESS'
            )
            self._restore_preview_after_safe_document()


        # 2. Select installation.
        #installation = data['installation']
        #installation_type = installation['installation_type']


        installation = data['installation']
        installation_type = installation['installation_type']

        # Detect the installation options actually available in the portal.
        installation_box = frame.locator('div.box.itype').first
        installation_box.wait_for(state='visible', timeout=15000)

        option_labels = installation_box.locator('label.g-opt')
        available_installation_options = set()

        for index in range(option_labels.count()):
            label_text = option_labels.nth(index).inner_text().strip().upper()
            normalized_text = re.sub(r'[^A-Z0-9]', '', label_text)

            if 'STANDARD' in normalized_text and 'SHIPPING' in normalized_text:
                available_installation_options.add('STANDARD_SHIPPING')

            if 'PRO' in normalized_text and 'INSTALL' in normalized_text:
                available_installation_options.add('PRO_INSTALL')

        installation_text = installation_box.inner_text()
        delay_match = re.search(r'(\d+)\s+days?', installation_text, re.I)
        if delay_match and int(delay_match.group(1)) > 14:
            if decision_callback is None:
                raise self._portal_condition(
                    status='DECISION_REQUIRED',
                    scenario='INSTALLATION_DATE_DELAY',
                    stage='INSTALLATION_SELECTION',
                    message='The portal returned a delayed installation date.',
                    root=installation_box,
                    options=[
                        {'option_id': 'CONTINUE_DELAYED_DATE', 'label': 'Continue with the available date'},
                        {'option_id': 'REJECT_DELAYED_DATE', 'label': 'Do not continue'},
                    ],
                )
            delayed_option = decision_callback({
                'scenario': 'INSTALLATION_DATE_DELAY',
                'stage': 'INSTALLATION_SELECTION',
                'decision_type': 'INSTALLATION_DATE_CONFIRMATION',
                'message': 'The portal returned a delayed installation date.',
                'portal_message': self._read_portal_message(root=installation_box),
                'available_options': [
                    {'option_id': 'CONTINUE_DELAYED_DATE', 'label': 'Continue with the available date'},
                    {'option_id': 'REJECT_DELAYED_DATE', 'label': 'Do not continue'},
                ],
            })
            if delayed_option == 'REJECT_DELAYED_DATE':
                raise CallerRejectedOrder('Caller rejected the delayed installation date.')
            if delayed_option != 'CONTINUE_DELAYED_DATE':
                raise RuntimeError('Invalid delayed installation decision received.')

        self._step(
            'Installation options detected: '
            + ', '.join(sorted(available_installation_options))
        )

        if not available_installation_options and re.search(
            r'self[- ]?install', installation_text, re.I
        ):
            raise self._portal_condition(
                status='MANUAL_REVIEW_REQUIRED',
                scenario='SELF_INSTALL_ONLY',
                stage='INSTALLATION_SELECTION',
                message='The portal offers self-install only; the supported workflow requires review.',
                root=installation_box,
                options=[{'option_id': 'MANUAL_REVIEW', 'label': 'Review self-install option'}],
            )

        # Requested Standard Shipping is unavailable.
        # If Professional Installation is the available alternative,
        # ask the caller before changing the installation type.
        if (
            installation_type == 'STANDARD_SHIPPING'
            and 'STANDARD_SHIPPING' not in available_installation_options
            and 'PRO_INSTALL' in available_installation_options
        ):
            if decision_callback is None:
                raise RuntimeError(
                    'Standard Shipping is unavailable and caller approval '
                    'is required for Professional Installation.'
                )

            self._step(
                'Standard Shipping unavailable; requesting caller decision'
            )

            selected_option = decision_callback({
                'scenario': 'INSTALLATION_ALTERNATIVE',
                'stage': 'INSTALLATION_SELECTION',
                'decision_type': 'INSTALLATION_CONFIRMATION',
                'message': (
                    'Standard Shipping is unavailable. '
                    'Professional Installation is available. '
                    'Would the caller like to continue?'
                ),
                'portal_message': self._read_portal_message(root=installation_box),
                'available_options': [
                    {
                        'option_id': 'CONTINUE_PRO_INSTALL',
                        'label': 'Continue with Professional Installation',
                        'input_fields': [
                            {
                            'field_id': 'preferred_date',
                            'label': 'Preferred installation date',
                            'input_type': 'date',
                            'required': True
                            },
                            {
                                'field_id': 'preferred_time',
                                'label': 'Preferred installation time',
                                'input_type': 'select',
                                'required': True,
                                'options': [
                                    'Morning',
                                    'Afternoon',
                                    'Evening'
                                ]
                            }
                        ]
                    },
                    {
                        'option_id': 'REJECT_PRO_INSTALL',
                        'label': 'Do not continue'
                    }
                ]
            })

            if selected_option == 'REJECT_PRO_INSTALL':
                raise CallerRejectedOrder(
                'Caller rejected Professional Installation.'
            )

            if selected_option != 'CONTINUE_PRO_INSTALL':
                raise RuntimeError(
                'Unexpected installation decision returned.'
            )

            # Retrieve additional caller answers collected by the API.
            input_values = getattr(
                decision_callback,
                'last_input_values',
                {}
            ) or {}

            preferred_date = input_values.get('preferred_date')
            preferred_time = input_values.get('preferred_time')

            if not preferred_date or not re.fullmatch(
                r'\d{4}-\d{2}-\d{2}',
                preferred_date
            ):
                raise RuntimeError(
                    'A valid preferred installation date is required.'
                )

            if preferred_time not in ('Morning', 'Afternoon', 'Evening'):
                raise RuntimeError(
                    'A valid preferred installation time is required.'
                )

            # Update the existing order data so the existing
            # Professional Installation branch can continue unchanged.
            installation['installation_type'] = 'PRO_INSTALL'
            installation['preferred_date'] = preferred_date
            installation['preferred_time'] = preferred_time

            installation_type = 'PRO_INSTALL'

            self._step(
                'Caller approved Professional Installation; '
                'installation details received'
            )

        elif (
            installation_type == 'STANDARD_SHIPPING'
            and 'STANDARD_SHIPPING' not in available_installation_options
        ):
            raise RuntimeError(
                'Standard Shipping is unavailable and no supported '
                'alternative installation option was detected.'
            )

        elif (
            installation_type == 'PRO_INSTALL'
            and 'PRO_INSTALL' not in available_installation_options
        ):
            raise RuntimeError(
                'Professional Installation is unavailable in the portal.'
            )



        if installation_type == 'PRO_INSTALL':
            self._step('Select Professional Installation')
            self._select_installation_radio(
                frame,
                'PRO_INSTALL',
                'PRO INSTALL'
            )

            if not installation.get(
                'installation_disclosure_acknowledged', False
            ):
                raise RuntimeError(
                    'Professional installation disclosures have not '
                    'both been acknowledged by the customer. '
                    'Stopped before checking either Read box.'
                )

            read_boxes = frame.locator(
                'input[type="checkbox"]:visible'
            )
            if read_boxes.count() != 2:
                raise RuntimeError(
                    'Expected two visible installation disclosure '
                    f'checkboxes, found {read_boxes.count()}.'
                )

            # First installation disclosure.
            first_install_read = read_boxes.nth(0)

            if not first_install_read.is_checked():
                self._human_check(first_install_read)

            if not first_install_read.is_checked():
                raise RuntimeError(
                    'First installation disclosure was not checked.'
                )

            self._step('First installation disclosure acknowledged')

            preferred_date = installation.get('preferred_date')
            if not preferred_date:
                raise RuntimeError(
                    'Professional installation date is missing.'
                )

            date_field = frame.locator(
                'input[type="date"]:visible'
            ).first
            date_field.wait_for(state='visible', timeout=15000)
            self._human_click(date_field)
            date_field.fill(preferred_date)
            self.page.wait_for_timeout(random.randint(500, 900))

            # Verify the date actually selected in the portal.
            actual_date = date_field.input_value()
            if actual_date != preferred_date:
                raise RuntimeError(
                    f'Installation date verification failed. '
                    f'Expected: {preferred_date}, '
                    f'Actual: {actual_date}'
                )

            self._step(
                f'Installation date verified: {actual_date}'
            )

            preferred_time = installation.get('preferred_time')
            if preferred_time not in ('Morning', 'Afternoon', 'Evening'):
                raise RuntimeError(
                    'Invalid installation time. '
                    'Choose Morning, Afternoon or Evening.'
                )

            time_selected = False
            selects = frame.locator('select:visible')
            for i in range(selects.count()):
                select = selects.nth(i)
                option_labels = select.locator('option').all_text_contents()
                if any(
                    preferred_time.lower() in option.lower()
                    for option in option_labels
                ):
                    self._human_select(select, label=preferred_time)

                    # Read back the selected option from the portal.
                    selected_time_label = select.locator(
                        'option:checked'
                    ).inner_text().strip()

                    if preferred_time.casefold() not in selected_time_label.casefold():
                        raise RuntimeError(
                            f'Installation time verification failed. '
                            f'Expected: {preferred_time}, '
                            f'Actual: {selected_time_label}'
                        )

                    self._step(
                        f'Installation time verified: {selected_time_label}'
                    )

                    time_selected = True
                    break


            if not time_selected:
                raise RuntimeError(
                    f'Could not find installation time option: '
                    f'{preferred_time}'
                )
            self._step(
                f'Professional installation configured: '
                f'{preferred_date}, {preferred_time}'
            )

            # Second installation disclosure, after date and time selection.
            second_install_read = read_boxes.nth(1)

            if not second_install_read.is_checked():
                self._human_check(second_install_read)

            if not second_install_read.is_checked():
                raise RuntimeError(
                    'Second installation disclosure was not checked.'
                )

            self._step('Second installation disclosure acknowledged')
        
        elif installation_type == 'STANDARD_SHIPPING':
            self._step('Select Standard Shipping')

            self._select_installation_radio(
                frame,
                'STANDARD_SHIPPING',
                'STANDARD SHIPPING'
            )

            self._step('Standard Shipping selected and verified')

            if not installation.get(
                'installation_disclosure_acknowledged', False
            ):
                raise RuntimeError(
                    'Standard Shipping installation disclosure '
                    'has not been acknowledged.'
                )

            self._step(
                'Standard Shipping installation acknowledgement verified'
            )


        
        
        # Confirm the selected installation type.
        
        # -------------------------------------------------
        # INSTALLATION NAVIGATION - CASE 1 / CASE 2
        # -------------------------------------------------

        self._screenshot('full_flow_03_installation_configured')

        ez_enroll = bool(q.get('ez_enroll', False))

        self._step(
            f'Installation navigation decision: EZ-Enroll={q.get("ez_enroll")}'
        )

        
        if not ez_enroll:
            # Step 3: Confirm Installation
            self._step("Case 1: Confirm Standard Shipping installation")

            confirm = frame.locator(
                'input.cbtn[value="Confirm Installation >"]'
            )

            confirm.wait_for(state="visible", timeout=20000)

            if not confirm.is_enabled():
                raise RuntimeError("Confirm Installation button is disabled.")

            self._human_click(confirm)

            self._step("Case 1: Confirm Installation clicked")

            # Forward appears after Confirm Installation
            forward = frame.locator(
                'input[type="button"][value*="Forward"]:visible'
            ).last

            forward.wait_for(state="visible", timeout=20000)

            if not forward.is_enabled():
                raise RuntimeError("Step 3 Forward button is disabled.")

            self._human_click(forward)

            self._step("Case 1: Forward clicked; waiting for Step 4")

            # Step 4: Authorization
            frame.get_by_text(
                "ORDER REVIEW",
                exact=True
            ).wait_for(state="visible", timeout=30000)

            self._step("Case 1: Step 4 Authorization page loaded")

            # Acknowledge the single visible Read checkbox
            read_checkbox = frame.locator(
                'input[type="checkbox"]:visible'
            )

            if read_checkbox.count() != 1:
                raise RuntimeError(
                    f"Expected one visible Step 4 Read checkbox, "
                    f"found {read_checkbox.count()}."
                )

            if not read_checkbox.is_checked():
                self._human_check(read_checkbox)

            self._step("Case 1: Read checkbox acknowledged")

            # Credit-check identity fields are no longer exposed after the
            # verified authorization destination is reached.
            self._restore_preview_after_safe_document()

            # below three lines are for debugging purposes only, to capture the pricing snapshot at checkout. Uncomment if needed.
            # pricing_snapshot = self._capture_checkout_pricing(frame)
            # print('\n[CHECKOUT PRICING SNAPSHOT]')
            # print(json.dumps(pricing_snapshot, indent=2))
            self._review_final_order_price(
                frame,
                decision_callback
            )
            
            # Submit the order
            submit_order = frame.get_by_role(
                "button",
                name="Submit Order",
                exact=True
            )

            if submit_order.count() == 0:
                submit_order = frame.locator(
                    'input[type="button"][value="Submit Order"]:visible'
                )

            submit_order.wait_for(state="visible", timeout=20000)
            self._human_click(submit_order)

            # Complete final submission and extract portal Order ID.
            self._step("Case 1: Order Summary reached")

            result = self._place_order_and_get_portal_id(frame)

            result["message"] = (
                "Case 1 order successfully placed. "
                "Portal confirmation and Order ID received."
            )

            return result

        else:

            # CASE 2: EZ-Enroll YES
            # Confirm Installation opens the payment workflow.

            self._step(
                'Case 2: Confirm selected installation type'
            )

            confirm = frame.locator(
                'input.cbtn[value="Confirm Installation >"]'
            )

            confirm.wait_for(
                state='visible',
                timeout=15000
            )

            if not confirm.is_enabled():
                raise RuntimeError(
                    'Case 2 Confirm Installation button is disabled.'
                )

            self._step('Clicking Confirm Installation')
            self._human_click(confirm)

            # Confirm Installation replaces the checkout document in the
            # live EZ flow.  Reacquire the active same-origin frame before
            # inspecting payment or review controls; the old frame can be
            # detached even though the top-level page is unchanged.
            frame = self._checkout_frame()

            self._step('Case 2 installation confirmed')


        # Wait for the payment-hold disclosure.
        payment_hold_box = frame.locator(
            '.box.tinted'
        ).filter(
            has_text='To confirm the card has sufficient funds'
        ).first

        payment_hold_box.wait_for(
            state='visible',
            timeout=20000
        )

        self._step('Payment hold disclosure displayed')

        payment_read = payment_hold_box.locator(
            'label.m-read input[type="checkbox"]'
        )

        if payment_read.count() != 1:
            raise RuntimeError(
                'Expected exactly one payment-hold Read checkbox.'
            )

        if not payment_read.is_checked():
            self._human_check(payment_read)

        if not payment_read.is_checked():
            raise RuntimeError(
                'Payment-hold Read checkbox was not checked.'
            )

        self._step('Payment-hold Read checkbox acknowledged')

        # Wait for Payment Information.
        payment_section = frame.locator('.box.payinfo')

        payment_section.wait_for(
            state='visible',
            timeout=20000
        )

        self._step('Payment Information section displayed')


        
        # Select Add a new credit card.
        add_card_label = payment_section.locator(
            'label.g-opt'
        ).filter(
            has_text='Add a new credit card'
        ).first

        add_card_radio = add_card_label.locator(
            'input[type="radio"]'
        )

        if not add_card_radio.is_checked():
            add_card_label.click()

        if not add_card_radio.is_checked():
            raise RuntimeError(
                'Could not select Add a new credit card.'
            )

        self._step('Add a new credit card selected')

        # Select the credit-card billing address option.
        billing_same = disclosures.get(
            'credit_card_billing_same_as_service',
            True
        )

        billing_option = (
            'Yes' if billing_same else 'No'
        )

        billing_label = payment_section.locator(
            '.billing label'
        ).filter(
            has_text=billing_option
        ).first

        billing_radio = billing_label.locator(
            'input[type="radio"]'
        )

        if not billing_radio.is_checked():
            billing_label.click()

        if not billing_radio.is_checked():
            raise RuntimeError(
                f'Could not select billing address: {billing_option}'
            )

        self._step(
            f'Credit-card billing address selected: {billing_option}'
        )


        # Confirm Installation reveals the payment section.
        
        
        # -------------------------------------------------
        # CHECK WHETHER PRE-PAYMENT IS REQUIRED
        # -------------------------------------------------

        self._step('Inspect payment requirement after installation')

        frame.wait_for_timeout(3000)

        payment_page_text = frame.locator('body').inner_text()

        no_prepayment_required = (
            re.search(
                r'Credit Check Status:\s*APPROVED.*?'
                r'no pre-payment required',
                payment_page_text,
                re.I | re.S
            ) is not None
            and re.search(
                r'Pre-Payment:\s*\$0\.00',
                payment_page_text,
                re.I
            ) is not None
        )

        if no_prepayment_required:
            self._step(
                'Portal confirmed APPROVED - no pre-payment required'
            )

            # Credit approved with no pre-payment.
            # The portal proceeds to Step 4 Authorization.
            self._step('Open Step 4 Authorization')

            forward = frame.locator(
                'input[type="button"][value*="Forward"]:visible'
            ).last

            if not forward.count():
                forward = frame.get_by_role(
                    'button',
                    name=re.compile(r'Forward', re.I)
                ).last

            forward.wait_for(state='visible', timeout=20000)

            if not forward.is_enabled():
                raise RuntimeError(
                    'Forward button is disabled after credit approval.'
                )

            self._human_click(forward)

            # Wait for the actual Authorization page.
            
            # Wait for Step 4 Authorization / Order Review.
            frame.get_by_text(
                'ORDER REVIEW',
                exact=True
            ).wait_for(
                state='visible',
                timeout=30000
            )

            self._step('Step 4 Authorization page loaded')

            # Locate the Step 4 Read checkbox.
            authorization_read = frame.locator(
                'input[type="checkbox"]:visible'
            )

            if authorization_read.count() != 1:
                raise RuntimeError(
                    'Expected exactly one visible Step 4 Read checkbox, '
                    f'but found {authorization_read.count()}.'
                )

            authorization_read = authorization_read.first

            if not authorization_read.is_checked():
                self._human_check(authorization_read)

            if not authorization_read.is_checked():
                raise RuntimeError(
                    'Step 4 authorization Read checkbox was not selected.'
                )

            self._step('Step 4 authorization Read checkbox verified')

            # below three lines are for debugging purposes only, to capture the pricing snapshot at checkout. Uncomment if needed.
            # pricing_snapshot = self._capture_checkout_pricing(frame)
            # print('\n[CHECKOUT PRICING SNAPSHOT]')
            # print(json.dumps(pricing_snapshot, indent=2))
            self._review_final_order_price(
                frame,
                decision_callback
            )
            
            # Find and submit the order.
            submit_order = frame.get_by_role(
                'button',
                name=re.compile(r'^Submit Order$', re.I)
            )

            if submit_order.count() == 0:
                submit_order = frame.locator(
                    'input[type="button"][value="Submit Order"], '
                    'input[type="submit"][value="Submit Order"]'
                )

            if (
                submit_order.count() != 1
                or not submit_order.is_visible()
                or not submit_order.is_enabled()
            ):
                raise RuntimeError(
                    'Submit Order button was not found uniquely or is disabled.'
                )

            self._step('Submitting authorized order')
            self._human_click(submit_order)

            # Wait for the main page to navigate to Order Summary.
            # The checkout iframe is replaced during this navigation.
            self._step("Waiting for Case 2 Order Summary navigation")

            self.page.wait_for_url(
                re.compile(r".*/order-summary(?:/|\?).*"),
                timeout=60000
            )

            self._step(
                f"Case 2 Order Summary page loaded: {self.page.url}"
            )

            result = self._place_order_and_get_portal_id(frame)

            result["message"] = (
                "Case 2 order successfully placed. "
                "Portal confirmation and Order ID received."
            )

            return result


        self._step(
            'Pre-payment required or approval state not confirmed; '
            'continue to secure payment workflow'
        )


        
        # -------------------------------------------------
        # 7. PAYMENT PAGE - EZ-ENROLL
        # -------------------------------------------------

        self._step('Wait for Payment Information section')

        frame.get_by_text(
            'PAYMENT INFORMATION',
            exact=True
        ).wait_for(state='visible', timeout=30000)

        self._screenshot('full_flow_04_payment_page')

        # Payment disclosure appears after Confirm Installation.
        if not disclosures.get('payment_disclosure_acknowledged', False):
            raise RuntimeError(
                'Payment disclosure acknowledgement is not confirmed.'
            )

        payment_heading = frame.get_by_text(
            'PAYMENT INFORMATION', exact=True
        ).first
        payment_heading.wait_for(state='visible', timeout=30000)

        # Scope the checkbox lookup to the Payment Information panel.
        # Step 2's three checkboxes must never be counted or reused here.
        payment_section = payment_heading.locator(
            'xpath=ancestor::*[.//input[@type="checkbox"]][1]'
        )
        payment_checkboxes = payment_section.locator(
            'input[type="checkbox"]:visible'
        )
        count = payment_checkboxes.count()

        if count != 1:
            raise RuntimeError(
                'Expected exactly one Step 3 Payment Information Read checkbox, '
                f'but found {count} inside the Payment Information section.'
            )

        payment_read = payment_checkboxes.first

        if not payment_read.is_checked():
            self._human_check(payment_read)

        if not payment_read.is_checked():
            raise RuntimeError(
                'Card-payment disclosure Read checkbox was not checked.'
            )

        self._step('Card-payment disclosure acknowledged')

        # 2. Click Add a New Credit Card. Some portal builds render this
        # as a button; others render it as a radio option with that label.
        add_card_button = frame.get_by_role(
            'button', name=re.compile(r'Add a New Credit Card', re.I)
        )
        if add_card_button.count() == 0:
            add_card_button = frame.locator(
                'input[type="button"][value*="Add a New Credit Card"], '
                'input[type="submit"][value*="Add a New Credit Card"]'
            )

        if add_card_button.count() == 1 and add_card_button.is_visible():
            self._human_click(add_card_button)
        else:
            add_card_radios = frame.locator(
                'input[type="radio"][name="addcard"]'
            )
            add_card_selected = False
            for index in range(add_card_radios.count()):
                radio = add_card_radios.nth(index)
                label_text = radio.evaluate("""
                    el => Array.from(el.labels || [])
                        .map(label => label.innerText.trim()).join(' ')
                """)
                if re.search(r'Add a New Credit Card', label_text, re.I):
                    self._human_check(radio)
                    add_card_selected = radio.is_checked()
                    break
            if not add_card_selected:
                raise RuntimeError(
                    'Add a New Credit Card button/option was not found or selected.'
                )

        self._step('Add a new credit card selected')

        # 3. Select billing address only when customer confirms.
        billing_choice = disclosures.get(
            'credit_card_billing_same_as_service'
        )

        if billing_choice is not True:
            raise RuntimeError(
                'Customer has not confirmed that card billing address '
                'matches service address. Stopped for manual review.'
            )

        billing_radios = frame.locator(
            'input[type="radio"][name="billing"]'
        )

        billing_yes = None

        for i in range(billing_radios.count()):
            radio = billing_radios.nth(i)

            label = radio.evaluate("""
                el => {
                    const labels = Array.from(el.labels || []);
                    return labels.map(x => x.innerText).join(' ').trim();
                }
            """)

            if label.casefold() == 'yes':
                billing_yes = radio
                break

        if billing_yes is None:
            raise RuntimeError(
                'Billing address Yes option was not found.'
            )

        self._human_check(billing_yes)

        if not billing_yes.is_checked():
            raise RuntimeError(
                'Billing address Yes selection failed.'
            )

        self._step('Card billing address confirmed as service address')

        # 4. Activate secure card fields.
        edit_secure = frame.locator(
            'input[type="button"][value*="Edit Secure Fields"], '
            'button:has-text("Edit Secure Fields")'
        )

        edit_secure.wait_for(
            state='visible',
            timeout=20000
        )

        self._human_click(edit_secure)


        # Diagnose secure card fields without reading or printing
        # any card number, CVV, or entered field values.
        self._step('Inspect secure card field selectors')

        self.page.wait_for_timeout(1500)

        secure_field_details = frame.locator(
            'input:visible, select:visible'
        ).evaluate_all("""
            elements => elements.map((el, index) => ({
                index: index,
                tag: el.tagName,
                type: el.getAttribute('type') || '',
                id: el.id || '',
                name: el.getAttribute('name') || '',
                placeholder: el.getAttribute('placeholder') || '',
                aria_label: el.getAttribute('aria-label') || '',
                autocomplete: el.getAttribute('autocomplete') || '',
                labels: Array.from(el.labels || [])
                    .map(label => label.innerText.trim()),
                class_name: String(el.className || '')
            }))
        """)

        print('\\n[SECURE CARD FIELD SELECTORS]')
        print(json.dumps(secure_field_details, indent=2))


        card_type_dropdown = frame.locator('select:visible').last

        card_type_dropdown.wait_for(
            state='visible',
            timeout=15000
        )

        card_options = card_type_dropdown.locator('option').evaluate_all("""
            options => options.map(option => ({
                label: option.textContent.trim(),
                value: option.value,
                disabled: option.disabled
            }))
        """)

        print('[CARD TYPE OPTIONS]')
        print(json.dumps(card_options, indent=2))
        self._step('Secure card fields activated')

        # 5. Manual secure card entry.
        
        # 5. Populate simulator card details.
        # Credentials are supplied at runtime and are never logged.
        self._step('Populate secure simulator card fields')

        # Disable screenshots once sensitive card information is used.
        self._sensitive_data_active = True
        self._update_live_preview()

        if not isinstance(payment_data, dict) or not cvv:
            raise RuntimeError(
                'Decrypted payment details and transient CVV were not supplied '
                'to the browser automation.'
            )

        # These values are decrypted upstream and passed only in memory.
        card_type = str(payment_data.get('card_type', '')).strip()
        card_number = str(payment_data.get('card_number', '')).strip()
        cardholder_name = str(payment_data.get('cardholder_name', '')).strip()
        exp_month = str(payment_data.get('expiry_month', '')).strip()
        exp_year = str(payment_data.get('expiry_year', '')).strip()
        cvv = str(cvv).strip()

        allowed_card_types = {
            'Visa',
            'MasterCard',
            'American Express',
            'Discover'
        }

        if card_type not in allowed_card_types:
            raise RuntimeError('Invalid or missing simulator card type.')

        card_number = re.sub(r'[\s-]', '', card_number)

        if not card_number.isdigit() or not 12 <= len(card_number) <= 19:
            raise RuntimeError('Simulator card number is missing or invalid.')

        if not cardholder_name:
            raise RuntimeError('Simulator cardholder name is missing.')

        if not cvv.isdigit() or len(cvv) not in (3, 4):
            raise RuntimeError('Simulator CVV is missing or invalid.')

        if not exp_month.isdigit() or not 1 <= int(exp_month) <= 12:
            raise RuntimeError('Simulator expiration month is invalid.')

        if not re.fullmatch(r'\d{4}', exp_year):
            raise RuntimeError('Simulator expiration year must have four digits.')

        # Locate the exact fields identified by the DOM diagnostic.
        card_type_field = frame.get_by_label('Card Type')
        card_number_field = frame.get_by_label('Card Number')
        cardholder_field = frame.get_by_label('Card Holder Name')
        cvv_field = frame.get_by_label('CVV Code')
        month_field = frame.get_by_label('Expiration month')
        year_field = frame.get_by_label('Expiration year')

        fields = [
            card_type_field,
            card_number_field,
            cardholder_field,
            cvv_field,
            month_field,
            year_field
        ]

        if any(field.count() != 1 or not field.is_visible()
               for field in fields):
            raise RuntimeError(
                'One or more secure card fields were not found uniquely.'
            )

        # Select card type.
        card_type_field.select_option(label=card_type)

        # Fill each secure field and move focus away to trigger portal validation.
        card_number_field.fill(card_number)
        card_number_field.press('Tab')
        cardholder_field.fill(cardholder_name)
        cardholder_field.press('Tab')
        cvv_field.fill(cvv)
        cvv_field.press('Tab')
        month_field.fill(exp_month.zfill(2))
        month_field.press('Tab')
        year_field.fill(exp_year)
        year_field.press('Tab')

        # Verify presence without reading or printing sensitive values.
        if not all([
            bool(card_type_field.input_value()),
            bool(card_number_field.input_value()),
            bool(cardholder_field.input_value()),
            bool(cvv_field.input_value()),
            bool(month_field.input_value()),
            bool(year_field.input_value())
        ]):
            raise RuntimeError(
                'Secure card field population could not be verified.'
            )

        self._step('Simulator card fields populated and verified')

        # Clear local references as soon as field population is complete.
        card_number = None
        cvv = None
        cardholder_name = None
        exp_month = None
        exp_year = None


       
        # -------------------------------------------------
        # 8. CONTINUE TO STEP 4 AUTHORIZATION
        # -------------------------------------------------

        frame = self._continue_payment_to_authorization()

        self._step('Step 4 Authorization page loaded')

        # -------------------------------------------------
        # 9. STEP 4 AUTHORIZATION READ CHECKBOX
        # -------------------------------------------------

        authorization_checkboxes = frame.locator(
            'input[type="checkbox"]:visible'
        )

        authorization_count = authorization_checkboxes.count()

        if authorization_count != 1:
            raise RuntimeError(
                'Expected exactly one visible Step 4 Read checkbox, '
                f'but found {authorization_count}.'
            )

        authorization_read = authorization_checkboxes.first

        if not authorization_read.is_checked():
            self._human_check(authorization_read)

        if not authorization_read.is_checked():
            raise RuntimeError(
                'Step 4 authorization Read checkbox was not selected.'
            )

        self._step('Step 4 authorization Read checkbox verified')

        # EZ orders require the same explicit final-price approval as
        # Non-EZ orders before the first Submit Order click.
        if decision_callback is None:
            raise RuntimeError(
                'Final order price approval is required before submission.'
            )
        self._review_final_order_price(
            frame,
            decision_callback
        )

        # -------------------------------------------------
        # 10. SUBMIT ORDER
        # -------------------------------------------------

        submit_order = frame.get_by_role(
            'button',
            name=re.compile(r'^Submit Order$', re.I)
        )

        if submit_order.count() == 0:
            submit_order = frame.locator(
                'input[type="button"][value="Submit Order"], '
                'input[type="submit"][value="Submit Order"]'
            )

        if (
            submit_order.count() != 1
            or not submit_order.is_visible()
            or not submit_order.is_enabled()
        ):
            raise RuntimeError(
                'Submit Order button was not found uniquely or is disabled.'
            )

        self._step('Submitting Case 2 simulator order')
        self._human_click(submit_order)

        # -------------------------------------------------
        # 11. WAIT FOR FINAL ORDER SUMMARY
        # -------------------------------------------------

        # -------------------------------------------------
        # 11. WAIT FOR FINAL ORDER SUMMARY
        # -------------------------------------------------

        self._step(
            "Waiting for Case 2 Order Summary navigation"
        )

        # The checkout iframe is detached when the portal
        # navigates to the parent-page Order Summary.
        # Always wait using self.page, never the old frame.

        self.page.wait_for_url(
            re.compile(r".*/order-summary(?:/|\?).*"),
            timeout=60000
        )

        # Payment fields are no longer present after the verified summary
        # navigation, so safe previews may resume for the final stages.
        self._restore_preview_after_safe_document()

        self._step(
            f"Case 2 Order Summary page loaded: {self.page.url}"
        )

        # Continue to the final Place Order page action.
        result = self._place_order_and_get_portal_id(frame)

        result["message"] = (
            "Case 2 order successfully placed. "
            "Payment and authorization completed; portal Order ID received."
        )

        return result



    
    def run_full_order(
        self,
        data: dict[str, Any],
        identity_data: dict[str, str] | None = None,
        payment_data: dict[str, str] | None = None,
        cvv: str | None = None,
        address_selection_callback=None,
        provider_selection_callback=None,
        provider_acknowledgement_callback=None,
        decision_callback=None,
        event_callback=None,
        pause_callback=None,
        order_id=None,
    ):
        with sync_playwright() as p:
            self.playwright = p

            viewport_width = int(os.getenv("AUTOMATION_VIEWPORT_WIDTH", "1920"))
            viewport_height = int(os.getenv("AUTOMATION_VIEWPORT_HEIGHT", "1080"))
            launch_options = {
                "headless": os.getenv("AUTOMATION_HEADLESS", "true").strip().lower() not in {"0", "false", "no"},
                "args": [f"--window-size={viewport_width},{viewport_height}", "--window-position=0,0"],
            }
            channel = os.getenv("AUTOMATION_BROWSER_CHANNEL", "").strip()
            if channel:
                launch_options["channel"] = channel
            self.browser = p.chromium.launch(**launch_options)

            self.context = self.browser.new_context(
                viewport={
                    "width": viewport_width,
                    "height": viewport_height
                }
            )

            self.page = self.context.new_page()
            self.order_id = order_id
            self.preview_path = (
                DATA_DIR / f"preview_{order_id}.png"
                if order_id else None
            )
            self._sensitive_data_active = False

            try:
                self._run_succeeded = False
                self.event_callback = event_callback
                self.pause_callback = pause_callback
                self._login_and_start()
                self._publish_automation_event(
                    event_callback,
                    "automation_progress",
                    stage="LOGIN",
                    message="Portal login and session initialization completed.",
                )

                self._fill_basic_information(
                    data,
                    address_selection_callback=address_selection_callback,
                    decision_callback=decision_callback,
                )
                self._publish_automation_event(
                    event_callback,
                    "automation_progress",
                    stage="BASIC_INFORMATION",
                    message="Basic information and address processing completed.",
                )

                self._select_customer_type(
                    data["order"],
                    decision_callback=decision_callback,
                )

                self._select_provider_and_plan(
                    data['order'],
                    provider_selection_callback=provider_selection_callback,
                    decision_callback=decision_callback,
                )
                self._publish_automation_event(
                    event_callback,
                    "automation_progress",
                    stage="PROVIDER_AND_PLAN",
                    message="Provider and internet plan processing completed.",
                )

                result = self._checkout_and_account(
                    data,
                    identity_data=identity_data,
                    payment_data=payment_data,
                    cvv=cvv,
                    decision_callback=decision_callback,
                )
                self._publish_automation_event(
                    event_callback,
                    "automation_progress",
                    stage="CHECKOUT",
                    message="Checkout and account processing completed.",
                )

                self._publish_portal_message_event(
                    event_callback,
                    stage="CHECKOUT",
                )

                self._run_succeeded = True
                return result

            except PortalCondition as exc:
                current_url = None
                try:
                    current_url = self.page.url if self.page else None
                except Exception:
                    pass
                return {
                    'status': exc.status,
                    'automation_status': exc.status,
                    'scenario': exc.scenario,
                    'stage': exc.stage,
                    'message': exc.message,
                    'error': None,
                    'error_type': 'PortalCondition',
                    'portal_message_detected': bool(exc.portal_message),
                    'portal_message': exc.portal_message,
                    'available_options': exc.options,
                    'decision_required': bool(exc.options),
                    'order_submitted': False,
                    'current_url': current_url,
                    'steps': self.steps,
                    'screenshot': None,
                }

            except CallerRejectedOrder as exc:
                print(f"\n[ORDER CANCELLED] {exc}")

                current_url = None

                try:
                    current_url = self.page.url if self.page else None
                except Exception:
                    pass

                # This was a caller decision, not an automation failure.
                # Close the browser because the caller explicitly rejected
                # the order and no further action should be taken.
                try:
                    if self.context:
                        self.context.close()
                except Exception:
                    pass

                try:
                    if self.browser:
                        self.browser.close()
                except Exception:
                    pass

                return {
                    "status": "CANCELLED",
                    "message": str(exc),
                    "error": None,
                    "error_type": "CallerRejectedOrder",
                    "stage": (
                        self.steps[-1]
                        if self.steps else "FINAL_PRICE_REVIEW"
                    ),
                    "portal_message_detected": False,
                    "portal_message": None,
                    "order_submitted": False,
                    "current_url": current_url,
                    "steps": self.steps,
                    "screenshot": None
                }

            except Exception as exc:
                import traceback
                import re

                print("\n[AUTOMATION ERROR]")
                traceback.print_exc()

                # 1. Try to capture the actual message displayed by the simulator.
                portal_message = self._last_portal_message

                if not portal_message:
                    try:
                        portal_message = self._read_portal_message()
                    except Exception as detection_error:
                        print(
                            f"[MESSAGE DETECTION ERROR] {detection_error}"
                        )

                if portal_message:
                    self._publish_automation_event(
                        event_callback,
                        "portal_message",
                        stage=(
                            self.steps[-1]
                            if self.steps else "AUTOMATION_START"
                        ),
                        portal_message=portal_message,
                    )

                # 2. Use the portal message first; otherwise use the Python exception.
                error_message = (
                    portal_message
                    or str(exc).strip()
                    or type(exc).__name__
                )

                # 3. Prevent sensitive information from appearing in API responses.
                error_message = re.sub(
                    r'\b\d{3}-\d{2}-\d{4}\b',
                    '[REDACTED SSN]',
                    error_message
                )

                error_message = re.sub(
                    r'\b(?:\d[ -]*?){13,19}\b',
                    '[REDACTED CARD NUMBER]',
                    error_message
                )

                print(f"[AUTOMATION MESSAGE] {error_message}")

                # 4. Capture the current browser URL safely.
                current_url = None

                try:
                    current_url = self.page.url if self.page else None
                except Exception:
                    pass

                return {
                    "status": "FAILED",
                    "message": error_message,
                    "error": str(exc).strip() or type(exc).__name__,
                    "error_type": type(exc).__name__,
                    "stage": (
                        self.steps[-1]
                        if self.steps else "AUTOMATION_START"
                    ),
                    "portal_message_detected": bool(portal_message),
                    "portal_message": portal_message,
                    "current_url": current_url,
                    "steps": self.steps,
                    "screenshot": (
                        None if self._sensitive_data_active
                        else str(DATA_DIR / "full_flow_error.png")
                    )
                }

            finally:
                if self.context:
                    self.context.close()
                    if self.browser:
                        self.browser.close()
                self.event_callback = None
