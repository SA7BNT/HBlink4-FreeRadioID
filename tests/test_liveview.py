"""
🧩 Live view (1.28.0): blocks in a grid of 12×24 per device class, templates, the setting live.layout,
the live part of /api/config and the last-heard fields the new blocks need.
"""
import asyncio
import copy
import json
import tempfile
import time
import unittest
from pathlib import Path

from dashboard import liveview as lv
from dashboard.auth import AuthStore
from dashboard.settings import FIELD_BY_KEY, SECTIONS, SettingsError, SettingsStore, validate


def _cells(layout):
    return sum(r[2] * r[3] for r in layout.values())


class TestBuildingBlocks(unittest.TestCase):
    def test_blocks_unique_and_complete(self):
        ids = [b["id"] for b in lv.BLOCKS]
        self.assertEqual(len(ids), len(set(ids)))
        for want in ("radio", "viz", "stations", "linked", "events", "heard", "systems", "kpis", "log"):
            self.assertIn(want, ids)
        for b in lv.BLOCKS:
            self.assertRegex(b["color"], r"^#[0-9a-f]{6}$")
            self.assertTrue(1 <= b["min_w"] <= lv.COLS and 1 <= b["min_h"] <= lv.ROWS, b["id"])
            self.assertTrue(b["name"] and b["note"] and b["icon"])

    def test_classes(self):
        self.assertEqual(lv.CLASS_IDS, ("desktop", "tablet", "portrait", "landscape"))
        self.assertEqual(set(lv.PRESETS), set(lv.CLASS_IDS))

    def test_skins_and_displays_like_the_hotspot(self):
        self.assertEqual([s[0] for s in lv.SKINS], ["n8", "amber", "green", "oled", "field", "arctic", "nixie"])
        self.assertEqual([v[0] for v in lv.VIZ], ["fall", "curve", "tgs", "recent"])


class TestPresets(unittest.TestCase):
    def test_every_preset_is_valid(self):
        for cls, presets in lv.PRESETS.items():
            self.assertGreaterEqual(len(presets), 3, cls)
            ids = [p["id"] for p in presets]
            self.assertEqual(len(ids), len(set(ids)), cls)
            for p in presets:
                with self.subTest(cls=cls, preset=p["id"]):
                    self.assertEqual(lv.clean_class(p["layout"], strict=True, label=cls), p["layout"])
                    for bid, r in p["layout"].items():
                        k = lv.block(bid)
                        self.assertGreaterEqual(r[2], k["min_w"], f"{bid} narrower than its minimum")
                        self.assertGreaterEqual(r[3], k["min_h"], f"{bid} lower than its minimum")

    def test_presets_fill_the_grid(self):
        """Nothing scrolls, nothing is left empty – like the N8 Client."""
        for cls, presets in lv.PRESETS.items():
            for p in presets:
                self.assertEqual(_cells(p["layout"]), lv.COLS * lv.ROWS, f"{cls}/{p['id']}")

    def test_default_is_the_hotspot_look(self):
        d = lv.default_layout("desktop")
        self.assertEqual(set(d), {"stations", "radio", "viz", "linked"})
        self.assertEqual(d["stations"][0], 0)           # stations left
        self.assertEqual(d["linked"][0] + d["linked"][2], lv.COLS)   # connected stations right (1.30: instead of the events)
        self.assertIn("radio", lv.default_layout("portrait"))
        # a copy: changing it does not change the template
        d["radio"][0] = 99
        self.assertNotEqual(lv.default_layout("desktop")["radio"][0], 99)

    def test_classic_keeps_the_old_view(self):
        classic = next(p for p in lv.PRESETS["desktop"] if p["id"] == "classic")
        self.assertEqual(set(classic["layout"]), {"kpis", "heard", "systems"})


