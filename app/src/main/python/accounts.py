"""Personal access and ownership rules for room records."""
import base64
import binascii
import hashlib
import hmac
import re
import secrets
import time
from typing import NamedTuple, Optional

from ledger import UserError


OWNERS = {
    "expense": ("expenses", "payer"),
    "payment": ("payments", "sender"),
    "absence": ("absences", "member"),
    "bill": ("vendor_bills", "owner"),
    "vendor-payment": ("vendor_payments", "payer"),
}

PATH_ACTORS = {
    "/api/expenses": ("expense", "payer"),
    "/api/payments": ("payment", "sender"),
    "/api/absences": ("absence", "member"),
    "/api/vendor-bills": ("bill", None),
    "/api/vendor-payments": ("vendor-payment", "payer"),
}


class Denied(UserError):
    pass


class Access(NamedTuple):
    admin: bool
    member: Optional[int]


def migrate(db):
    for table, fields in {
        "members": {"active": "INTEGER NOT NULL DEFAULT 1", "pin": "TEXT", "invite": "TEXT", "photo": "TEXT"},
        "expenses": {"quantity": "TEXT", "unit": "TEXT"},
        "vendor_bills": {"owner": "INTEGER REFERENCES members", "quantity": "TEXT", "unit": "TEXT"},
    }.items():
        existing = {row["name"] for row in db.execute(f"PRAGMA table_info({table})")}
        for name, definition in fields.items():
            if name not in existing:
                db.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS member_sessions (
            token TEXT PRIMARY KEY, member INTEGER NOT NULL REFERENCES members,
            expires INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sessions_member ON member_sessions(member);
    """)


def validate_pin(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{6,12}", value):
        raise UserError("د ۶ تر ۱۲ عددونو کوډ ولیکئ.")
    return value


def hash_pin(value, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", value.encode(), bytes.fromhex(salt), 240_000)
    return f"{salt}:{digest.hex()}"


def sign_in(db, member, data):
    row = db.execute("SELECT * FROM members WHERE id=? AND active=1", (member,)).fetchone()
    credential = validate_pin(data.get("pin"))
    enrolling = "newPin" in data
    stored = row["invite" if enrolling else "pin"] if row else None
    if not stored or not hmac.compare_digest(stored, hash_pin(credential, stored.split(":")[0])):
        raise Denied("شخصي کوډ ناسم دی، یا د لومړي ځل لپاره د بلنې کوډ پکار دی.")
    if enrolling:
        personal = validate_pin(data["newPin"])
        if personal == credential:
            raise UserError("د بلنې له کوډ څخه بېل شخصي کوډ وټاکئ.")
        db.execute("UPDATE members SET pin=?, invite=NULL WHERE id=?", (hash_pin(personal), member))
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    db.execute("DELETE FROM member_sessions WHERE expires<=?", (now,))
    db.execute("INSERT INTO member_sessions VALUES(?, ?, ?)",
               (hashlib.sha256(token.encode()).hexdigest(), member, now + 90 * 86400))
    return token


def get_member(db, token):
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
        return None
    row = db.execute("""SELECT m.id FROM member_sessions s JOIN members m ON m.id=s.member
        WHERE s.token=? AND s.expires>? AND m.active=1""",
                     (hashlib.sha256(token.encode()).hexdigest(), int(time.time()))).fetchone()
    return row["id"] if row else None


def set_invite(db, member, code):
    cursor = db.execute("UPDATE members SET invite=?, pin=NULL WHERE id=? AND active=1",
                        (hash_pin(validate_pin(code)), member))
    if not cursor.rowcount:
        raise UserError("فعال ملګری پیدا نه شو.")
    db.execute("DELETE FROM member_sessions WHERE member=?", (member,))


def photo_value(value):
    if value is None:
        return None
    prefix = "data:image/jpeg;base64,"
    if not isinstance(value, str) or not value.startswith(prefix) or len(value) > 32000:
        raise UserError("انځور ډېر لوی یا ناسم دی.")
    try:
        decoded = base64.b64decode(value[len(prefix):], validate=True)
    except (ValueError, binascii.Error):
        raise UserError("انځور ناسم دی.") from None
    if not decoded.startswith(b"\xff\xd8\xff") or not decoded.endswith(b"\xff\xd9"):
        raise UserError("د پروفایل عکس باید JPEG وي.")
    return value


def measurement(data):
    quantity, unit = data.get("quantity"), data.get("unit")
    if quantity in ("", None) and unit in ("", None):
        return None, None
    if (not isinstance(quantity, str) or not re.fullmatch(r"[0-9]{1,7}(\.[0-9]{1,3})?", quantity)
            or not float(quantity) > 0 or not isinstance(unit, str) or not unit.strip() or len(unit.strip()) > 24):
        raise UserError("سم مقدار او واحد دواړه ولیکئ، لکه ۱٫۵ کیلو.")
    return quantity, unit.strip()


def check_owner(db, kind, entry, access):
    table, column = OWNERS[kind]
    row = db.execute(f"SELECT {column} AS owner FROM {table} WHERE id=?", (entry,)).fetchone()
    if not row:
        raise UserError("دا ثبت پیدا نه شو.")
    # Older vendor bills have no author. Only the local host can maintain them.
    if row["owner"] is None and kind == "bill" and access.admin:
        return
    if access.member is None or row["owner"] != access.member:
        raise Denied("یوازې د دې ثبت مالک یې بدلولی شي.")
