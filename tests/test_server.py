import io
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from server import create_app


class SlideshowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name)
        self.photos = self.base / "photos"
        self.photos.mkdir()
        (self.photos / "Urlaub ä").mkdir()
        self.make_image("first.JPG", (80, 40), "red")
        self.make_image("Urlaub ä/second.png", (30, 60), "blue")
        (self.photos / "ignored.txt").write_text("no image")
        self.config = dict(TESTING=True, PHOTO_ROOT=self.photos,
                           PHOTO_DISPLAY_ROOT="//fritz.box/FRITZ.NAS/SSD/Bilder",
                           DATA_DIR=self.base / "data", CACHE_DIR=self.base / "cache",
                           CACHE_LIMIT_MB=1)
        self.app = create_app(self.config)
        self.service = self.app.extensions["photos"]
        self.client = self.app.test_client()
        self.wait_scan()

    def tearDown(self):
        self.service.close()
        self.temp.cleanup()

    def make_image(self, name, size=(20, 20), color="green", **kwargs):
        Image.new("RGB", size, color).save(self.photos / name, **kwargs)

    def wait_scan(self):
        deadline = time.monotonic() + 5
        while self.service.status()["library"]["scanning"]:
            if time.monotonic() > deadline:
                self.fail("scan did not finish")
            time.sleep(.005)

    def settings(self, **changes):
        value = self.client.get("/api/settings").json
        value.update(changes)
        return value

    def save(self, **changes):
        return self.client.put("/api/settings", json=self.settings(**changes))

    def items(self):
        return self.client.get("/api/library").json["items"]

    def test_browser_pages_are_local_and_health_is_available(self):
        for route in ("/slideshow", "/settings", "/static/slideshow.js", "/health"):
            response = self.client.get(route)
            self.assertEqual(response.status_code, 200)
            self.assertIn("default-src 'self'", response.headers["Content-Security-Policy"])
            response.close()
        self.assertEqual(self.client.get("/").status_code, 302)
        self.assertTrue(self.settings()["show_path"])

    def test_recursive_listing_unicode_and_pagination(self):
        first = self.client.get("/api/library?limit=1").json
        second = self.client.get(f"/api/library?limit=1&offset=1&generation={first['generation']}").json
        self.assertEqual(first["total"], 2)
        self.assertNotEqual(first["items"][0]["id"], second["items"][0]["id"])
        self.assertTrue(any("Urlaub ä" in item["path"] for item in self.items()))
        folders = self.client.get("/api/folders").json
        self.assertEqual(folders["folders"][0]["path"], "Urlaub ä")
        self.assertIsNone(folders["parent"])

    def test_settings_persist_and_change_folder_and_recursion(self):
        self.assertEqual(self.save(delay=7, show_path=False, recursive=False).status_code, 200)
        self.wait_scan()
        self.assertEqual(len(self.items()), 1)
        self.assertEqual(self.save(folder="Urlaub ä").status_code, 200)
        self.wait_scan()
        self.assertIn("second.png", self.items()[0]["path"])
        self.assertNotIn("/photos", self.items()[0]["path"])
        another = create_app(self.config)
        try:
            stored = another.test_client().get("/api/settings").json
            self.assertEqual(stored["folder"], "Urlaub ä")
            self.assertFalse(stored["show_path"])
            self.assertEqual(stored["delay"], 7)
        finally:
            another.extensions["photos"].close()

    def test_delay_and_overlay_do_not_rescan(self):
        generation = self.service.status()["library"]["generation"]
        self.save(delay=10, show_path=False)
        self.assertEqual(generation, self.service.status()["library"]["generation"])

    def test_validation_does_not_change_persisted_state(self):
        before = self.settings()
        invalid = [{"delay": True}, {"delay": 0}, {"delay": 11}, {"recursive": "yes"},
                   {"show_path": 1}, {"folder": "../outside"}, {"folder": "/etc"},
                   {"folder": "C:/Windows"}, {"folder": "..\\outside"}, {"unknown": True}]
        for change in invalid:
            with self.subTest(change=change):
                self.assertIn(self.save(**change).status_code, (400, 403))
                self.assertEqual(self.settings(), before)
        self.assertEqual(self.client.put("/api/settings", json=[]).status_code, 400)
        self.assertEqual(self.client.get("/api/library?limit=999").status_code, 400)

    def test_stale_settings_and_playlist_snapshots_are_rejected(self):
        old = self.settings()
        generation = self.service.status()["library"]["generation"]
        self.save(folder="Urlaub ä")
        self.wait_scan()
        self.assertEqual(self.client.put("/api/settings", json=old).status_code, 409)
        self.assertEqual(self.client.get(f"/api/library?generation={generation}").status_code, 409)

    def test_cross_origin_and_non_json_writes_are_rejected(self):
        response = self.client.put("/api/settings", json=self.settings(), headers={"Origin": "http://other-site.test"})
        self.assertEqual(response.status_code, 403)
        self.assertEqual(self.client.post("/api/library/refresh", data="{}").status_code, 415)
        self.assertEqual(self.client.put("/api/settings", json=self.settings(), headers={"Origin": "http://localhost"}).status_code, 200)

    def test_atomic_save_failure_preserves_previous_settings(self):
        self.save(delay=5)
        before = self.settings()
        with patch("server.os.replace", side_effect=OSError("disk full")):
            with self.assertLogs("server", level="ERROR"):
                self.assertEqual(self.save(delay=10).status_code, 503)
        self.assertEqual(self.settings(), before)
        self.assertEqual(json.loads(self.service.settings_path.read_text())["delay"], 5)

    def test_display_copy_orientation_size_and_original_unchanged(self):
        exif = Image.Exif()
        exif[274] = 6
        self.make_image("rotate.jpg", (4000, 2000), "yellow", exif=exif)
        original = (self.photos / "rotate.jpg").read_bytes()
        self.service.refresh()
        self.wait_scan()
        item = next(item for item in self.items() if "rotate" in item["path"])
        response = self.client.get(item["url"])
        with Image.open(io.BytesIO(response.data)) as image:
            self.assertEqual(image.size, (540, 1080))
            self.assertEqual(image.mode, "RGB")
        response.close()
        self.assertEqual((self.photos / "rotate.jpg").read_bytes(), original)

    def test_transparent_png_is_flattened_on_black(self):
        Image.new("RGBA", (10, 10), (255, 0, 0, 0)).save(self.photos / "transparent.png")
        self.service.refresh()
        self.wait_scan()
        item = next(item for item in self.items() if "transparent" in item["path"])
        response = self.client.get(item["url"])
        with Image.open(io.BytesIO(response.data)) as image:
            self.assertEqual(image.getpixel((0, 0)), (0, 0, 0))
        response.close()

    def test_cache_hit_and_modified_original_invalidation(self):
        item = next(item for item in self.items() if "first" in item["path"])
        response = self.client.get(item["url"])
        old_etag = response.headers["ETag"]
        response.close()
        self.assertEqual(len(list(self.service.cache.glob("*.jpg"))), 1)
        self.client.get(item["url"]).close()
        self.assertEqual(len(list(self.service.cache.glob("*.jpg"))), 1)
        self.make_image("first.JPG", (90, 40), "purple")
        response = self.client.get(item["url"])
        self.assertNotEqual(response.headers["ETag"], old_etag)
        response.close()

    def test_corrupt_deleted_unknown_and_unavailable_sources(self):
        (self.photos / "broken.jpg").write_bytes(b"not a jpeg")
        self.service.refresh()
        self.wait_scan()
        broken = next(item for item in self.items() if "broken" in item["path"])
        self.assertEqual(self.client.get(broken["url"]).status_code, 422)
        self.assertEqual(self.client.get("/api/images/unknown").status_code, 404)
        item = next(item for item in self.items() if "first" in item["path"])
        self.client.get(item["url"]).close()
        (self.photos / "first.JPG").unlink()
        self.assertEqual(self.client.get(item["url"]).status_code, 503)
        self.save(folder="Urlaub ä")
        self.wait_scan()
        (self.photos / "Urlaub ä" / "second.png").unlink()
        (self.photos / "Urlaub ä").rmdir()
        self.service.refresh()
        self.wait_scan()
        self.assertIsNotNone(self.service.status()["library"]["error"])
        self.assertEqual(self.client.get("/health").status_code, 200)
        self.assertEqual(self.client.get("/api/settings").status_code, 200)
        self.assertEqual(self.client.get("/api/folders").status_code, 200)

    def test_empty_folder_and_removed_selection_recovery(self):
        (self.photos / "empty").mkdir()
        self.save(folder="empty")
        self.wait_scan()
        self.assertEqual(self.items(), [])
        (self.photos / "empty").rmdir()
        self.assertEqual(self.save(folder="").status_code, 200)
        self.wait_scan()
        self.assertEqual(len(self.items()), 2)

    def test_symlink_cannot_escape_source_even_after_scan(self):
        outside = self.base / "outside"
        outside.mkdir()
        Image.new("RGB", (5, 5)).save(outside / "private.jpg")
        try:
            (self.photos / "escape").symlink_to(outside, target_is_directory=True)
        except OSError:
            self.skipTest("Creating symlinks is not permitted on this host")
        self.assertEqual(self.client.get("/api/folders?path=escape").status_code, 403)
        self.assertNotIn("escape", [f["path"] for f in self.client.get("/api/folders").json["folders"]])
        item = next(item for item in self.items() if "first" in item["path"])
        (self.photos / "first.JPG").unlink()
        (self.photos / "first.JPG").symlink_to(outside / "private.jpg")
        self.assertEqual(self.client.get(item["url"]).status_code, 403)

    def test_cache_evicts_oldest_files(self):
        old = self.service.cache / "old.jpg"
        recent = self.service.cache / "recent.jpg"
        old.write_bytes(b"a" * 700000)
        recent.write_bytes(b"b" * 700000)
        os.utime(old, (10, 10))
        self.service.prune_cache(recent)
        self.assertFalse(old.exists())
        self.assertTrue(recent.exists())


if __name__ == "__main__":
    unittest.main()
