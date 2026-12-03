"""Local-only photo library, settings, and TV browser application."""

import hashlib
import json
import logging
import os
import tempfile
import threading
import uuid
import warnings
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

from flask import Flask, jsonify, redirect, request, send_file
from PIL import Image, ImageOps, UnidentifiedImageError
from werkzeug.exceptions import HTTPException

LOG = logging.getLogger(__name__)
DELAYS = (1, 2, 3, 5, 7, 10)
DEFAULTS = {"folder": "", "recursive": True, "delay": 3, "show_path": True}
EXTENSIONS = {".jpg", ".jpeg", ".png"}


class Problem(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def atomic_json(path, value):
    """Never leave a partially written settings file after a crash."""
    name = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         delete=False) as handle:
            name = handle.name
            json.dump(value, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(name, path)
    finally:
        if name and os.path.exists(name):
            os.unlink(name)


class PhotoService:
    def __init__(self, config):
        # Do not resolve the root itself on each request: its configured identity
        # must not silently change if the mount is replaced with a symlink.
        self.root = Path(config["PHOTO_ROOT"]).absolute().resolve()
        self.display_root = config["PHOTO_DISPLAY_ROOT"].rstrip("/\\")
        self.data = Path(config["DATA_DIR"])
        self.cache = Path(config["CACHE_DIR"])
        self.cache_limit = int(config["CACHE_LIMIT_MB"]) * 1024 * 1024
        if self.cache_limit < 1024 * 1024:
            raise ValueError("CACHE_LIMIT_MB must be at least 1")
        self.data.mkdir(parents=True, exist_ok=True)
        self.cache.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.image_lock = threading.Lock()
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="photo-scan")
        self.settings_path = self.data / "settings.json"
        self.settings = dict(DEFAULTS, revision=uuid.uuid4().hex)
        if self.settings_path.exists():
            # Fail visibly instead of silently discarding damaged persistent data.
            stored = json.loads(self.settings_path.read_text(encoding="utf-8"))
            self.settings.update(self.validate_settings(stored, check_folder=False))
            self.settings["revision"] = stored.get("revision", uuid.uuid4().hex)
        self.library = {"generation": "", "scanning": False, "error": None,
                        "warning": None, "items": [], "lookup": {}}
        self.refresh()

    def close(self):
        self.executor.shutdown(wait=True, cancel_futures=True)

    def resolve(self, relative):
        if not isinstance(relative, str) or "\\" in relative or "\x00" in relative:
            raise Problem("Ungültiger Ordnerpfad.")
        logical = PurePosixPath(relative)
        if logical.is_absolute() or ".." in logical.parts or ":" in relative:
            raise Problem("Der Pfad muss innerhalb des Bilderordners liegen.", 403)
        path = (self.root / relative).resolve()
        if not path.is_relative_to(self.root):
            raise Problem("Zugriff außerhalb des Bilderordners ist nicht erlaubt.", 403)
        return path

    def require_directory(self, relative):
        path = self.resolve(relative)
        try:
            if not self.root.is_dir() or not path.is_dir():
                raise Problem("Bilderordner nicht erreichbar. NAS-Freigabe prüfen.", 503)
            # is_dir alone is insufficient for a directory without read permission.
            with os.scandir(path):
                pass
        except OSError as exc:
            raise Problem("Bilderordner nicht lesbar. NAS-Verbindung und Rechte prüfen.", 503) from exc
        return path

    def validate_settings(self, value, check_folder=True):
        if not isinstance(value, dict):
            raise Problem("Einstellungen müssen ein JSON-Objekt sein.")
        if set(value) - (set(DEFAULTS) | {"revision"}):
            raise Problem("Unbekannte Einstellung.")
        if not set(DEFAULTS).issubset(value):
            raise Problem("Ordner, Unterordner, Anzeigedauer und Pfadanzeige sind erforderlich.")
        self.resolve(value["folder"])
        if type(value["delay"]) is not int or value["delay"] not in DELAYS:
            raise Problem("Anzeigedauer muss 1, 2, 3, 5, 7 oder 10 Sekunden sein.")
        if type(value["recursive"]) is not bool or type(value["show_path"]) is not bool:
            raise Problem("Schalter müssen wahr oder falsch sein.")
        if check_folder:
            self.require_directory(value["folder"])
        return {key: value[key] for key in DEFAULTS}

    def get_settings(self):
        with self.lock:
            return dict(self.settings)

    def save_settings(self, value):
        clean = self.validate_settings(value)
        with self.lock:
            if value.get("revision") != self.settings["revision"]:
                raise Problem("Die Einstellungen wurden inzwischen geändert. Bitte neu laden.", 409)
            rescan = any(clean[key] != self.settings[key] for key in ("folder", "recursive"))
            new_settings = dict(clean, revision=uuid.uuid4().hex)
            atomic_json(self.settings_path, new_settings)
            self.settings = new_settings
            if rescan:
                self.refresh()
            return dict(new_settings)

    def display_path(self, relative):
        return self.display_root + ("/" + relative if relative else "")

    def folders(self, relative):
        path = self.require_directory(relative)
        folders = []
        try:
            for child in path.iterdir():
                if child.is_symlink():
                    continue
                if child.is_dir():
                    rel = child.relative_to(self.root).as_posix()
                    self.resolve(rel)
                    folders.append({"name": child.name, "path": rel})
        except OSError as exc:
            raise Problem("Ordnerliste nicht erreichbar. NAS-Verbindung prüfen.", 503) from exc
        return {"path": relative, "display_path": self.display_path(relative),
                "parent": str(PurePosixPath(relative).parent) if relative else None,
                "folders": sorted(folders, key=lambda x: x["name"].casefold())}

    def refresh(self):
        with self.lock:
            generation = uuid.uuid4().hex
            settings = dict(self.settings)
            self.library = {"generation": generation, "scanning": True, "error": None,
                            "warning": None, "items": [], "lookup": {}}
            self.executor.submit(self._scan, generation, settings)
            return generation

    def _scan(self, generation, settings):
        items = []
        skipped = []
        error = None

        def on_error(exc):
            skipped.append(str(exc))

        try:
            selected = self.require_directory(settings["folder"])
            for current, directories, filenames in os.walk(selected, followlinks=False, onerror=on_error):
                with self.lock:
                    if generation != self.library["generation"]:
                        return  # A newer selection superseded this scan.
                directories[:] = sorted(d for d in directories if not (Path(current) / d).is_symlink())
                for filename in sorted(filenames):
                    path = Path(current) / filename
                    if path.suffix.lower() not in EXTENSIONS or path.is_symlink():
                        continue
                    try:
                        relative = path.relative_to(self.root).as_posix()
                        self.resolve(relative)
                        stat = path.stat()
                        photo_id = hashlib.sha256(relative.encode("utf-8")).hexdigest()
                        version = hashlib.sha256(f"{stat.st_mtime_ns}:{stat.st_size}".encode()).hexdigest()[:16]
                        items.append({"id": photo_id, "path": self.display_path(relative),
                                      "url": f"/api/images/{photo_id}?v={version}", "relative": relative})
                    except (OSError, Problem):
                        skipped.append(filename)
                if not settings["recursive"]:
                    break
        except (Problem, OSError) as exc:
            error = str(exc)
        warning = "Einige Dateien oder Unterordner konnten nicht gelesen werden." if skipped else None
        with self.lock:
            if generation == self.library["generation"]:
                self.library.update(scanning=False, error=error, warning=warning, items=items,
                                    lookup={item["id"]: item["relative"] for item in items})
        LOG.info("Photo scan finished: %d images; error=%s; skipped=%d", len(items), bool(error), len(skipped))

    def library_page(self, offset, limit, generation=None):
        with self.lock:
            library = self.library
            if generation and generation != library["generation"]:
                raise Problem("Die Bildauswahl wurde geändert. Liste neu laden.", 409)
            return {"generation": library["generation"], "scanning": library["scanning"],
                    "error": library["error"], "warning": library["warning"],
                    "total": len(library["items"]), "offset": offset,
                    "items": [{key: item[key] for key in ("id", "path", "url")}
                              for item in library["items"][offset:offset + limit]]}

    def status(self):
        with self.lock:
            return {"settings": dict(self.settings), "library": {
                key: self.library[key] for key in ("generation", "scanning", "error", "warning")
            }, "total": len(self.library["items"]), "display_root": self.display_root}

    def image(self, photo_id):
        with self.lock:
            relative = self.library["lookup"].get(photo_id)
        if relative is None:
            raise Problem("Bild nicht in der aktuellen Auswahl. Bitte aktualisieren.", 404)
        path = self.resolve(relative)
        if path.is_symlink():
            raise Problem("Verknüpfungen werden nicht geöffnet.", 403)
        try:
            stat = path.stat()  # Revalidate originals even on a cache hit.
            key = hashlib.sha256(f"v1:{relative}:{stat.st_mtime_ns}:{stat.st_size}".encode("utf-8")).hexdigest()
            cached = self.cache / (key + ".jpg")
            # Serialize conversions to bound Pi RAM use and avoid duplicate writes.
            with self.image_lock:
                if not cached.exists():
                    with warnings.catch_warnings():
                        warnings.simplefilter("error", Image.DecompressionBombWarning)
                        with Image.open(path) as source:
                            source.thumbnail((1920, 1920), Image.Resampling.LANCZOS)
                            image = ImageOps.exif_transpose(source)
                            image.thumbnail((1920, 1080), Image.Resampling.LANCZOS)
                            rgba = image.convert("RGBA")
                            output = Image.new("RGB", rgba.size, "black")
                            output.paste(rgba, mask=rgba.getchannel("A"))
                            temp = self.cache / (key + ".tmp")
                            try:
                                output.save(temp, format="JPEG", quality=88, optimize=True)
                                os.replace(temp, cached)
                            finally:
                                temp.unlink(missing_ok=True)
                    self.prune_cache(cached)
                os.utime(cached, None)
                # Open under the lock: LRU eviction cannot race send_file opening.
                return cached.open("rb"), key
        except (UnidentifiedImageError, Image.DecompressionBombError,
                Image.DecompressionBombWarning, ValueError) as exc:
            raise Problem("Bildformat beschädigt oder Bild zu groß. Datei wird übersprungen.", 422) from exc
        except OSError as exc:
            raise Problem("Bild nicht lesbar. NAS-Verbindung, Datei und Cache prüfen.", 503) from exc

    def prune_cache(self, keep):
        files = [(path, path.stat()) for path in self.cache.glob("*.jpg")]
        size = sum(stat.st_size for _, stat in files)
        for path, stat in sorted(files, key=lambda pair: pair[1].st_mtime_ns):
            if size <= self.cache_limit:
                break
            if path != keep:
                path.unlink(missing_ok=True)
                size -= stat.st_size


