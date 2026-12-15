"""Run with PYTHONPATH=backend and the project's Python environment."""
import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import FastAPI

from app.database import get_db
from app.routes.client_automation_routes import router
from app.services import rsa_encryption_service as rsa_service


class SecureInputRouteTest(unittest.TestCase):
    def test_authenticated_stage_redemption_uses_real_rsa_envelopes(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"SECURE_API_TOKEN": "fixture-token"}):
            key_dir = Path(directory)
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            (key_dir / "private_key.pem").write_bytes(key.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
            ))
            (key_dir / "public_key.pem").write_bytes(key.public_key().public_bytes(
                serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
            ))
            order = SimpleNamespace(automation_status="PENDING", qualification={"ez_enroll": False})
            query = SimpleNamespace(first=lambda: order)
            query.filter = lambda condition: query
            app = FastAPI()
            app.include_router(router)
            app.dependency_overrides[get_db] = lambda: SimpleNamespace(query=lambda model: query)

            async def post(purpose, body, authenticated=True):
                messages = []
                path = "/api/client-automation/orders/FIXTURE/simulator-input/" + purpose
                headers = [(b"content-type", b"application/json")]
                if authenticated:
                    headers.append((b"authorization", b"Bearer fixture-token"))

                async def receive():
                    return {"type": "http.request", "body": json.dumps(body).encode()}

                async def send(message):
                    messages.append(message)

                await app({
                    "type": "http", "method": "POST", "path": path, "root_path": "", "scheme": "http",
                    "headers": headers, "query_string": b"", "client": ("127.0.0.1", 1),
                    "server": ("127.0.0.1", 8000), "http_version": "1.1",
                }, receive, send)
                return messages[0], json.loads(messages[-1]["body"])

            def call(purpose, body, authenticated=True):
                return asyncio.run(post(purpose, body, authenticated))

            with patch.object(rsa_service, "KEY_DIR", key_dir):
                encrypt = rsa_service.encrypt_with_public_key
                identity = {
                    "synthetic_authorized": True,
                    "encrypted_identity": {"encrypted_ssn": encrypt("000-12-3456"), "encrypted_dob": encrypt("01/01/1980")},
                }
                self.assertEqual(call("credit", identity, False)[0]["status"], 401)
                self.assertEqual(call("credit", {**identity, "synthetic_authorized": False})[0]["status"], 400)
                headers, values = call("credit", identity)
                self.assertEqual(headers["status"], 200)
                self.assertIn((b"cache-control", b"no-store"), headers["headers"])
                self.assertEqual(values, {"ssn": "000-12-3456", "dob": "01/01/1980"})
                non_ascii = {
                    **identity,
                    "encrypted_identity": {**identity["encrypted_identity"], "encrypted_ssn": encrypt("000-１２-３４５６")},
                }
                self.assertEqual(call("credit", non_ascii)[0]["status"], 400)
                order.qualification["ez_enroll"] = True
                self.assertEqual(call("credit", identity)[0]["status"], 400)
                card = {
                    "card_type": "Visa", "card_number": "4" + "1" * 15, "cardholder_name": "Synthetic Customer",
                    "expiry_month": "12", "expiry_year": "2099",
                }
                payment = {"synthetic_authorized": True,
                           "encrypted_payment": {"encrypted_" + k: encrypt(v) for k, v in card.items()},
                           "encrypted_cvv": encrypt("123")}
                self.assertEqual(call("payment", payment)[1], {**card, "cvv": "123"})
                status, body = call("payment", {**payment, "encrypted_cvv": encrypt("999")})
                self.assertEqual(status["status"], 400)
                self.assertNotIn("999", json.dumps(body))
                order.automation_status = "IN_PROGRESS"
                self.assertEqual(call("payment", payment)[0]["status"], 404)


if __name__ == "__main__":
    unittest.main()
