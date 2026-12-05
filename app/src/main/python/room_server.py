"""Local Wi-Fi room ledger. Run with Python 3.9 or later."""
import argparse
import csv
import hashlib
import hmac
import io
import ipaddress
import json
import mimetypes
import re
import secrets
import socket
from socketserver import TCPServer
from threading import BoundedSemaphore, Condition
import sqlite3
from contextlib import contextmanager
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import ledger
import accounts
from ledger import UserError

ROOT = Path(__file__).resolve().parent
WEB_ROOT = ROOT / "web"
PORT = 8787
PRIVATE_IPV4 = tuple(map(ipaddress.IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
SYNC_WAIT = 18
CATEGORIES = ("food", "groceries", "rent", "utilities", "cleaning", "other")
CATEGORY_LABELS = dict(zip(CATEGORIES, ("خواړه", "د کور سودا", "کرایه", "بلونه", "پاکوالی", "نور")))
STATIC = {"/": "index.html", "/app.css": "app.css", "/app.js": "app.js", "/room.js": "room.js", "/details.js": "details.js", "/logo.svg": "logo.svg"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount > 0),
    payer INTEGER NOT NULL REFERENCES members, category TEXT NOT NULL, day TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shares (
    expense INTEGER NOT NULL REFERENCES expenses ON DELETE CASCADE,
    member INTEGER NOT NULL REFERENCES members, amount INTEGER NOT NULL CHECK(amount >= 0),
    PRIMARY KEY (expense, member)
);
CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY, sender INTEGER NOT NULL REFERENCES members,
    receiver INTEGER NOT NULL REFERENCES members, amount INTEGER NOT NULL CHECK(amount > 0),
    day TEXT NOT NULL, month TEXT NOT NULL, CHECK (sender <> receiver)
);
CREATE TABLE IF NOT EXISTS room_identity (
    id INTEGER PRIMARY KEY CHECK(id = 1), token TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS write_receipts (
    operation TEXT PRIMARY KEY, digest TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS expenses_day ON expenses(day, id);
CREATE INDEX IF NOT EXISTS payments_month ON payments(month, day, id);
"""


@contextmanager
def database(path):
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    try:
        with db:
            yield db
    finally:
        db.close()


def required_text(value, maximum):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= maximum:
        raise UserError("مهرباني وکړئ سم نوم یا لنډ عنوان ولیکئ.")
    return " ".join(value.split())


def amount_value(value):
    if type(value) is not int or not 1 <= value <= 100_000_000:
        raise UserError("د پیسو اندازه د ۰٫۰۱ او ۱٬۰۰۰٬۰۰۰ افغانیو ترمنځ ولیکئ.")
    return value


def day_value(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value, re.ASCII):
        raise UserError("سمه نېټه وټاکئ.")
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        raise UserError("سمه نېټه وټاکئ.") from None


def member_id(value):
    if type(value) is not int or not 1 <= value <= 2**53 - 1:
        raise UserError("یو ثبت شوی ملګری وټاکئ.")
    return value


def valid_month(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", value)


def load_state(db):
    members = [dict(row) for row in db.execute("SELECT id, name, active, photo, (pin IS NOT NULL) AS enrolled, (invite IS NOT NULL) AS invited FROM members ORDER BY active DESC, id")]
    expenses = [dict(row) for row in db.execute("SELECT * FROM expenses ORDER BY day DESC, id DESC")]
    shares = {}
    for row in db.execute("SELECT * FROM shares ORDER BY member"):
        shares.setdefault(row["expense"], []).append({"member": row["member"], "amount": row["amount"]})
    for expense in expenses:
        expense["shares"] = shares.get(expense["id"], [])
    payments = [dict(row) for row in db.execute("SELECT * FROM payments ORDER BY day DESC, id DESC")]
    return {"members": members, "expenses": expenses, "payments": payments, **ledger.load(db)}


def participant_ids(data):
    selected = data.get("participants")
    if not isinstance(selected, list) or not 1 <= len(selected) <= 50:
        raise UserError("لږ تر لږه یو ملګری په وېش کې شامل کړئ.")
    return sorted({member_id(item) for item in selected})


def store_expense(db, data, existing=None):
    title = required_text(data.get("title"), 100)
    amount = amount_value(data.get("amount"))
    payer = member_id(data.get("payer"))
    category = data.get("category")
    if category not in CATEGORIES:
        raise UserError("د لګښت ډول وټاکئ.")
    day = day_value(data.get("day"))
    stamp = ledger.stamp_value(data["stamp"]) if data.get("stamp") else None
    if stamp and stamp[:10] != day:
        raise UserError("د لګښت نېټه او وخت یو شان کړئ.")
    participants = participant_ids(data)
    quantity, unit = accounts.measurement(data)
    if existing is None:
        expense = db.execute(
            "INSERT INTO expenses(title, amount, payer, category, day, stamp, quantity, unit) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
            (title, amount, payer, category, day, stamp, quantity, unit),
        ).lastrowid
    else:
        cursor = db.execute(
            "UPDATE expenses SET title=?, amount=?, payer=?, category=?, day=?, stamp=?, quantity=?, unit=? WHERE id=?",
            (title, amount, payer, category, day, stamp, quantity, unit, existing),
        )
        if not cursor.rowcount:
            raise UserError("دغه لګښت نور په حساب کې نشته.")
        expense = existing
        db.execute("DELETE FROM shares WHERE expense=?", (expense,))
    db.executemany(
        "INSERT INTO shares(expense, member, amount) VALUES(?, ?, ?)",
        [(expense, member, share) for member, share in ledger.equal_shares(amount, participants)],
    )


def safe_csv(value):
    if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@")):
        return "'" + value
    return value


def export_csv(state, month):
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    names = {member["id"]: member["name"] for member in state["members"]}
    writer.writerow(["ډول", "نېټه", "عنوان", "ورکوونکی", "اندازه (AFN)", "برخه اخیستونکي / اخیستونکی"])
    for expense in state["expenses"]:
        if expense["day"].startswith(month):
            shares = " | ".join(f"{names[share['member']]} {share['amount'] / 100:.2f}" for share in expense["shares"])
            writer.writerow(["لګښت", expense["day"], safe_csv(expense["title"]), safe_csv(names[expense["payer"]]), f"{expense['amount'] / 100:.2f}", safe_csv(shares)])
    for payment in state["payments"]:
        if payment["month"] == month:
            writer.writerow(["تصفیه", payment["day"], "", safe_csv(names[payment["sender"]]), f"{payment['amount'] / 100:.2f}", safe_csv(names[payment["receiver"]])])
    month_bills = {bill["id"]: bill for bill in state["bills"] if bill["stamp"].startswith(month)}
    for bill in month_bills.values():
        shares = " | ".join(f"{names[share['member']]} {share['amount'] / 100:.2f}" for share in bill["shares"])
        writer.writerow(["د دوکان بل", bill["stamp"], safe_csv(bill["title"]), safe_csv(bill["vendor"]), f"{bill['amount'] / 100:.2f}", safe_csv(shares)])
    for payment in state["vendorPayments"]:
        amount = sum(item["amount"] for item in payment["allocations"] if item["bill"] in month_bills)
        if amount:
            writer.writerow(["دوکان ته ورکړه", payment["day"], safe_csv(payment["vendor"]), safe_csv(names[payment["payer"]]), f"{amount / 100:.2f}", ""])
    for absence in state["absences"]:
        if absence["departed"].startswith(month) or (absence["returned"] or "").startswith(month):
            writer.writerow(["تګ او راتګ", absence["departed"], safe_csv(names[absence["member"]]), "", "", absence["returned"] or ""])
    return output.getvalue().encode("utf-8-sig")


def hotspot_routes(routes):
    """Parse the host app's list of hotspot addresses and subnet lengths."""
    adapters = {}
    for value in routes.splitlines():
        try:
            adapter = ipaddress.IPv4Interface(value)
        except ValueError:
            continue
        if any(adapter.network.subnet_of(private) for private in PRIVATE_IPV4):
            adapters[str(adapter.ip)] = adapter.network
    return adapters


def hotspot_peer(routes, destination, source):
    allowed = routes.get(destination)
    return allowed is not None and source != destination and ipaddress.IPv4Address(source) in allowed


class RoomHTTPServer(ThreadingHTTPServer):
    def __init__(self, address, handler):
        self.hotspot_routes = {}
        self.auto_token = secrets.token_urlsafe(32)
        self.sync = Condition()
        self.epoch = secrets.token_hex(8)
        self.revision = 0
        self.login_attempts = {}
        self.watch_slots = BoundedSemaphore(24)
        super().__init__(address, handler)

    @property
    def version(self):
        return f"{self.epoch}-{self.revision}"

    def current_state(self, since):
        with self.sync:
            if since == self.version:
                if not self.watch_slots.acquire(blocking=False):
                    return None
                try:
                    changed = self.sync.wait_for(lambda: self.version != since, timeout=SYNC_WAIT)
                    if not changed:
                        return None
                finally:
                    self.watch_slots.release()
            with database(self.db_path) as db:
                db.execute("BEGIN")
                value = load_state(db)
            return {**value, "version": self.version}

    def save_change(self, handler, path, data, operation):
        digest = hashlib.sha256((path + json.dumps(data, sort_keys=True)).encode()).hexdigest()
        with self.sync:
            with database(self.db_path) as db:
                db.execute("BEGIN IMMEDIATE")
                access = handler.access(db)
                if not access:
                    raise accounts.Denied("د اتاق کوډ ناسم دی.")
                if operation:
                    digest = hashlib.sha256(f"{access}:{digest}".encode()).hexdigest()
                receipt = db.execute("SELECT digest FROM write_receipts WHERE operation=?", (operation,)).fetchone()
                if receipt:
                    if receipt["digest"] != digest:
                        raise UserError("د هماغې ورکړې د خوندي کولو معلومات بدل شوي دي.")
                else:
                    handler.change(db, path, data, access)
                    if operation:
                        db.execute("INSERT INTO write_receipts VALUES(?, ?)", (operation, digest))
                value = load_state(db)
            if not receipt:
                self.revision += 1
                self.sync.notify_all()
            return {**value, "version": self.version, "me": access.member, "admin": access.admin}

    def server_bind(self):
        TCPServer.server_bind(self)
        self.server_name = "localhost"
        self.server_port = self.server_address[1]


class Handler(BaseHTTPRequestHandler):
    def on_hotspot(self):
        return hotspot_peer(self.server.hotspot_routes, self.connection.getsockname()[0], self.client_address[0])

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError):
            # A client can cancel an update request when leaving the hotspot.
            pass

    def setup(self):
        self.request.settimeout(12)
        super().setup()

    def send_content(self, code, body, content_type, filename=None):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data: blob:")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        if body:
            self.wfile.write(body)

    def json_response(self, code, value):
        self.send_content(code, json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def allowed_gate(self):
        actual = self.headers.get("Authorization", "").encode()
        code_ok = hmac.compare_digest(actual, f"Bearer {self.server.room_code}".encode())
        auto_ok = self.on_hotspot() and hmac.compare_digest(actual, f"Bearer {self.server.auto_token}".encode())
        return code_ok, auto_ok

    def access(self, db):
        code_ok, auto_ok = self.allowed_gate()
        if not (code_ok or auto_ok):
            return None
        admin = (code_ok and self.client_address[0] == "127.0.0.1"
                 and self.connection.getsockname()[0] == "127.0.0.1")
        member = accounts.get_member(db, self.headers.get("X-Otaq-Member", ""))
        return accounts.Access(admin, member)

    def read_access(self, private=False):
        with database(self.server.db_path) as db:
            access = self.access(db)
        if not access:
            self.json_response(401, {"error": "د اتاق کوډ ناسم دی یا له Hotspot سره اړیکه پرې شوې."})
            return None
        if private and not access.admin and access.member is None:
            self.json_response(403, {"error": "لومړی خپل شخصي حساب ته ننوځه."})
            return None
        return access

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path in STATIC:
            path = WEB_ROOT / STATIC[url.path]
            mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
            self.send_content(200, path.read_bytes(), mime + "; charset=utf-8")
            return
        if url.path == "/api/auto-join":
            if self.headers.get("X-Otaq-Client") == "1" and self.on_hotspot():
                self.json_response(200, {"protocol": "otaq-hotspot-1", "room": self.server.room_id, "token": self.server.auto_token})
            else:
                self.json_response(404, {"error": "اتومات نښلېدل دلته فعال نه دي."})
            return
        if url.path not in ("/api/state", "/api/export", "/api/people"):
            self.json_response(404, {"error": "پاڼه پیدا نه شوه."})
            return
        access = self.read_access(private=url.path != "/api/people")
        if access is None:
            return
        if url.path == "/api/people":
            with database(self.server.db_path) as db:
                people = [dict(row) for row in db.execute(
                    "SELECT id, name, (pin IS NOT NULL) AS enrolled FROM members WHERE active=1 ORDER BY name")]
            self.json_response(200, {"people": people, "me": access.member, "admin": access.admin, "room": self.server.room_id})
            return
        query = parse_qs(url.query)
        if url.path == "/api/state":
            state = self.server.current_state(query.get("since", [None])[0])
            if state is None:
                self.send_content(204, b"", "application/json")
            else:
                fresh_access = self.read_access(private=True)
                if fresh_access is not None:
                    self.json_response(200, {**state, "me": fresh_access.member, "admin": fresh_access.admin})
            return
        month = query.get("month", [""])[0]
        if not valid_month(month):
            self.json_response(400, {"error": "میاشت وټاکئ."})
            return
        state = self.server.current_state(None)
        self.send_content(200, export_csv(state, month), "text/csv; charset=utf-8", f"Otaq-Hesab-{month}.csv")

    def read_json(self):
        if self.headers.get_content_type() != "application/json":
            raise UserError("معلومات په سم ډول را ونه رسېدل.")
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 40000:
                raise ValueError()
            value = json.loads(self.rfile.read(length))
            if not isinstance(value, dict):
                raise ValueError()
            return value
        except (ValueError, RecursionError):
            raise UserError("معلومات په سم ډول را ونه رسېدل.") from None

    def change(self, db, path, data, access):
        if path in ("/api/members", "/api/invite", "/api/archive"):
            if not access.admin:
                raise accounts.Denied("د ملګرو نوملړ یوازې کوربه بدلولای شي.")
            if path == "/api/members":
                name = required_text(data.get("name"), 35)
                if db.execute("SELECT COUNT(*) FROM members WHERE active=1").fetchone()[0] >= 50:
                    raise UserError("اتاق تر ۵۰ فعالو کسانو پورې غړي منلی شي.")
                member = db.execute("INSERT INTO members(name) VALUES (?)", (name,)).lastrowid
                accounts.set_invite(db, member, data.get("invite"))
            else:
                member = member_id(data.get("member"))
                if path == "/api/invite":
                    accounts.set_invite(db, member, data.get("invite"))
                else:
                    active = data.get("active")
                    if type(active) is not bool:
                        raise UserError("د ملګري حالت سم وټاکئ.")
                    if active and db.execute("SELECT COUNT(*) FROM members WHERE active=1").fetchone()[0] >= 50:
                        raise UserError("اتاق تر ۵۰ فعالو کسانو پورې غړي منلی شي.")
                    if not db.execute("UPDATE members SET active=? WHERE id=?", (active, member)).rowcount:
                        raise UserError("ملګری پیدا نه شو.")
                    if not active:
                        db.execute("DELETE FROM member_sessions WHERE member=?", (member,))
            return

        if path == "/api/profile":
            if access.member is None:
                raise accounts.Denied("لومړی خپل شخصي حساب ته ننوځه.")
            name = required_text(data.get("name"), 35)
            if "photo" in data:
                db.execute("UPDATE members SET name=?, photo=? WHERE id=?",
                           (name, accounts.photo_value(data["photo"]), access.member))
            else:
                db.execute("UPDATE members SET name=? WHERE id=?", (name, access.member))
            return

        if path in accounts.PATH_ACTORS:
            kind, actor = accounts.PATH_ACTORS[path]
            if "id" in data:
                accounts.check_owner(db, kind, member_id(data["id"]), access)
            elif access.member is None:
                raise accounts.Denied("لومړی خپل شخصي حساب ته ننوځه.")
            if actor and data.get(actor) != access.member:
                raise accounts.Denied("د بل ملګري په نوم ثبت نه شې کولای.")

        if path == "/api/expenses":
            existing = None if "id" not in data else member_id(data["id"])
            store_expense(db, data, existing)
        elif path == "/api/payments":
            sender = member_id(data.get("sender"))
            receiver = member_id(data.get("receiver"))
            if sender == receiver:
                raise UserError("ورکوونکی او اخیستونکی باید دوه بېل کسان وي.")
            month = data.get("month")
            if not valid_month(month):
                raise UserError("د تصفیې میاشت وټاکئ.")
            values = (sender, receiver, amount_value(data.get("amount")), day_value(data.get("day")), month)
            if "id" in data:
                db.execute("UPDATE payments SET sender=?, receiver=?, amount=?, day=?, month=? WHERE id=?",
                           (*values, member_id(data["id"])))
            else:
                db.execute("INSERT INTO payments(sender, receiver, amount, day, month) VALUES(?, ?, ?, ?, ?)", values)
        elif path == "/api/absences":
            ledger.save_absence(
                db, member_id(data.get("member")), ledger.stamp_value(data.get("departed")),
                ledger.stamp_value(data["returned"]) if data.get("returned") else None,
                member_id(data["id"]) if "id" in data else None,
            )
        elif path == "/api/vendor-bills":
            values = (
                required_text(data.get("vendor"), 50), required_text(data.get("title"), 100),
                amount_value(data.get("amount")), ledger.stamp_value(data.get("stamp")), participant_ids(data),
            )
            if "id" in data:
                ledger.edit_bill(db, member_id(data["id"]), *values, measurement=accounts.measurement(data))
            else:
                ledger.add_bill(db, *values, owner=access.member, measurement=accounts.measurement(data))
        elif path == "/api/vendor-payments":
            month = data.get("month")
            if not valid_month(month):
                raise UserError("د بل میاشت وټاکئ.")
            ledger.pay_vendor(
                db, required_text(data.get("vendor"), 50), member_id(data.get("payer")),
                amount_value(data.get("amount")), day_value(data.get("day")), month,
                member_id(data["bill"]) if "bill" in data else None,
                existing=member_id(data["id"]) if "id" in data else None,
            )
        elif path == "/api/remove":
            tables = accounts.OWNERS
            kind = data.get("kind")
            if not isinstance(kind, str) or kind not in tables:
                raise UserError("د حساب توکی وټاکئ.")
            entry = member_id(data.get("id"))
            accounts.check_owner(db, kind, entry, access)
            if kind == "bill" and db.execute("SELECT 1 FROM vendor_allocations WHERE bill=?", (entry,)).fetchone():
                raise UserError("په دې بل کې ورکړې شته. د بل تر ړنګولو مخکې یې ورکړې وګورئ.")
            cursor = db.execute(f"DELETE FROM {tables[kind][0]} WHERE id=?", (entry,))
            if not cursor.rowcount:
                raise UserError("دغه توکی نور په حساب کې نشته.")

    def sign_in(self, data):
        import time
        member = member_id(data.get("member"))
        now = time.monotonic()
        key = self.client_address[0]
        with self.server.sync:
            attempts = self.server.login_attempts
            for address in list(attempts):
                if attempts[address][-1] < now - 60:
                    del attempts[address]
            recent = [stamp for stamp in attempts.get(key, []) if stamp >= now - 60]
            if len(recent) >= 12:
                self.json_response(429, {"error": "ډېرې هڅې وشوې. یوه دقیقه وروسته بیا هڅه وکړه."})
                return
            attempts[key] = [*recent, now]
            with database(self.server.db_path) as db:
                token = accounts.sign_in(db, member, data)
            if "newPin" in data:
                self.server.revision += 1
                self.server.sync.notify_all()
        self.json_response(200, {"token": token, "room": self.server.room_id})

    def do_POST(self):
        path = urlsplit(self.path).path
        if path not in ("/api/members", "/api/expenses", "/api/payments", "/api/remove",
                        "/api/absences", "/api/vendor-bills", "/api/vendor-payments", "/api/profile",
                        "/api/sign-in", "/api/invite", "/api/archive"):
            self.json_response(404, {"error": "پاڼه پیدا نه شوه."})
            return
        if self.read_access() is None:
            return
        try:
            data = self.read_json()
            if path == "/api/sign-in":
                self.sign_in(data)
                return
            operation = self.headers.get("X-Otaq-Operation")
            if operation and not re.fullmatch("[0-9a-f]{32}", operation):
                raise UserError("د ثبت پېژند ناسم دی.")
            state = self.server.save_change(self, path, data, operation)
        except accounts.Denied as error:
            self.json_response(403, {"error": str(error)})
        except UserError as error:
            self.json_response(400, {"error": str(error)})
        except sqlite3.IntegrityError:
            message = "په دې نوم ملګری لا مخکې ثبت شوی." if path == "/api/members" else "د غړو معلومات بدل شوي. فورمه بیا وګورئ."
            self.json_response(409, {"error": message})
        except sqlite3.OperationalError:
            self.json_response(503, {"error": "حساب اوس بوخت دی. لږ وروسته بیا هڅه وکړئ."})
        else:
            self.json_response(200, state)


def local_addresses():
    candidates = []
    try:
        candidates.extend(socket.gethostbyname_ex(socket.gethostname())[2])
    except OSError:
        pass
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        try:
            probe.connect(("192.0.2.1", 80))
            candidates.append(probe.getsockname()[0])
        except OSError:
            pass
    addresses = set()
    for candidate in candidates:
        address = ipaddress.IPv4Address(candidate)
        if not address.is_loopback and not address.is_unspecified:
            addresses.add(candidate)
    return sorted(addresses)


def create_server(data_dir, port=PORT):
    data_dir = Path(data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    db_path = data_dir / "otaq-hesab.sqlite3"
    code_path = data_dir / "room-code.txt"
    try:
        with code_path.open("x", encoding="ascii") as config:
            alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
            config.write("".join(secrets.choice(alphabet) for _ in range(10)) + "\n")
    except FileExistsError:
        pass
    room_code = code_path.read_text(encoding="ascii").strip()
    if not re.fullmatch(r"[A-Z2-9]{10}", room_code):
        raise ValueError("room-code.txt must contain 10 uppercase letters or digits 2–9.")
    with database(db_path) as db:
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript(SCHEMA)
        ledger.migrate(db)
        accounts.migrate(db)
        db.execute("INSERT OR IGNORE INTO room_identity VALUES(1, ?)", (secrets.token_hex(16),))
        room_id = db.execute("SELECT token FROM room_identity WHERE id=1").fetchone()[0]
    server = RoomHTTPServer(("0.0.0.0", port), Handler)
    server.db_path = db_path
    server.room_code = room_code
    server.room_id = room_id
    return server


def main():
    parser = argparse.ArgumentParser(description="Start the Otaq Hesab room ledger on your local Wi-Fi.")
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data")
    args = parser.parse_args()
    with create_server(args.data_dir, args.port) as server:
        actual_port = server.server_address[1]
        print(f"\nOTAQ HESAB  |  ROOM CODE: {server.room_code}", flush=True)
        print(f"On this host: http://127.0.0.1:{actual_port}", flush=True)
        for address in local_addresses():
            print(f"On shared Wi-Fi: http://{address}:{actual_port}", flush=True)
        print(f"On Android hotspot: http://<hotspot-gateway-ip>:{actual_port}", flush=True)
        print("Keep this window running. Press Ctrl+C to stop.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
