"""📰 Portal feed for the adn-frn-server: live summary, encrypted with the sync key (dashboard/n8feed.py)."""
import secrets
import time
import unittest

from dashboard import n8feed

KEY = "p" * 32


def request(key=KEY, path=n8feed.PATH, ts=None, data=None):
    return n8feed.seal({"path": path, "ts": ts or time.time(), "id": secrets.token_hex(8), "data": data or {}}, key)


class _Answer:
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self, n=-1):
        return b"{}"


def _check_push(post, pusher, system, key, sent):
    """⚡ Push: das Portal schickt sein Ziel mit, danach meldet sich das System selbst – nur bei Änderung, sonst alle 5 min."""
    target = {"url": "https://www.portal.example/api/n8/feed/push", "id": 3, "min": 1, "beat": 300}
    ok = n8feed.seal({"path": n8feed.PATH, "ts": time.time(), "id": secrets.token_hex(8), "data": {"push": target}}, key)
    assert post(ok).status_code == 200
    pusher.stop()                                             # im Test von Hand ticken
    assert pusher.target["url"] == target["url"] and pusher.target["id"] == 3
    now = time.time() + 5
    pusher.tick(now)
    assert len(sent) >= 1
    rq = sent[-1]
    assert rq.full_url == target["url"] and rq.get_header("X-n8-feed-widget") == "3"
    msg = n8feed.unseal(rq.data, key)
    assert msg["path"] == n8feed.PUSH_PATH and msg["data"]["system"] == system
    n = len(sent)
    assert pusher.tick(now + 2) is False and len(sent) == n   # nichts geändert → nichts gesendet
    assert pusher.tick(now + 301) is True                     # Lebenszeichen nach 5 min


class TestFeed(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from dashboard import server
        cls.server = server
        cls.client = TestClient(server.app, base_url="https://testserver")   # 🔐 1.24: Feed nur über HTTPS

    def setUp(self):
        self.saved = dict(self.server.dashboard_config.get("portal_feed") or {})

    def tearDown(self):
        self.server.dashboard_config["portal_feed"] = self.saved

    def post(self, body):
        return self.client.post(n8feed.PATH, content=body, headers={"Content-Type": n8feed.CTYPE})

    def test_push_to_the_portal_on_change(self):
        self.server.dashboard_config["portal_feed"] = {"enabled": True, "key": KEY}
        sent = []
        orig = n8feed._tr.open
        n8feed._tr.open = lambda rq, timeout=None, **kw: (sent.append(rq), _Answer())[1]
        try:
            _check_push(self.post, self.server._feed_pusher, "hblink4", KEY, sent)
        finally:
            n8feed._tr.open = orig
            self.server._feed_pusher.target = None

    def test_network_links_across(self):
        """🔗 The portal sends the links of the N8 network along – they show up in the link list with the N8schicht logo."""
        self.server.dashboard_config["portal_feed"] = {"enabled": True, "key": KEY}
        links = {"links": [{"system": "frn", "title": "Auf der NachtSchicht", "url": "https://www.example.org"},
                           {"system": "crosslink", "title": "N8 Crosslink", "url": "https://x.example.org"},
                           {"system": "hotspot", "title": "Hotspot", "url": "http://192.168.1.5", "local": True},
                           {"system": "evil", "url": "https://evil.example"}, {"system": "frn", "url": "javascript:alert(1)"}]}
        # a request with a wrong key changes nothing
        self.assertEqual(self.post(request("x" * 32, data=links)).status_code, 403)
        self.assertEqual(self.post(request(data=links)).status_code, 200)
        items = self.client.get("/api/config").json()["links"]["items"]
        net = [i for i in items if i.get("auto") == "n8net"]
        self.assertEqual([i["system"] for i in net], ["frn", "crosslink"])          # the test client is not in the LAN: no hotspot
        self.assertEqual(net[0]["logo"], "/static/n8logos/frn-mini.svg")
        self.assertEqual(net[0]["url"], "https://www.example.org/")
        self.assertEqual(self.client.get("/static/n8logos/frn.svg").status_code, 200)
        self.server._netlinks.path.unlink()

    def test_off_by_default_and_wrong_key(self):
        self.server.dashboard_config["portal_feed"] = {"enabled": False, "key": KEY}
        self.assertEqual(self.post(request()).status_code, 404)
        self.server.dashboard_config["portal_feed"] = {"enabled": True, "key": KEY}
        self.assertEqual(self.post(request("x" * 32)).status_code, 403)
        self.assertEqual(self.post(b"plain").status_code, 403)

    def test_summary(self):
        self.server.dashboard_config["portal_feed"] = {"enabled": True, "key": KEY}
        st = self.server.state
        st.last_heard.insert(0, {"radio_id": 2629999, "callsign": "DL1XYZ", "source_name": "DB0ABC (262123)", "talkgroup": 2623,
                                 "last_heard": time.time(), "address": "203.0.113.9"})
        body = request()
        r = self.post(body)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotIn(b"DL1XYZ", r.content)                     # encrypted
        out = n8feed.unseal(r.content, KEY)
        d = out["data"]
        self.assertEqual(d["system"], "hblink4")
        self.assertTrue(any(x["call"] == "DL1XYZ" and "TG 2623" in x["where"] for x in d["last_heard"]))
        self.assertNotIn("203.0.113.9", str(d))
        self.assertEqual(self.post(body).status_code, 403)          # a recorded request cannot be sent again
        st.last_heard.pop(0)

    def test_expired(self):
        self.server.dashboard_config["portal_feed"] = {"enabled": True, "key": KEY}
        self.assertEqual(self.post(request(ts=1)).status_code, 403)
