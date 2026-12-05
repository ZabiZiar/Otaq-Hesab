"""Lifecycle bridge called by Android's foreground service."""
from threading import Lock, Thread
from pathlib import Path
import tempfile

import room_server as server
from discovery import Discovery


_lock = Lock()
_http = None
_worker = None
_discovery = None


def start(data_dir, web_dir, routes=""):
    global _http, _worker, _discovery
    with _lock:
        if _http is not None:
            return _http.room_code
        server.WEB_ROOT = Path(web_dir)
        http = server.create_server(data_dir)
        http.hotspot_routes = server.hotspot_routes(routes)
        worker = Thread(target=http.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True)
        worker.start()
        _http, _worker = http, worker
        try:
            _discovery = Discovery(http)
        except OSError:
            pass  # Wi-Fi gateway discovery still works.
        return _http.room_code


def set_hotspot_routes(routes):
    with _lock:
        if _http is not None:
            _http.hotspot_routes = server.hotspot_routes(routes)


def stop():
    global _http, _worker, _discovery
    with _lock:
        if _discovery is not None:
            _discovery.close()
            _discovery = None
        if _http is not None:
            _http.shutdown()
            _http.server_close()
            _worker.join()
            _http, _worker = None, None


def backup(data_dir, output_dir):
    with _lock:
        source = Path(data_dir) / "otaq-hesab.sqlite3"
        if not source.is_file():
            raise ValueError("Database does not exist")
        with tempfile.NamedTemporaryFile(dir=output_dir, suffix=".sqlite3", delete=False) as output:
            target = Path(output.name)
        try:
            with server.database(source) as source_db, server.database(target) as target_db:
                source_db.backup(target_db)
        except Exception:
            target.unlink(missing_ok=True)
            raise
        return str(target)


def restore(data_dir, incoming):
    """Import a known room backup into an unused local account database."""
    from contextlib import closing
    from sqlite3 import connect

    destination = Path(data_dir)
    source = Path(incoming).resolve()
    with _lock:
        if _http is not None:
            raise ValueError("Stop the host service before import")
        destination.mkdir(parents=True, exist_ok=True)
        existing = destination / "otaq-hesab.sqlite3"
        if existing.exists():
            with server.database(existing) as current:
                if current.execute("SELECT 1 FROM members LIMIT 1").fetchone():
                    raise ValueError("Import is available only before adding room members")
        with tempfile.NamedTemporaryFile(dir=destination, suffix=".sqlite3", delete=False) as temporary:
            staged = Path(temporary.name)
        try:
            with closing(connect(source.as_uri() + "?mode=ro", uri=True)) as original:
                original.execute("PRAGMA trusted_schema=OFF")
                objects = original.execute("SELECT name, type FROM sqlite_master").fetchall()
                if (not {"members", "expenses", "shares", "payments"}.issubset(
                        name for name, kind in objects if kind == "table")
                        or any(kind in ("view", "trigger") for _, kind in objects)
                        or original.execute("PRAGMA quick_check").fetchone() != ("ok",)
                        or original.execute("PRAGMA foreign_key_check").fetchone()):
                    raise ValueError("This file is not an intact Otaq Hesab backup")
                with closing(connect(staged)) as copy:
                    original.backup(copy)
                    # Sessions belong to the previous installation and must be renewed.
                    if ("member_sessions", "table") in objects:
                        copy.execute("DELETE FROM member_sessions")
                    copy.commit()
                    copy.execute("PRAGMA journal_mode=DELETE")
            if existing.exists():
                with closing(connect(existing)) as unused:
                    unused.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                    unused.execute("PRAGMA journal_mode=DELETE")
            staged.replace(existing)
        finally:
            staged.unlink(missing_ok=True)