class TestCleanLayout(unittest.TestCase):
    GOOD = {"desktop": {"radio": [0, 0, 8, 12], "events": [8, 0, 4, 24], "viz": [0, 12, 8, 12]}}

    def test_good_layout_and_json_text(self):
        self.assertEqual(lv.clean_layout(self.GOOD), self.GOOD)
        self.assertEqual(lv.clean_layout(json.dumps(self.GOOD)), self.GOOD)
        self.assertEqual(lv.clean_layout(None), {})
        self.assertEqual(lv.clean_layout(""), {})
        self.assertEqual(lv.clean_layout({}), {})

    def test_numbers_as_text_are_taken(self):
        out = lv.clean_layout({"tablet": {"radio": ["0", "0", "12", "24"]}})
        self.assertEqual(out["tablet"]["radio"], [0, 0, 12, 24])

    def test_overlap_is_refused(self):
        with self.assertRaisesRegex(lv.LayoutError, "overlaps"):
            lv.clean_layout({"desktop": {"radio": [0, 0, 6, 12], "viz": [5, 5, 4, 4]}})

    def test_outside_the_grid_is_refused(self):
        for r in ([10, 0, 4, 4], [0, 22, 4, 4], [-1, 0, 4, 4], [0, 0, 0, 4], [0, 0, 4, 25]):
            with self.subTest(r=r), self.assertRaisesRegex(lv.LayoutError, "outside"):
                lv.clean_layout({"desktop": {"radio": r}})

    def test_unknown_things_are_refused(self):
        with self.assertRaisesRegex(lv.LayoutError, "unknown block"):
            lv.clean_layout({"desktop": {"chat": [0, 0, 4, 4]}})
        with self.assertRaisesRegex(lv.LayoutError, "unknown device class"):
            lv.clean_layout({"watch": {"radio": [0, 0, 4, 4]}})
        with self.assertRaisesRegex(lv.LayoutError, "four whole numbers"):
            lv.clean_layout({"desktop": {"radio": [0, 0, 4]}})
        with self.assertRaisesRegex(lv.LayoutError, "four whole numbers"):
            lv.clean_layout({"desktop": {"radio": [True, 0, 4, 4]}})
        with self.assertRaises(lv.LayoutError):
            lv.clean_layout("{not json")
        with self.assertRaises(lv.LayoutError):
            lv.clean_layout([1, 2])
        with self.assertRaises(lv.LayoutError):
            lv.clean_layout({"desktop": "radio"})

    def test_lenient_reading_drops_only_the_bad_parts(self):
        stored = {"desktop": {"radio": [0, 0, 6, 12], "viz": [5, 5, 4, 4], "chat": [0, 0, 1, 1], "events": [6, 0, 6, 24]},
                  "watch": {"radio": [0, 0, 1, 1]}, "tablet": {"radio": [99, 0, 1, 1]}}
        out = lv.clean_layout(stored, strict=False)
        self.assertEqual(out, {"desktop": {"radio": [0, 0, 6, 12], "events": [6, 0, 6, 24]}})

    def test_effective_fills_every_class(self):
        eff = lv.effective(self.GOOD)
        self.assertEqual(set(eff), set(lv.CLASS_IDS))
        self.assertEqual(eff["desktop"], self.GOOD["desktop"])
        self.assertEqual(eff["tablet"], lv.default_layout("tablet"))
        self.assertEqual(lv.effective("garbage")["desktop"], lv.default_layout("desktop"))


class TestPublicConfig(unittest.TestCase):
    def test_defaults(self):
        c = lv.public_config(None)
        self.assertEqual(c["skin"], "n8")
        self.assertEqual(c["viz"], "fall")
        self.assertTrue(c["visitor_choice"])
        self.assertEqual(c["custom"], [])
        self.assertEqual(set(c["radio"]), {"leds", "heard", "info", "today"})
        self.assertTrue(all(c["radio"].values()))

    def test_admin_values(self):
        c = lv.public_config({"skin": "nixie", "viz": "tgs", "visitor_choice": False, "radio": {"leds": False},
                              "layout": {"portrait": {"radio": [0, 0, 12, 24]}}})
        self.assertEqual((c["skin"], c["viz"], c["visitor_choice"]), ("nixie", "tgs", False))
        self.assertFalse(c["radio"]["leds"])
        self.assertTrue(c["radio"]["today"])
        self.assertEqual(c["custom"], ["portrait"])
        self.assertEqual(c["layout"]["portrait"], {"radio": [0, 0, 12, 24]})

    def test_unknown_design_falls_back(self):
        c = lv.public_config({"skin": "rainbow", "viz": "smeter"})
        self.assertEqual((c["skin"], c["viz"]), ("n8", "fall"))

    def test_meta_is_json_and_a_copy(self):
        m = lv.meta()
        json.dumps(m)
        self.assertEqual((m["cols"], m["rows"]), (12, 24))
        m["presets"]["desktop"][0]["layout"]["radio"][0] = 77
        self.assertNotEqual(lv.PRESETS["desktop"][0]["layout"]["radio"][0], 77)


