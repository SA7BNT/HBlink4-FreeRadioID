"""🔐 Verschlüsselte Verbindungen zwischen den N8-Systemen (dashboard/n8_transport.py, N8 Transport 1.0, Version 1.24)."""
import io
import secrets
import ssl
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from dashboard import n8_transport as tr
from dashboard import n8feed
from dashboard import n8_ticker
from dashboard import n8_legal
from dashboard.auth import AuthStore

H = {"X-Dashboard": "1"}
KEY = "q" * 32


class _Answer:
    status = 200
    headers = {}

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self, n=-1):
        return b"{}"


class TestCheckUrl(unittest.TestCase):
    def test_https_always(self):
        for u in ("https://www.example.org", "https://www.example.org:8443/api/n8/feed/push", "https://[2001:db8::1]/x"):
            self.assertEqual(tr.check_url(u), u)

    def test_http_to_the_internet_is_refused(self):
        for u in ("http://www.example.org", "http://203.0.113.5:8080/api", "http://dmr.example.org/api/n8/feed"):
            with self.assertRaises(tr.TransportError) as cm:
                tr.check_url(u)
            self.assertIn("https://", str(cm.exception))

    def test_http_to_this_machine_is_fine(self):
        for u in ("http://localhost:8080", "http://127.0.0.1/x", "http://[::1]:9000", "http://127.8.9.10"):
            self.assertEqual(tr.check_url(u), u)

    def test_http_into_the_lan_only_when_asked(self):
        for u in ("http://192.168.1.5", "http://10.0.0.7:8080", "http://[fd00::5]"):
            with self.assertRaises(tr.TransportError):
                tr.check_url(u)
            self.assertEqual(tr.check_url(u, lan=True), u)

    def test_lan_means_a_literal_ip(self):
        """Ein Name kann überall hin zeigen – nur echte LAN-Adressen gelten als eigenes Netz."""
        with self.assertRaises(tr.TransportError):
            tr.check_url("http://hotspot.fritz.box", lan=True)

    def test_switch_off_allows_http(self):
        self.assertEqual(tr.check_url("http://www.example.org", strict=False), "http://www.example.org")

    def test_never_other_schemes_or_userinfo(self):
        for u in ("ftp://www.example.org", "file:///etc/passwd", "javascript:alert(1)", "https://user:pw@www.example.org",
                  "", None, "https://", "https://host:99999"):
            with self.assertRaises(tr.TransportError):
                tr.check_url(u, strict=False)

    def test_is_encrypted(self):
        self.assertTrue(tr.is_encrypted("https://www.example.org"))
        self.assertTrue(tr.is_encrypted("http://127.0.0.1:8080"))
        self.assertFalse(tr.is_encrypted("http://www.example.org"))
        self.assertFalse(tr.is_encrypted("http://192.168.1.5"))
        self.assertFalse(tr.is_encrypted(""))

    def test_loopback_and_lan(self):
        self.assertTrue(tr.is_loopback("localhost") and tr.is_loopback("::ffff:127.0.0.1") and tr.is_loopback("[::1]"))
        self.assertFalse(tr.is_loopback("192.168.1.1") or tr.is_loopback("example.org") or tr.is_loopback(""))
        self.assertTrue(tr.is_lan("192.168.1.1") and tr.is_lan("fe80::1") and tr.is_lan("10.1.2.3"))
        self.assertFalse(tr.is_lan("8.8.8.8") or tr.is_lan("www.example.org"))


class TestTls(unittest.TestCase):
    def test_certificate_is_checked(self):
        ctx = tr.context()
        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(ctx.check_hostname)
        self.assertGreaterEqual(ctx.minimum_version, ssl.TLSVersion.TLSv1_2)

    def test_open_refuses_before_any_network(self):
        with self.assertRaises(tr.TransportError):
            tr.open("http://www.example.org/api/portal/ticker", timeout=1)
        with self.assertRaises(tr.TransportError):
            tr.open(urllib.request.Request("http://203.0.113.9/x"), timeout=1)

    def test_no_downgrade_on_redirect(self):
        h = tr._NoDowngrade()
        req = urllib.request.Request("https://www.example.org/a")
        with self.assertRaises(urllib.error.HTTPError) as cm:
            h.redirect_request(req, io.BytesIO(), 302, "Found", {}, "http://www.example.org/b")
        self.assertIn("http://", str(cm.exception.reason))

    def test_redirect_within_https_is_followed(self):
        h = tr._NoDowngrade()
        req = urllib.request.Request("https://www.example.org/a")
        new = h.redirect_request(req, io.BytesIO(), 301, "Moved", {}, "https://www.example.org/b")
        self.assertEqual(new.full_url, "https://www.example.org/b")

    def test_redirect_from_local_http_to_the_internet_is_refused(self):
        h = tr._NoDowngrade()
        req = urllib.request.Request("http://127.0.0.1/a")
        with self.assertRaises(urllib.error.HTTPError):
            h.redirect_request(req, io.BytesIO(), 302, "Found", {}, "http://www.example.org/b")


