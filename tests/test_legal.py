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


    def test_takes_over_from_portal_and_exports_with_etag(self):
        """N8 Legal 1.1: Angaben vom N8-Portal übernehmen (Standard), bedingter Abruf, Export mit ETag."""
        from dashboard import n8_legal
        c, srv = self.client, self.server
        c.cookies.clear()
        r = c.get("/api/legal/export")
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.headers["etag"].startswith('"n8l-'))
        again = c.get("/api/legal/export", headers={"If-None-Match": r.headers["etag"]})
        self.assertEqual((again.status_code, again.content), (304, b""))
        self.assertEqual(c.post("/api/admin/legal/sync", json={}, headers=H).status_code, 401)
        src = n8_legal.N8Legal(lambda: {"name": "Erika Muster", "street": "Weg 1", "zip_city": "12345 Ort",
                                        "email": "erika@example.org", "confirmed": True}, lambda d: None, system="Portal",
                               sync_load=lambda: {"instance": "p" * 32}, sync_save=lambda d: None)
        calls = []

        def fetch(url, headers):
            calls.append(dict(headers))
            exp = src.export()
            tag = src.etag(exp)
            if headers.get("If-None-Match") == tag:
                return 304, {"etag": tag}, b""
            return 200, {"etag": tag}, n8_legal.json.dumps(exp).encode()
        srv.LEGAL._fetch = fetch
        c.post("/api/auth/login", json={"username": "boss", "password": "SuperSecret1"}, headers=H)
        try:
            d = c.get("/api/admin/legal").json()
            self.assertEqual((d["sync"]["mode"], d["sync"]["url"]), ("portal", n8_legal.DEFAULT_SOURCE))
            r = c.post("/api/admin/legal/sync", json={}, headers=H).json()
            self.assertEqual(r["last"]["result"], "updated")
            self.assertIn("Erika Muster", c.get("/impressum").text)
            self.assertIn("APRS-Karte", c.get("/datenschutz").text)      # Vorlage bleibt passend zu HBlink4
            self.assertEqual(c.post("/api/admin/legal/sync", json={}, headers=H).json()["last"]["result"], "unchanged")
            self.assertTrue(calls[-1].get("If-None-Match"))
            self.assertEqual(c.post("/api/admin/legal", json={"data": {"name": "X"}}, headers=H).status_code, 400)
            r = c.post("/api/admin/legal/source", json={"mode": "local"}, headers=H).json()
            self.assertEqual(r["sync"]["mode"], "local")
            self.assertNotIn("Erika Muster", c.get("/impressum").text)
            self.assertEqual(c.post("/api/admin/legal/source", json={"mode": "x"}, headers=H).status_code, 400)
        finally:
            c.cookies.clear()

    def test_ticker_comes_through_this_server(self):
        seen = []

        def fetch(url, headers):
            seen.append(url)
            return 200, {}, b'{"enabled": true, "items": [{"id": 1, "title": "Hallo"}]}'
        self.server.TICKER._fetch = fetch
        self.server.TICKER._src = ""
        d = self.client.get("/api/n8/ticker").json()
        self.assertTrue(d["enabled"])
        self.assertEqual(d["items"][0]["title"], "Hallo")
        self.client.get("/api/n8/ticker")
        self.assertEqual(len(seen), 1)                                   # viele Besucher, ein Abruf beim Portal
        self.assertTrue(seen[0].endswith("/api/portal/ticker"))
        self.assertIn('/static/dashboard-boot.js', self.client.get("/dashboard").text)   # 1.29: no inline script
        self.assertIn("N8Kit.ticker(", self.client.get("/static/dashboard-boot.js").text)
        self.assertIn("version: '1.8.0'", self.client.get("/static/n8-kit.js").text)


if __name__ == "__main__":
    unittest.main()