class TestSetting(unittest.TestCase):
    def test_fields_and_section(self):
        self.assertIn(("live", "🧩 Live view"), SECTIONS)
        f = FIELD_BY_KEY["live.layout"]
        self.assertEqual((f.kind, f.section, f.default), ("liveview", "live", {}))
        self.assertEqual(FIELD_BY_KEY["live.skin"].default, "n8")
        self.assertEqual(len(FIELD_BY_KEY["live.skin"].choices), 7)
        for k in ("leds", "heard", "info", "today"):
            self.assertIn(f"live.radio.{k}", FIELD_BY_KEY)

    def test_validation_gives_a_settings_error(self):
        f = FIELD_BY_KEY["live.layout"]
        self.assertEqual(validate(f, TestCleanLayout.GOOD), TestCleanLayout.GOOD)
        with self.assertRaises(SettingsError):
            validate(f, {"desktop": {"radio": [0, 0, 6, 12], "viz": [0, 0, 3, 3]}})
        with self.assertRaises(SettingsError):
            validate(FIELD_BY_KEY["live.skin"], "rainbow")

    def test_store_roundtrip(self):
        st = SettingsStore(AuthStore(Path(tempfile.mkdtemp()) / "s.db"))
        cfg = {}
        st.seed_and_apply(cfg)
        self.assertEqual(cfg["live"]["layout"], {})
        self.assertEqual(cfg["live"]["skin"], "n8")
        changed = st.update(cfg, {"live.layout": TestCleanLayout.GOOD, "live.skin": "amber", "live.radio.info": False}, "boss")
        self.assertEqual(set(changed), {"live.layout", "live.skin", "live.radio.info"})
        self.assertEqual(cfg["live"]["layout"], TestCleanLayout.GOOD)
        # next start: the database wins
        cfg2 = {}
        st.seed_and_apply(cfg2)
        self.assertEqual(cfg2["live"]["skin"], "amber")
        self.assertFalse(cfg2["live"]["radio"]["info"])
        pub = lv.public_config(cfg2["live"])
        self.assertEqual(pub["layout"]["desktop"], TestCleanLayout.GOOD["desktop"])
        # a broken layout is not stored at all
        with self.assertRaises(SettingsError):
            st.update(cfg, {"live.layout": {"desktop": {"radio": [0, 0, 13, 1]}}, "live.skin": "green"}, "boss")
        self.assertEqual(cfg["live"]["skin"], "amber")

    def test_reset_section(self):
        st = SettingsStore(AuthStore(Path(tempfile.mkdtemp()) / "s.db"))
        cfg = {}
        st.seed_and_apply(cfg)
        st.update(cfg, {"live.layout": TestCleanLayout.GOOD}, "boss")
        st.reset_section(cfg, {}, "live", "boss")
        self.assertEqual(cfg["live"]["layout"], {})


class TestServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from dashboard import server
        cls.server = server
        server.dashboard_config.setdefault("freeradioid", {})["profile_lookup"] = False
        cls.client = TestClient(server.app)

    def test_config_carries_live_view(self):
        j = self.client.get("/api/config").json()
        self.assertEqual(set(j["live"]["layout"]), set(lv.CLASS_IDS))
        self.assertIn(j["live"]["skin"], [s[0] for s in lv.SKINS])
        self.assertEqual(len(j["live_meta"]["blocks"]), len(lv.BLOCKS))
        self.assertIn("desktop", j["live_meta"]["presets"])

    def test_saving_needs_an_admin(self):
        r = self.client.put("/api/admin/settings", json={"changes": {"live.skin": "amber"}}, headers={"X-Dashboard": "1"})
        self.assertIn(r.status_code, (401, 403))

    def test_last_heard_knows_start_duration_and_kind(self):
        st = self.server.state
        saved = (copy.deepcopy(st.last_heard), dict(st.streams), dict(st.repeaters), copy.deepcopy(st.stats))
        recv = self.server.EventReceiver.__new__(self.server.EventReceiver)
        try:
            st.last_heard = []
            st.repeaters[262777] = {"repeater_id": 262777, "callsign": "DB0LV", "status": "connected"}
            t0 = time.time()
            base = {"repeater_id": 262777, "slot": 2, "src_id": 2629777, "dst_id": 262, "stream_id": 1,
                    "call_type": "group", "is_assumed": False, "connection_type": "repeater"}
            asyncio.run(recv.handle_event({"type": "stream_start", "timestamp": t0, "data": dict(base)}))
            u = st.last_heard[0]
            self.assertTrue(u["active"])
            self.assertEqual((u["start"], u["connection_type"]), (t0, "repeater"))
            asyncio.run(recv.handle_event({"type": "stream_end", "timestamp": t0 + 12.34,
                                           "data": {**base, "duration": 12.34, "packets": 200, "end_reason": "terminator"}}))
            u = st.last_heard[0]
            self.assertFalse(u["active"])
            self.assertEqual(u["duration"], 12.3)
            # more stations than before (station list of the live view)
            for i in range(40):
                asyncio.run(recv.handle_event({"type": "stream_start", "timestamp": t0 + i,
                                               "data": {**base, "src_id": 2620000 + i, "slot": 1 + i % 2}}))
            self.assertEqual(len(st.last_heard), self.server.LAST_HEARD_MAX)
            self.assertEqual(self.server.LAST_HEARD_MAX, 30)
        finally:
            st.last_heard, st.streams, st.repeaters, st.stats = saved[0], saved[1], saved[2], saved[3]


