"""Lifecycle bridge called by Android's foreground service."""
from threading import Lock, Thread
from pathlib import Path
import tempfile

import room_server as server


_lock = Lock()
_http = None
_worker = None


def start(data_dir, web_dir, routes=""):
    global _http, _worker
    with _lock:
        if _http is not None:
            return _http.room_code
        server.WEB_ROOT = Path(web_dir)
        http = server.create_server(data_dir)
        http.hotspot_routes = server.hotspot_routes(routes)
        worker = Thread(target=http.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True)
        worker.start()
        _http, _worker = http, worker
        return _http.room_code


def set_hotspot_routes(routes):
    with _lock:
        if _http is not None:
            _http.hotspot_routes = server.hotspot_routes(routes)


def stop():
    global _http, _worker
    with _lock:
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
