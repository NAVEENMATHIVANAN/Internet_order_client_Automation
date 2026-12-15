import os
import threading
import time
from pathlib import Path
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from playwright.sync_api import sync_playwright

from app.services.address_session_manager import AddressSelectionSession
from app.services.browser_service import BrowserService, PortalCondition
import app.services.browser_service as browser_module
from app.services.address_session_manager import address_session_manager
from app.routes.order_routes import get_safe_preview
import json
import logging
from app.logging_config import configure_logging


class AuthFixtureHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        page = """<!doctype html><input id='site-password' type='password'><button id='login'>Log in</button>
        <button id='startCall' hidden>Start</button><button id='forward' hidden>Forward</button><input id='firstName' hidden>
        <script>
        const password=document.getElementById('site-password'), login=document.getElementById('login'), start=document.getElementById('startCall'), forwardButton=document.getElementById('forward'), first=document.getElementById('firstName');
        login.onclick=()=>{if(password.value==='fixture-secret'){password.hidden=true;login.hidden=true;start.hidden=false}}
        start.onclick=()=>{start.hidden=true;forwardButton.hidden=false}
        forwardButton.onclick=()=>{forwardButton.hidden=true;first.hidden=false}
        </script>"""
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(page.encode())

    def log_message(self, *_args):
        return


