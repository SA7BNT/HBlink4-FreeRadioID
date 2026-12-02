"""🆘 N8 Notzugang 1.0 (1.26): Admin-Zugang für den Notfall vom Portal – kommt im verschlüsselten Portal-Feed, nur als Hash."""
import secrets
import tempfile
import time
import unittest
from pathlib import Path

from dashboard import n8_emergency as n8em, n8feed
from dashboard.auth import AuthStore

KEY = "p" * 32
PW = "Notfall-Passphrase-2026"
H = {"X-Dashboard": "1"}


def em(rev, active=True):
    return n8em.payload({"rev": rev, "active": active, "user": "n8-notzugang", "hash": n8em.make_hash(PW) if active else "", "by": "chef"})


class TestEmergency(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient
        from dashboard import server
        self.server = server
        d = tempfile.mkdtemp()
        self.auth = AuthStore(Path(d) / "t.db")
        saved = (server.state.auth, dict(server.dashboard_config.get("portal_feed") or {}))
        server.state.auth = self.auth
        server.dashboard_config["portal_feed"] = {"enabled": True, "key": KEY}
        self.addCleanup(lambda: (setattr(server.state, "auth", saved[0]), server.dashboard_config.__setitem__("portal_feed", saved[1])))
        self.client = TestClient(server.app, base_url="https://testserver")   # Feed nur über HTTPS

    def send(self, data, key=KEY):
        blob = n8feed.seal({"path": n8feed.PATH, "ts": time.time(), "id": secrets.token_hex(8), "data": data}, key)
        r = self.client.post(n8feed.PATH, content=blob, headers={"Content-Type": n8feed.CTYPE})
        return r, (n8feed.unseal(r.content, key)["data"] if r.status_code == 200 else None)

    def login(self, pw=PW):
        return self.client.post("/api/auth/login", json={"username": "n8-notzugang", "password": pw}, headers=H)

    def test_emergency_from_portal(self):
        self.assertNotEqual(self.login().status_code, 200)
        r, _ = self.send({"emergency": em(10)}, "x" * 32)
        self.assertEqual(r.status_code, 403)
        r, d = self.send({"emergency": em(10)})
        self.assertEqual(d["emergency"]["rev"], 10)
        self.assertNotEqual(self.login("falsch").status_code, 200)
        self.assertEqual(self.login().status_code, 200)
        s = self.client.get("/api/admin/emergency", headers=H).json()
        self.assertTrue(s["active"])
        self.assertEqual(s["events"][0]["kind"], "login")
        _, d = self.send({})
        self.assertEqual(d["emergency"]["events"][-1]["kind"], "login")
        self.send({"emergency": em(11, active=False)})
        self.assertIn(self.client.get("/api/admin/emergency", headers=H).status_code, (401, 403))
        self.assertFalse(self.auth._q("SELECT 1 FROM users WHERE username='n8-notzugang'"))
        self.send({"emergency": em(10)})
        self.assertNotEqual(self.login().status_code, 200)


if __name__ == "__main__":
    unittest.main()
