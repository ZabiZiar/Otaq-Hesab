"""SQLite rules for room attendance and shared vendor invoices."""
from datetime import datetime
import re


SCHEMA = """
CREATE TABLE IF NOT EXISTS absences (
    id INTEGER PRIMARY KEY,
    member INTEGER NOT NULL REFERENCES members,
    departed TEXT NOT NULL,
    returned TEXT,
    CHECK (returned IS NULL OR returned > departed)
);
CREATE INDEX IF NOT EXISTS absence_members ON absences(member, departed);
CREATE TABLE IF NOT EXISTS vendor_bills (
    id INTEGER PRIMARY KEY,
    vendor TEXT NOT NULL COLLATE NOCASE,
    title TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    stamp TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vendor_shares (
    bill INTEGER NOT NULL REFERENCES vendor_bills ON DELETE CASCADE,
    member INTEGER NOT NULL REFERENCES members,
    amount INTEGER NOT NULL CHECK (amount >= 0),
    PRIMARY KEY (bill, member)
);
CREATE TABLE IF NOT EXISTS vendor_payments (
    id INTEGER PRIMARY KEY,
    vendor TEXT NOT NULL,
    payer INTEGER NOT NULL REFERENCES members,
    amount INTEGER NOT NULL CHECK (amount > 0),
    day TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vendor_allocations (
    payment INTEGER NOT NULL REFERENCES vendor_payments ON DELETE CASCADE,
    bill INTEGER NOT NULL REFERENCES vendor_bills,
    amount INTEGER NOT NULL CHECK (amount > 0),
    PRIMARY KEY (payment, bill)
);
CREATE INDEX IF NOT EXISTS vendor_allocation_bills ON vendor_allocations(bill);
"""


class UserError(Exception):
    pass


def stamp_value(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}", value):
        raise UserError("سمه نېټه او وخت وټاکئ.")
    try:
        return datetime.fromisoformat(value).isoformat(timespec="minutes")
    except ValueError:
        raise UserError("سمه نېټه او وخت وټاکئ.") from None


def equal_shares(amount, members):
    base, remainder = divmod(amount, len(members))
    return [(member, base + int(index < remainder)) for index, member in enumerate(members)]


def migrate(db):
    columns = {row["name"] for row in db.execute("PRAGMA table_info(expenses)")}
    if "stamp" not in columns:
        db.execute("ALTER TABLE expenses ADD COLUMN stamp TEXT")
    db.executescript(SCHEMA)


def load(db):
    bills = [dict(row) for row in db.execute("SELECT * FROM vendor_bills ORDER BY stamp DESC, id DESC")]
    shares = {}
    for row in db.execute("SELECT * FROM vendor_shares ORDER BY member"):
        shares.setdefault(row["bill"], []).append({"member": row["member"], "amount": row["amount"]})
    for bill in bills:
        bill["shares"] = shares[bill["id"]]
    payments = [dict(row) for row in db.execute("SELECT * FROM vendor_payments ORDER BY day DESC, id DESC")]
    allocations = {}
    for row in db.execute("SELECT * FROM vendor_allocations ORDER BY bill"):
        allocations.setdefault(row["payment"], []).append({"bill": row["bill"], "amount": row["amount"]})
    for payment in payments:
        payment["allocations"] = allocations[payment["id"]]
    return {
        "absences": [dict(row) for row in db.execute("SELECT * FROM absences ORDER BY departed DESC, id DESC")],
        "bills": bills,
        "vendorPayments": payments,
    }


def save_absence(db, member, departed, returned, existing=None):
    if returned and returned <= departed:
        raise UserError("د بېرته راتګ وخت باید له تګ وروسته وي.")
    overlap = db.execute(
        """SELECT 1 FROM absences
           WHERE member=? AND id<>? AND departed < COALESCE(?, '9999-12-31T23:59')
             AND COALESCE(returned, '9999-12-31T23:59') > ?""",
        (member, existing or 0, returned, departed),
    ).fetchone()
    if overlap:
        raise UserError("د دې ملګري د تګ او راتګ وخت له یوه پخواني ثبت سره ګډېږي.")
    if existing is None:
        db.execute("INSERT INTO absences(member, departed, returned) VALUES(?, ?, ?)", (member, departed, returned))
    elif not db.execute("UPDATE absences SET member=?, departed=?, returned=? WHERE id=?", (member, departed, returned, existing)).rowcount:
        raise UserError("د تګ او راتګ ثبت پیدا نه شو.")