class TestStaticFiles(unittest.TestCase):
    ROOT = Path(__file__).resolve().parent.parent / "dashboard" / "static"

    def test_no_template_shows_the_events_anymore(self):
        """1.30.0: the events left all templates – the sorted list of connected stations took their place."""
        for cls, presets in lv.PRESETS.items():
            for p in presets:
                self.assertNotIn("events", p["layout"], f"{cls}/{p['id']}")
        for cls in ("desktop", "tablet", "landscape"):     # where the events were; upright phones keep radio + stations
            self.assertIn("linked", lv.default_layout(cls), cls)
        self.assertIn("events", lv.BLOCK_IDS)            # still there to add by hand

    def test_connected_list_sorted_bridges_repeaters_hotspots_apps(self):
        js = (self.ROOT / "n8-live.js").read_text(encoding="utf-8")
        order = [js.index(f"['{g}', ") for g in ("bridge", "repeater", "hotspot", "app", "other")]
        self.assertEqual(order, sorted(order))
        self.assertIn("function renderLinked()", js)
        self.assertIn("lvLinkedBlk", js)
        css = (self.ROOT / "n8-live.css").read_text(encoding="utf-8")
        for g in ("bridge", "repeater", "hotspot", "app"):
            self.assertIn(f".lk-{g}", css)
        de = (self.ROOT / "i18n-dashboard.js").read_text(encoding="utf-8")
        self.assertIn('"Connected": "Verbunden"', de)

    def test_live_view_fits_the_window_with_footer(self):
        """1.31.0: the grid height leaves room for the footer, so a 1080p browser shows everything without scrolling."""
        js = (self.ROOT / "n8-live.js").read_text(encoding="utf-8")
        self.assertIn("$('siteFooter')", js)
        self.assertIn("document.documentElement.scrollHeight - innerHeight", js)
        css = (self.ROOT / "n8-live.css").read_text(encoding="utf-8")
        self.assertIn("body.lv-on .site-footer", css)

    def test_dashboard_loads_the_live_view(self):
        html = (self.ROOT / "dashboard.html").read_text(encoding="utf-8")
        self.assertIn('/static/n8-live.js', html)
        self.assertIn('/static/n8-live.css', html)
        self.assertIn('id="lvGrid"', html)
        for blk in ("radio", "viz", "stations", "linked", "events", "kpis", "heard", "systems", "log"):
            self.assertIn(f'data-blk="{blk}"', html, blk)
        # the old element ids stay – the existing code fills them
        for el in ("statConnections", "lastHeardTable", "connAll", "repeatersContainer", "openbridgesContainer", "eventsLog"):
            self.assertIn(f'id="{el}"', html, el)
        js = (self.ROOT / "dashboard.js").read_text(encoding="utf-8")         # 1.29: the script lives in dashboard.js
        self.assertIn("{ id: 'liveview', label: '🧩 Live view' }", js)

    def test_every_block_has_css_and_the_skins(self):
        css = (self.ROOT / "n8-live.css").read_text(encoding="utf-8")
        for s in lv.SKINS[1:]:
            self.assertIn(f'.n8r[data-skin="{s[0]}"]', css)
        js = (self.ROOT / "n8-live.js").read_text(encoding="utf-8")
        for v in lv.VIZ:
            self.assertIn(f"'{v[0]}'", js)
        self.assertIn("adminView", js)

    def test_german_words(self):
        de = (self.ROOT / "i18n-dashboard.js").read_text(encoding="utf-8")
        for b in lv.BLOCKS:
            self.assertIn(f'"{b["name"]}":', de, b["name"])
        for c in lv.CLASSES:
            self.assertIn(f'"{c[1]}":', de, c[1])
        for cls, presets in lv.PRESETS.items():
            for p in presets:
                self.assertIn(f'"{p["name"]}":', de, p["name"])
                self.assertIn(f'"{p["note"]}":', de, p["note"])
        for s in lv.SKINS + lv.VIZ:
            self.assertIn(f'"{s[1]}":', de, s[1])
        for _, label in lv.RADIO_PARTS:
            self.assertIn(f'"{label}":', de, label)


if __name__ == "__main__":
    unittest.main()