class ManagedRuntimeTests(unittest.TestCase):
    def test_headless_automatic_authentication_fixture(self):
        server = HTTPServer(("127.0.0.1", 0), AuthFixtureHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        old = {
            "PORTAL_URL": browser_module.PORTAL_URL,
            "AUTHORIZED_SIMULATOR_ORIGIN": browser_module.AUTHORIZED_SIMULATOR_ORIGIN,
            "SIMULATOR_AUTO_LOGIN": os.environ.get("SIMULATOR_AUTO_LOGIN"),
            "SIMULATOR_PASSWORD": os.environ.get("SIMULATOR_PASSWORD"),
            "AUTOMATION_HEADLESS": os.environ.get("AUTOMATION_HEADLESS"),
        }
        try:
            browser_module.PORTAL_URL = f"http://127.0.0.1:{server.server_port}"
            browser_module.AUTHORIZED_SIMULATOR_ORIGIN = f"http://127.0.0.1:{server.server_port}"
            os.environ["SIMULATOR_AUTO_LOGIN"] = "true"
            os.environ["SIMULATOR_PASSWORD"] = "fixture-secret"
            os.environ["AUTOMATION_HEADLESS"] = "true"
            with sync_playwright() as playwright:
                service = BrowserService()
                service.browser = playwright.chromium.launch(headless=True)
                service.context = service.browser.new_context()
                service.page = service.context.new_page()
                service._login_and_start()
                self.assertTrue(service.page.locator("#firstName").is_visible())
                service.context.close()
                service.browser.close()
        finally:
            browser_module.PORTAL_URL = old["PORTAL_URL"]
            browser_module.AUTHORIZED_SIMULATOR_ORIGIN = old["AUTHORIZED_SIMULATOR_ORIGIN"]
            for key, value in old.items():
                if key == "PORTAL_URL":
                    continue
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
            server.shutdown()
            server.server_close()

    def test_headless_missing_password_is_authentication_required(self):
        service = BrowserService()
        service.page = type("Page", (), {
            "goto": lambda *_args, **_kwargs: None,
            "locator": lambda *_args, **_kwargs: type("Password", (), {
                "first": property(lambda self: self),
                "count": lambda self: 1,
                "is_visible": lambda self: True,
            })(),
        })()
        old_url = browser_module.PORTAL_URL
        old_auto = os.environ.get("SIMULATOR_AUTO_LOGIN")
        old_headless = os.environ.get("AUTOMATION_HEADLESS")
        try:
            browser_module.PORTAL_URL = "https://lemon-forest-0915c3c1e.6.azurestaticapps.net/allconnect"
            os.environ.pop("SIMULATOR_AUTO_LOGIN", None)
            os.environ["AUTOMATION_HEADLESS"] = "true"
            with self.assertRaises(PortalCondition) as raised:
                service._login_and_start()
            self.assertEqual(raised.exception.status, "AUTHENTICATION_REQUIRED")
        finally:
            browser_module.PORTAL_URL = old_url
            if old_auto is None:
                os.environ.pop("SIMULATOR_AUTO_LOGIN", None)
            else:
                os.environ["SIMULATOR_AUTO_LOGIN"] = old_auto
            if old_headless is None:
                os.environ.pop("AUTOMATION_HEADLESS", None)
            else:
                os.environ["AUTOMATION_HEADLESS"] = old_headless

    def test_pause_checkpoint_and_resume_are_ordered(self):
        session = AddressSelectionSession()
        states = []
        session.set_state_callback(states.append)
        session.pause()
        self.assertEqual(states, ["PAUSING"])
        resumed = threading.Event()

        def checkpoint():
            session.wait_if_paused()
            resumed.set()

        thread = threading.Thread(target=checkpoint)
        thread.start()
        time.sleep(0.05)
        self.assertEqual(states, ["PAUSING", "PAUSED"])
        session.resume()
        thread.join(1)
        self.assertTrue(resumed.is_set())
        self.assertEqual(states[-1], "RUNNING")

    def test_live_preview_updates_and_is_cleared_for_sensitive_stage(self):
        events = []
        preview = Path("portal_data/preview-FIXTURE.png")
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 320, "height": 200})
            page.set_content("<body><h1>Safe stage</h1></body>")
            service = BrowserService()
            service.page = page
            service.preview_path = preview
            service.event_callback = lambda event: events.append(event)
            service._update_live_preview()
            self.assertTrue(preview.is_file())
            self.assertTrue(events[-1]["available"])
            service._sensitive_data_active = True
            service._update_live_preview()
            self.assertFalse(preview.exists())
            self.assertTrue(events[-1]["protected"])
            browser.close()

    def test_production_preview_endpoint_is_order_scoped_and_non_erroring(self):
        order_id = "PREVIEW-FIXTURE-ONE"
        other_id = "PREVIEW-FIXTURE-TWO"
        session = address_session_manager.create(order_id)
        other = address_session_manager.create(other_id)
        preview = Path(f"portal_data/preview_{order_id}.png")
        try:
            def response_json(response):
                return json.loads(response.body.decode())

            before = get_safe_preview(order_id)
            self.assertEqual(before.status_code, 200)
            self.assertEqual(response_json(before)["available"], False)

            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(headless=True)
                page = browser.new_page(viewport={"width": 320, "height": 200})
                page.set_content("<body><h1>Frame one</h1></body>")
                service = BrowserService()
                service.page = page
                service.preview_path = preview
                service.event_callback = lambda event: None
                service._update_live_preview()
                session.preview_available = True
                response = get_safe_preview(order_id)
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response.media_type == "image/png")
                first = Path(response.path).read_bytes()
                self.assertEqual(first[:8], b"\x89PNG\r\n\x1a\n")

                page.set_content("<body><h1>Frame two changed</h1></body>")
                service._update_live_preview()
                second_response = get_safe_preview(order_id)
                second = Path(second_response.path).read_bytes()
                self.assertNotEqual(first, second)

                protected = get_safe_preview(other_id)
                self.assertEqual(protected.status_code, 200)
                self.assertFalse(response_json(protected)["available"])
                session.preview_protected = True
                suppressed = get_safe_preview(order_id)
                self.assertEqual(suppressed.status_code, 200)
                self.assertTrue(response_json(suppressed)["protected"])
                session.preview_protected = False
                preview.unlink()
                missing = get_safe_preview(order_id)
                self.assertEqual(missing.status_code, 200)
                self.assertFalse(response_json(missing)["available"])
                browser.close()
        finally:
            address_session_manager.remove(order_id)
            address_session_manager.remove(other_id)
            preview.unlink(missing_ok=True)

    def test_rotating_log_is_sanitized(self):
        configure_logging()
        logger = logging.getLogger("managed-runtime-test")
        logger.info("password=fixture-secret ssn=123-45-6789 card=4111111111111111")
        for handler in logging.getLogger().handlers:
            handler.flush()
        log_text = Path("backend/logs/automation.log").read_text(encoding="utf-8")
        self.assertNotIn("fixture-secret", log_text)
        self.assertNotIn("123-45-6789", log_text)
        self.assertNotIn("4111111111111111", log_text)


if __name__ == "__main__":
    unittest.main()