def add_bill(db, vendor, title, amount, stamp, participants, *, owner, measurement):
    bill = db.execute("INSERT INTO vendor_bills(vendor, title, amount, stamp, owner, quantity, unit) VALUES(?, ?, ?, ?, ?, ?, ?)", (vendor, title, amount, stamp, owner, *measurement)).lastrowid
    db.executemany("INSERT INTO vendor_shares(bill, member, amount) VALUES(?, ?, ?)",
                   [(bill, member, share) for member, share in equal_shares(amount, participants)])


def edit_bill(db, bill, vendor, title, amount, stamp, participants, *, measurement):
    if db.execute("SELECT 1 FROM vendor_allocations WHERE bill=?", (bill,)).fetchone():
        previous = db.execute("SELECT vendor, amount, stamp FROM vendor_bills WHERE id=?", (bill,)).fetchone()
        members = [row["member"] for row in db.execute("SELECT member FROM vendor_shares WHERE bill=? ORDER BY member", (bill,))]
        if (previous["vendor"], previous["amount"], previous["stamp"], members) != (vendor, amount, stamp, participants):
            raise UserError("پر دې بل پیسې ورکړل شوې دي. د مبلغ یا وېش لپاره لومړی ورکړې سمې کړئ.")
        db.execute("UPDATE vendor_bills SET title=?, quantity=?, unit=? WHERE id=?", (title, *measurement, bill))
        return
    cursor = db.execute("UPDATE vendor_bills SET vendor=?, title=?, amount=?, stamp=?, quantity=?, unit=? WHERE id=?", (vendor, title, amount, stamp, *measurement, bill))
    if not cursor.rowcount:
        raise UserError("بل پیدا نه شو.")
    db.execute("DELETE FROM vendor_shares WHERE bill=?", (bill,))
    db.executemany("INSERT INTO vendor_shares(bill, member, amount) VALUES(?, ?, ?)",
                   [(bill, member, share) for member, share in equal_shares(amount, participants)])


def pay_vendor(db, vendor, payer, amount, day, month, bill=None, existing=None):
    if existing is not None:
        db.execute("DELETE FROM vendor_allocations WHERE payment=?", (existing,))
    candidates = db.execute(
        """SELECT b.id, b.amount - COALESCE(SUM(a.amount), 0) AS remaining
           FROM vendor_bills b LEFT JOIN vendor_allocations a ON a.bill=b.id
           WHERE b.vendor=? AND substr(b.stamp, 1, 7)=? AND (? IS NULL OR b.id=?)
           GROUP BY b.id HAVING remaining > 0 ORDER BY b.stamp, b.id""",
        (vendor, month, bill, bill),
    ).fetchall()
    if sum(row["remaining"] for row in candidates) < amount:
        raise UserError("ورکړه د ټاکلي بل یا د میاشتې له پاتې پور څخه زیاته ده. حساب بیا وګورئ.")
    if existing is None:
        payment = db.execute("INSERT INTO vendor_payments(vendor, payer, amount, day) VALUES(?, ?, ?, ?)",
                             (vendor, payer, amount, day)).lastrowid
    else:
        payment = existing
        db.execute("UPDATE vendor_payments SET vendor=?, payer=?, amount=?, day=? WHERE id=?",
                   (vendor, payer, amount, day, existing))
    for row in candidates:
        used = min(amount, row["remaining"])
        db.execute("INSERT INTO vendor_allocations(payment, bill, amount) VALUES(?, ?, ?)", (payment, row["id"], used))
        amount -= used
        if not amount:
            break