class TestIncoming(unittest.TestCase):
    def test_https_direct_or_by_proxy(self):
        self.assertTrue(tr.request_is_secure("https", "203.0.113.4", {}))
        self.assertTrue(tr.request_is_secure("http", "127.0.0.1", {"x-forwarded-proto": "https"}))

    def test_plain_http_from_outside(self):
        self.assertFalse(tr.request_is_secure("http", "203.0.113.4", {}))
        self.assertFalse(tr.request_is_secure("http", "203.0.113.4", {"x-forwarded-proto": "http"}))

    def test_this_machine_without_proxy(self):
        self.assertTrue(tr.request_is_secure("http", "127.0.0.1", {}))
        self.assertTrue(tr.request_is_secure("http", "::1", None))
        # über einen Proxy auf demselben Rechner, der kein HTTPS meldet: kam von außen
        self.assertFalse(tr.request_is_secure("http", "127.0.0.1", {"x-forwarded-for": "203.0.113.4"}))


class TestFeedTransport(unittest.TestCase):
    def setUp(self):
        self.sent = []
        self.orig = n8feed._tr.open
        n8feed._tr.open = lambda rq, timeout=None, **kw: (self.sent.append((rq, kw)), _Answer())[1]

    def tearDown(self):
        n8feed._tr.open = self.orig

    def _pusher(self, url, strict=True):
        p = n8feed.Pusher(KEY, lambda: n8feed.summary("hblink4", "T", "1"), strict=strict)
        p.target, p.seen = {"url": url, "id": 1, "min": 1, "beat": 300}, time.time()
        return p

    def test_push_only_over_https(self):
        p = self._pusher("http://www.portal.example/api/n8/feed/push")
        self.assertFalse(p.tick(time.time() + 5))
        self.assertEqual(self.sent, [])
        self.assertIn("Unverschlüsselt", p.error)
        p2 = self._pusher("https://www.portal.example/api/n8/feed/push")
        self.assertTrue(p2.tick(time.time() + 5))
        self.assertTrue(self.sent[-1][1]["strict"])

    def test_push_switch_off_is_a_visible_fallback(self):
        p = self._pusher("http://www.portal.example/api/n8/feed/push", strict=lambda: False)
        self.assertTrue(p.tick(time.time() + 5))
        self.assertFalse(self.sent[-1][1]["strict"])

    def test_portal_fetch_https_or_lan(self):
        with self.assertRaises(n8feed.FeedError) as cm:
            n8feed.fetch("http://dmr.example.org", KEY)
        self.assertIn("https://", str(cm.exception))
        self.assertEqual(self.sent, [])
        # N8 Hotspot im LAN ohne HTTPS: erlaubt (die Antwort hier ist nicht versiegelt → anderer Fehler, aber gesendet)
        with self.assertRaises(n8feed.FeedError):
            n8feed.fetch("http://192.168.1.5:8080", KEY)
        self.assertEqual(len(self.sent), 1)
        self.assertTrue(self.sent[0][1]["lan"])

    def test_payload_stays_end_to_end_encrypted(self):
        p = self._pusher("https://www.portal.example/api/n8/feed/push")
        p.tick(time.time() + 5)
        body = self.sent[-1][0].data
        self.assertTrue(body.startswith(n8feed.MAGIC))
        self.assertNotIn(b"hblink4", body)
        self.assertEqual(n8feed.unseal(body, KEY)["data"]["system"], "hblink4")


