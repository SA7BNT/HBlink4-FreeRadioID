"""⚖️ Impressum und Datenschutzerklärung (N8 Legal) – öffentlich lesbar, nur für Admins änderbar."""
import tempfile
import unittest
from pathlib import Path

from dashboard.auth import AuthStore

H = {"X-Dashboard": "1"}


class TestLegal(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from dashboard import server
        cls.server = server
        server.dashboard_config["auth"] = {"superadmin": {"username": "boss", "password": "SuperSecret1"}, "public_dashboard": True}
        server.state.auth = AuthStore(Path(tempfile.mkdtemp()) / "legal.db")
        server.state.auth.sync_superadmin(server.dashboard_config["auth"]["superadmin"])
        cls.client = TestClient(server.app)

    def test_pages_and_admin(self):
        c = self.client
        c.cookies.clear()
        r = c.get("/impressum")
        self.assertEqual(r.status_code, 200)
        self.assertIn("Dennis Prohl", r.text)
        self.assertIn("info(at)auf-der-nachtschicht.de", r.text)
        d = c.get("/datenschutz").text
        self.assertIn("APRS-Karte", d)
        self.assertIn("FreeRadioID.net", d)
        self.assertEqual(c.get("/api/admin/legal").status_code, 401)
        c.post("/api/auth/login", json={"username": "boss", "password": "SuperSecret1"}, headers=H)
        self.assertTrue(c.get("/api/admin/legal").json()["warnings"])
        r = c.post("/api/admin/legal", json={"data": {"name": "Erika Muster", "street": "Weg 1", "zip_city": "12345 Ort"}}, headers=H)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["warnings"], [])
        self.assertIn("Erika Muster", c.get("/impressum").text)
        self.assertEqual(c.post("/api/admin/legal", json={"data": {"email": "x"}}, headers=H).status_code, 400)
        c.post("/api/admin/legal/reset", json={}, headers=H)
        self.assertIn("Dennis Prohl", c.get("/impressum").text)
        c.cookies.clear()


if __name__ == "__main__":
    unittest.main()
