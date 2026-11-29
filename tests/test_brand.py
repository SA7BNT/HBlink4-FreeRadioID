"""1.21: the site-icon set and the default logo come from the N8schicht logo set."""
import unittest
from pathlib import Path

STATIC = Path(__file__).resolve().parent.parent / "dashboard" / "static"


class TestBrand(unittest.TestCase):
    def test_icon_files(self):
        for sid in ("hblink4", "aprs"):
            d = STATIC / "n8logos" / "icons" / sid
            for f in ("favicon-16.png", "favicon-32.png", "favicon.ico", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "site.webmanifest"):
                self.assertTrue((d / f).is_file(), f"{sid}/{f}")

    def test_pages_link_the_set(self):
        for page, sid in (("dashboard.html", "hblink4"), ("aprs.html", "aprs")):
            h = (STATIC / page).read_text()
            self.assertIn(f"/static/n8logos/icons/{sid}/apple-touch-icon.png", h)
            self.assertIn('rel="manifest"', h)
            self.assertNotIn("n8schicht-icon.svg", h)

    def test_favicon_route_and_default_logo(self):
        from fastapi.testclient import TestClient
        from dashboard import server
        c = TestClient(server.app)
        r = c.get("/favicon.ico")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["content-type"], "image/x-icon")
        self.assertEqual(c.get("/static/n8logos/icons/hblink4/icon-192.png").status_code, 200)


if __name__ == "__main__":
    unittest.main()