class TestTickerAndLegal(unittest.TestCase):
    def test_ticker_refuses_http_portal(self):
        calls = []
        t = n8_ticker.N8Ticker(lambda: "http://www.portal.example", fetch=lambda u, h: (calls.append(u), (200, {}, b"{}"))[1])
        self.assertFalse(t.get()["enabled"])
        self.assertEqual(calls, [])
        self.assertIn("https://", t.error)

    def test_ticker_http_with_switch_off(self):
        calls = []
        t = n8_ticker.N8Ticker(lambda: "http://www.portal.example", strict=lambda: False,
                               fetch=lambda u, h: (calls.append(u), (200, {}, b'{"enabled": true, "items": [{"title": "Hallo"}]}'))[1])
        self.assertTrue(t.get()["enabled"])
        self.assertEqual(calls, ["http://www.portal.example" + n8_ticker.PATH])

    def test_ticker_default_fetch_goes_through_transport(self):
        seen = []
        orig = n8_ticker._tr.open
        n8_ticker._tr.open = lambda rq, timeout=None, **kw: (seen.append((rq.full_url, kw)), _Answer())[1]
        try:
            n8_ticker._http_fetch("https://www.portal.example/api/portal/ticker", {})
        finally:
            n8_ticker._tr.open = orig
        self.assertEqual(seen[0][0], "https://www.portal.example/api/portal/ticker")
        self.assertTrue(seen[0][1]["strict"])

    def test_legal_fetch_goes_through_transport(self):
        seen = []
        orig = n8_legal._tr.open
        n8_legal._tr.open = lambda rq, timeout=None, **kw: (seen.append(rq.full_url), _Answer())[1]
        try:
            st, _, _ = n8_legal._http_fetch("https://www.portal.example/api/legal/export", {})
        finally:
            n8_legal._tr.open = orig
        self.assertEqual((st, seen), (200, ["https://www.portal.example/api/legal/export"]))

    def test_legal_source_must_be_https(self):
        with self.assertRaises(n8_legal.LegalError):
            n8_legal.clean_url("http://www.portal.example")
        self.assertEqual(n8_legal.clean_url("www.portal.example"), "https://www.portal.example")

    def test_versions(self):
        self.assertEqual((tr.VERSION, n8_ticker.VERSION, n8_legal.VERSION), ("1.0.0", "1.1.0", "1.2.0"))