def create_app(overrides=None):
    app = Flask(__name__, static_folder="static", template_folder="templates")
    app.config.from_mapping(
        PHOTO_ROOT=os.environ.get("PHOTO_ROOT", "/photos"),
        PHOTO_DISPLAY_ROOT=os.environ.get("PHOTO_DISPLAY_ROOT", "FRITZ.NAS"),
        DATA_DIR=os.environ.get("DATA_DIR", "/data"),
        CACHE_DIR=os.environ.get("CACHE_DIR", "/cache"),
        CACHE_LIMIT_MB=os.environ.get("CACHE_LIMIT_MB", "1024"),
        MAX_CONTENT_LENGTH=16 * 1024,
    )
    if overrides:
        app.config.update(overrides)
    service = PhotoService(app.config)
    app.extensions["photos"] = service

    @app.before_request
    def same_origin_writes():
        if request.method in ("PUT", "POST", "DELETE", "PATCH"):
            origin = request.headers.get("Origin")
            if origin and urlsplit(origin).netloc != request.host:
                raise Problem("Änderungen sind nur von derselben Website erlaubt.", 403)
            if not request.is_json:
                raise Problem("Content-Type application/json ist erforderlich.", 415)

    @app.after_request
    def headers(response):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "same-origin"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
            "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        )
        if request.path.startswith("/api/") or request.path in ("/settings", "/slideshow", "/health"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.errorhandler(Problem)
    def problem(exc):
        return jsonify(error=str(exc)), exc.status

    @app.errorhandler(HTTPException)
    def http_error(exc):
        return jsonify(error=exc.description), exc.code

    @app.errorhandler(OSError)
    def storage_error(exc):
        LOG.exception("Storage operation failed")
        return jsonify(error="Speicher nicht verfügbar. NAS, Datenvolume und Schreibrechte prüfen."), 503

    @app.get("/")
    def index():
        return redirect("/slideshow")

    @app.get("/slideshow")
    @app.get("/settings")
    def page():
        from flask import render_template
        return render_template("slideshow.html" if request.path == "/slideshow" else "settings.html")

    @app.get("/health")
    def health():
        # A missing NAS must not make settings/recovery inaccessible or restart-loop.
        return jsonify(status="ok")

    @app.get("/api/status")
    def status():
        return jsonify(service.status())

    @app.get("/api/settings")
    def settings_get():
        return jsonify(service.get_settings())

    @app.put("/api/settings")
    def settings_put():
        return jsonify(service.save_settings(request.get_json()))

    @app.get("/api/folders")
    def folders():
        return jsonify(service.folders(request.args.get("path", "")))

    @app.get("/api/library")
    def library():
        try:
            offset = int(request.args.get("offset", "0"))
            limit = int(request.args.get("limit", "500"))
        except ValueError as exc:
            raise Problem("Ungültige Seitengröße.") from exc
        if offset < 0 or not 1 <= limit <= 500:
            raise Problem("Offset muss positiv und Limit zwischen 1 und 500 sein.")
        return jsonify(service.library_page(offset, limit, request.args.get("generation")))

    @app.post("/api/library/refresh")
    def refresh():
        with service.lock:
            if service.library["scanning"]:
                return jsonify(generation=service.library["generation"]), 202
            return jsonify(generation=service.refresh()), 202

    @app.get("/api/images/<photo_id>")
    def image(photo_id):
        handle, key = service.image(photo_id)
        response = send_file(handle, mimetype="image/jpeg", download_name="photo.jpg",
                             etag=key, conditional=True, max_age=0)
        response.call_on_close(handle.close)
        return response

    return app
