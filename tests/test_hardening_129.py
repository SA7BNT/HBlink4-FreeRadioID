"""1.29: Härtung nach Vorbild N8-HotSpot 3.0–3.5 – strenge Content-Security-Policy ohne Inline-Code, WebSocket nur von der
eigenen Seite, anonyme Live-Verbindungen beim Abschalten der öffentlichen Ansicht trennen, kleine Anfragen, Portal-Feed
nacheinander, Live-Meldungen einmal serialisiert und parallel gesendet."""
import asyncio
import re
import tempfile
import unittest
from pathlib import Path

from starlette.websockets import WebSocketDisconnect

from dashboard.auth import AuthStore

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "dashboard" / "static"
PAGES = ["dashboard.html", "aprs.html"]
SCRIPTS = ["act.js", "dashboard.js", "dashboard-boot.js", "aprs.js", "aprs-boot.js", "n8-live.js"]
INLINE = re.compile(r"""\son(click|change|submit|input|keydown|keyup|error|load|toggle|mouse\w+|focus|blur)\s*=\s*\\?["']""", re.I)


class TestStrictCsp(unittest.TestCase):
    def test_no_inline_handlers_or_scripts(self):
        for f in PAGES + SCRIPTS:
            text = (STATIC / f).read_text(encoding="utf-8")
            m = INLINE.search(text)
            self.assertIsNone(m, f"Inline-Handler in {f}: {m and m.group(0)}")
        for f in PAGES:
            html = (STATIC / f).read_text(encoding="utf-8")
            self.assertIsNone(re.search(r"<script(?![^>]*\bsrc=)[^>]*>", html), f"Inline-<script> in {f}")
            self.assertIn('/static/act.js', html)

    def test_every_handler_name_is_a_global_function(self):
        js = "\n".join((STATIC / f).read_text(encoding="utf-8") for f in SCRIPTS)
        markup = js + "".join((STATIC / f).read_text(encoding="utf-8") for f in PAGES)
        names = set(re.findall(r'data-(?:click|change|input|submit|toggle|enter)="([A-Za-z_]\w*)"', markup))
        self.assertGreater(len(names), 60)
        for n in names:
            self.assertRegex(js, rf"(?m)^\s*(async )?function {n}\(", f"Handler {n} ist keine globale Funktion")

    def test_csp_header(self):
        from fastapi.testclient import TestClient
        from dashboard import server
        csp = TestClient(server.app).get("/dashboard").headers["content-security-policy"]
        script = next(p for p in csp.split(";") if p.strip().startswith("script-src"))
        self.assertEqual(script.strip(), "script-src 'self'")
        self.assertIn("object-src 'none'", csp)

    def test_footer_links_have_space(self):
        self.assertIn(".site-footer .n8legal-links", (STATIC / "dashboard.html").read_text(encoding="utf-8"))


class TestLive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from dashboard import server
        cls.server = server
        cls.saved_auth = server.dashboard_config.get("auth")
        server.dashboard_config["auth"] = {"superadmin": {"username": "boss", "password": "SuperSecret1"},
                                           "public_dashboard": True}
        server.state.auth = AuthStore(Path(tempfile.mkdtemp()) / "h.db")
        server.state.auth.sync_superadmin(server.dashboard_config["auth"]["superadmin"])
        cls.client = TestClient(server.app)

    @classmethod
    def tearDownClass(cls):
        cls.server.dashboard_config["auth"] = cls.saved_auth or {}

    def test_websocket_from_foreign_page_is_refused(self):
        with self.assertRaises(WebSocketDisconnect) as e:
            with self.client.websocket_connect("/ws", headers={"Origin": "https://evil.example"}) as ws:
                ws.receive_text()
        self.assertEqual(e.exception.code, 4403)
        with self.client.websocket_connect("/ws", headers={"Origin": "http://testserver"}) as ws:
            self.assertEqual(ws.receive_json()["type"], "initial_state")
        with self.client.websocket_connect("/ws") as ws:                     # kein Browser
            self.assertEqual(ws.receive_json()["type"], "initial_state")

    def test_private_dashboard_drops_anonymous_sockets(self):
        s = self.server
        with self.client.websocket_connect("/ws") as ws:
            ws.receive_json()
            self.assertEqual(len(s.state.websocket_clients), 1)
            s.dashboard_config["auth"]["public_dashboard"] = False
            try:
                ws.portal.call(s._after_settings_change, ["auth.public_dashboard"])    # im Loop der Verbindung
                with self.assertRaises(WebSocketDisconnect) as e:
                    ws.receive_text()
                self.assertEqual(e.exception.code, 4401)
                self.assertEqual(len(s.state.websocket_clients), 0)
            finally:
                s.dashboard_config["auth"]["public_dashboard"] = True

    def test_request_size_limits(self):
        r = self.client.post("/api/auth/login", content=b"x" * (5 * 1024 * 1024),
                             headers={"X-Dashboard": "1", "Content-Type": "application/json"})
        self.assertEqual(r.status_code, 413)
        # die Sicherung zum Prüfen darf größer sein – hier scheitert es erst an der Anmeldung
        r = self.client.post("/api/admin/backup/inspect", content=b"x" * (5 * 1024 * 1024), headers={"X-Dashboard": "1"})
        self.assertNotEqual(r.status_code, 413)


class TestBroadcast(unittest.TestCase):
    def test_once_in_parallel_and_slow_sockets_dropped(self):
        from dashboard import server

        class Fake:
            def __init__(self, delay):
                self.delay, self.got, self.closed, self.ws = delay, [], False, self

            async def send_text(self, t):
                await asyncio.sleep(self.delay)
                self.got.append(t)

            async def close(self, code=1000):
                self.closed = True

        fast, slow = Fake(0), Fake(60)
        saved, server.WS_SEND_TIMEOUT = server.WS_SEND_TIMEOUT, 0.2
        server.state.websocket_clients.update({fast, slow})
        try:
            asyncio.run(server._ws_broadcast('{"type":"x"}'))
        finally:
            server.WS_SEND_TIMEOUT = saved
            server.state.websocket_clients.discard(fast)
            server.state.websocket_clients.discard(slow)
        self.assertEqual(fast.got, ['{"type":"x"}'])
        self.assertTrue(slow.closed)

    def test_feed_is_limited_and_serialised(self):
        src = (ROOT / "dashboard" / "server.py").read_text(encoding="utf-8")
        i = src.index("async def n8_portal_feed")
        body = src[i:i + 2500]
        self.assertIn("FEED_MAX", body)
        self.assertIn("async with _FEED_LOCK", body)


if __name__ == "__main__":
    unittest.main()