class TestFreeRadioID(unittest.TestCase):
    def test_api_only_encrypted(self):
        from hblink4 import freeradioid as f
        self.assertEqual(f.secure_api_url("https://freeradioid.net/api/adn-login.php"), "https://freeradioid.net/api/adn-login.php")
        self.assertEqual(f.secure_api_url("http://127.0.0.1:9000/x"), "http://127.0.0.1:9000/x")
        self.assertEqual(f.secure_api_url("http://localhost/x"), "http://localhost/x")
        for bad in ("http://freeradioid.net/api/adn-login.php", "ftp://x", "", "https://u:p@x.example"):
            self.assertIsNone(f.secure_api_url(bad))

    def test_http_url_falls_back_to_https_default(self):
        from hblink4 import freeradioid as f
        a = f.FreeRadioIDAuth({"enabled": True, "api_url": "http://freeradioid.net/api/adn-login.php"})
        self.assertEqual(a.api_url, f.DEFAULT_API_URL)
        self.assertTrue(a.api_url.startswith("https://"))

    def test_certificate_checked(self):
        from hblink4 import freeradioid as f
        seen = {}
        orig = f.urllib.request.urlopen

        def fake(req, timeout=None, context=None):
            seen["ctx"] = context
            raise OSError("offline")
        f.urllib.request.urlopen = fake
        try:
            self.assertIsNone(f.FreeRadioIDAuth({"enabled": True})._query_sync(2620001, 123, "203.0.113.1"))
        finally:
            f.urllib.request.urlopen = orig
        self.assertEqual(seen["ctx"].verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(seen["ctx"].check_hostname)


class TestServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from dashboard import server
        cls.server = server
        server.dashboard_config["auth"] = {"superadmin": {"username": "boss", "password": "SuperSecret1"}, "public_dashboard": True}
        server.state.auth = AuthStore(Path(tempfile.mkdtemp()) / "crypto.db")
        server.state.auth.sync_superadmin(server.dashboard_config["auth"]["superadmin"])
        cls.http = TestClient(server.app)
        cls.https = TestClient(server.app, base_url="https://testserver")

    def setUp(self):
        self.saved = (dict(self.server.dashboard_config.get("portal_feed") or {}), dict(self.server.dashboard_config.get("n8") or {}))
        self.server.dashboard_config["portal_feed"] = {"enabled": True, "key": KEY}
        self.server.dashboard_config["n8"] = {"encrypted_only": True}

    def tearDown(self):
        self.server.dashboard_config["portal_feed"], self.server.dashboard_config["n8"] = self.saved

    def _req(self):
        return n8feed.seal({"path": n8feed.PATH, "ts": time.time(), "id": secrets.token_hex(8), "data": {}}, KEY)

    def _post(self, client, headers=None):
        return client.post(n8feed.PATH, content=self._req(), headers={"Content-Type": n8feed.CTYPE, **(headers or {})})

    def test_feed_refused_without_https(self):
        r = self._post(self.http)
        self.assertEqual(r.status_code, 403)
        self.assertIn("HTTPS", r.json()["error"])

    def test_feed_over_https(self):
        r = self._post(self.https)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(n8feed.unseal(r.content, KEY)["data"]["system"], "hblink4")
        self.assertTrue(self.server._feed_seen["secure"])

    def test_feed_behind_a_reverse_proxy(self):
        self.assertEqual(self._post(self.http, {"X-Forwarded-Proto": "https"}).status_code, 200)

    def test_feed_switch_off(self):
        self.server.dashboard_config["n8"] = {"encrypted_only": False}
        self.assertEqual(self._post(self.http).status_code, 200)
        self.assertIs(self.server._feed_seen["secure"], False)

    def test_default_is_on(self):
        from dashboard.settings import FIELD_BY_KEY
        self.assertIs(FIELD_BY_KEY["n8.encrypted_only"].default, True)
        self.server.dashboard_config.pop("n8", None)
        self.assertTrue(self.server._n8_strict())

    def test_overview_admin_only(self):
        c = self.http
        c.cookies.clear()
        self.assertIn(c.get("/api/admin/crypto").status_code, (401, 403))
        c.post("/api/auth/login", json={"username": "boss", "password": "SuperSecret1"}, headers=H)
        d = c.get("/api/admin/crypto").json()
        titles = [g["title"] for g in d["groups"]]
        self.assertTrue(any("N8-Systemen" in t for t in titles) and any("Funkprotokolle" in t for t in titles))
        rows = {r["label"]: r for g in d["groups"] for r in g["rows"]}
        self.assertEqual(rows["⚖️ Impressum & Datenschutz"]["state"], "ok")
        self.assertEqual(rows["🔌 DMR-Server ↔ Dashboard"]["state"], "ok")
        self.assertEqual(rows["🌉 OpenBridge (FreeDMR, Funkerportal …)"]["state"], "info")
        self.assertEqual(d["options"][0]["key"], "n8.encrypted_only")
        self.assertTrue(d["options"][0]["value"])
        for r in rows.values():
            self.assertIn(r["state"], ("ok", "warn", "bad", "off", "info"))

    def test_overview_shows_tcp_over_the_network(self):
        er = dict(self.server.dashboard_config.get("event_receiver") or {})
        try:
            self.server.dashboard_config["event_receiver"] = {"transport": "tcp", "bind_ipv4": "0.0.0.0", "bind_ipv6": "::"}
            rows = {r["label"]: r for g in self.server._crypto_overview()["groups"] for r in g["rows"]}
            self.assertEqual(rows["🔌 DMR-Server ↔ Dashboard"]["state"], "warn")
        finally:
            self.server.dashboard_config["event_receiver"] = er

    def test_overview_http_push_target(self):
        p = self.server._feed_pusher
        old = p.target
        try:
            p.target = {"url": "http://www.portal.example/api/n8/feed/push", "id": 1, "min": 1, "beat": 300}
            rows = {r["label"]: r for g in self.server._crypto_overview()["groups"] for r in g["rows"]}
            self.assertEqual(rows["⚡ Portal-Feed (Push)"]["state"], "bad")
            self.server.dashboard_config["n8"] = {"encrypted_only": False}
            rows = {r["label"]: r for g in self.server._crypto_overview()["groups"] for r in g["rows"]}
            self.assertEqual(rows["⚡ Portal-Feed (Push)"]["state"], "warn")
        finally:
            p.target = old

    def test_toggle(self):
        c = self.http
        c.post("/api/auth/login", json={"username": "boss", "password": "SuperSecret1"}, headers=H)
        r = c.post("/api/admin/crypto/options", json={"n8.encrypted_only": False}, headers=H)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertFalse(r.json()["value"])
        self.assertFalse(self.server._n8_strict())
        r = c.post("/api/admin/crypto/options", json={"n8.encrypted_only": True}, headers=H)
        self.assertTrue(r.json()["value"])
        self.assertTrue(self.server._n8_strict())


class TestKit(unittest.TestCase):
    def test_kit_view_and_menu(self):
        root = Path(__file__).resolve().parent.parent / "dashboard" / "static"
        kit = (root / "n8-kit.js").read_text(encoding="utf-8")
        self.assertIn("N8 Kit 1.8.0", kit)
        self.assertIn("if (name === 'crypto')", kit)
        self.assertIn("/api/admin/crypto", kit)
        html = (root / "dashboard.js").read_text(encoding="utf-8")      # 1.29: script moved out of dashboard.html
        self.assertIn("{ id: 'crypto', label: '🔐 Verschlüsselung' }", html)

    def test_kit_files_import_transport(self):
        root = Path(__file__).resolve().parent.parent / "dashboard"
        for f in ("n8feed.py", "n8_ticker.py", "n8_legal.py"):
            src = (root / f).read_text(encoding="utf-8")
            self.assertIn("n8_transport as _tr", src, f)
            self.assertNotIn("urllib.request.urlopen(", src, f)


if __name__ == "__main__":
    unittest.main()
