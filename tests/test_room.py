import concurrent.futures
import http.client
import ipaddress
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from threading import Event, Thread
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app" / "src" / "main" / "python"))
import android_host
import room_server


class RoomTest(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.server = room_server.create_server(self.home.name, 0)
        room_server.WEB_ROOT = ROOT / "web"
        self.worker = Thread(target=self.server.serve_forever, kwargs={"poll_interval": .025}, daemon=True)
        self.worker.start()
        self.addCleanup(self.stop)
        self.tokens = {}
        for index, name in enumerate(("احمد", "علي", "زیار", "ویاړ"), 1):
            self.assertEqual(self.call("/api/members", {"name": name, "invite": "123456"})[0], 200)
            status, signed = self.call("/api/sign-in", {"member": index, "pin": "123456", "newPin": f"45678{index}"})
            self.assertEqual(status, 200)
            self.tokens[index] = signed["token"]

    def actor(self, index):
        return {"X-Otaq-Member": self.tokens[index]}

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join()

    def call(self, endpoint, data=None, authorized=True, extra_headers=None):
        headers = {"Authorization": f"Bearer {self.server.room_code}"} if authorized else {}
        if data and authorized:
            index = ({"/api/expenses": "payer", "/api/payments": "sender",
                      "/api/vendor-payments": "payer", "/api/absences": "member"}.get(endpoint))
            if index and data.get(index) in self.tokens:
                headers.update(self.actor(data[index]))
            elif endpoint == "/api/vendor-bills" and 1 in self.tokens:
                headers.update(self.actor(1))
        headers.update(extra_headers or {})
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data).encode()
        request = Request(f"http://127.0.0.1:{self.server.server_port}{endpoint}", body, headers)
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            result = response.read()
            if response.headers.get_content_type() == "application/json":
                result = json.loads(result) if result else None
            return response.status, result

    def bill(self, amount=90000, participants=(1, 3, 4), stamp="2026-12-05T19:00"):
        status, result = self.call("/api/vendor-bills", {
            "vendor": "نانوایي", "title": "ډوډۍ", "amount": amount,
            "stamp": stamp, "participants": participants,
        })
        self.assertEqual(status, 200, result)
        return next(bill for bill in result["bills"] if bill["stamp"] == stamp)["id"]

    def payment(self, amount, payer, **extra):
        return self.call("/api/vendor-payments", {
            "vendor": "نانوایي", "payer": payer, "amount": amount, "day": "2027-01-03",
            "month": "2026-12", **extra,
        })

    def test_selected_expense_exact_split_and_attendance_history(self):
        away = {"member": 2, "departed": "2026-12-05T15:40"}
        status, result = self.call("/api/absences", away)
        self.assertEqual(status, 200)
        absence_id = result["absences"][0]["id"]
        self.assertEqual(self.call("/api/absences", away)[0], 400)
        self.assertEqual(self.call("/api/absences", {**away, "returned": "2026-12-05T14:00", "id": absence_id})[0], 400)
        status, result = self.call("/api/expenses", {
            "title": "د ماښام ډوډۍ", "amount": 10001, "payer": 3, "category": "food",
            "day": "2026-12-05", "stamp": "2026-12-05T19:00", "participants": [1, 3, 4],
        })
        self.assertEqual(status, 200)
        self.assertEqual(result["expenses"][0]["shares"], [
            {"member": 1, "amount": 3334}, {"member": 3, "amount": 3334}, {"member": 4, "amount": 3333},
        ])
        self.assertEqual(self.call("/api/absences", {**away, "returned": "2026-12-06T15:20", "id": absence_id})[0], 200)
        self.assertEqual(self.call("/api/state")[1]["expenses"], result["expenses"])

    def test_vendor_allocation_two_payers_and_excluded_payer(self):
        older = self.bill()
        newer = self.bill(amount=30000, stamp="2026-12-06T19:00")
        code, result = self.payment(100000, 2)
        self.assertEqual(code, 200)
        first = result["vendorPayments"][0]
        self.assertEqual(first["allocations"], [{"bill": older, "amount": 90000}, {"bill": newer, "amount": 10000}])
        self.assertEqual(self.payment(20000, 3, bill=newer)[0], 200)
        self.assertEqual(self.payment(1, 4)[0], 400)
        self.assertEqual(self.call("/api/remove", {"kind": "bill", "id": older}, extra_headers=self.actor(1))[0], 400)
        self.assertEqual(self.call("/api/remove", {"kind": "vendor-payment", "id": first["id"]}, extra_headers=self.actor(2))[0], 200)
        self.assertEqual(self.payment(90000, 2, bill=older)[0], 200)
        status, csv = self.call("/api/export?month=2026-12")
        self.assertEqual(status, 200)
        self.assertIn("2027-01-03", csv.decode("utf-8-sig"))
        self.assertNotIn("2027-01-03", self.call("/api/export?month=2027-01")[1].decode("utf-8-sig"))

    def test_concurrent_payments_cannot_overpay_vendor(self):
        bill = self.bill(amount=10000)
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            outcomes = list(pool.map(lambda payer: self.payment(10000, payer, bill=bill)[0], [1, 3]))
        self.assertEqual(sorted(outcomes), [200, 400])
        self.assertEqual(len(self.call("/api/state")[1]["vendorPayments"]), 1)

    def test_access_assets_and_online_backup(self):
        self.assertEqual(self.call("/api/state", authorized=False)[0], 401)
        self.assertEqual(self.call("/room.js", authorized=False)[0], 200)
        self.bill()
        snapshot = android_host.backup(self.home.name, self.home.name)
        with room_server.database(snapshot) as copy:
            self.assertEqual(copy.execute("SELECT COUNT(*) FROM vendor_bills").fetchone()[0], 1)
            self.assertEqual(copy.execute("PRAGMA integrity_check").fetchone()[0], "ok")


    def test_same_hotspot_clients_discover_then_sync_both_directions(self):
        # Loopback aliases simulate two phones on one tested ingress subnet.
        self.server.hotspot_routes = {"127.0.0.1": ipaddress.IPv4Network("127.0.0.0/24")}
        addresses = ["127.0.0.2", "127.0.0.3"]

        def peer(source, endpoint, headers=None, record=None):
            connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5,
                                                    source_address=(source, 0))
            try:
                body = json.dumps(record).encode() if record is not None else None
                headers = dict(headers or {})
                if body:
                    headers["Content-Type"] = "application/json"
                connection.request("POST" if body else "GET", endpoint, body, headers)
                response = connection.getresponse()
                return response.status, json.loads(response.read())
            finally:
                connection.close()

        self.assertEqual(peer("127.0.1.2", "/api/auto-join", {"X-Otaq-Client": "1"})[0], 404)
        self.assertEqual(peer(addresses[0], "/api/auto-join")[0], 404)
        sessions = []
        for address, index in zip(addresses, [3, 4]):
            status, result = peer(address, "/api/auto-join", {"X-Otaq-Client": "1"})
            self.assertEqual(status, 200)
            self.assertEqual(result["protocol"], "otaq-hotspot-1")
            self.assertEqual(result["room"], self.server.room_id)
            self.assertNotEqual(result["token"], self.server.room_code)
            gate = {"Authorization": "Bearer " + result["token"]}
            self.assertEqual(peer(address, "/api/state", gate)[0], 403)
            sessions.append({**gate, **self.actor(index)})

        first = self.call("/api/state")[1]["version"]
        watching = Event()
        second_watching = Event()
        acquire = self.server.watch_slots.acquire
        watchers = iter([watching, second_watching])

        def record_watch(*args, **kwargs):
            next(watchers).set()
            return acquire(*args, **kwargs)

        with patch.object(self.server.watch_slots, "acquire", record_watch):
            with concurrent.futures.ThreadPoolExecutor(3) as pool:
                owner = pool.submit(self.call, "/api/state?since=" + first)
                guest = pool.submit(peer, addresses[1], "/api/state?since=" + first, sessions[1])
                self.assertTrue(watching.wait(2))
                self.assertTrue(second_watching.wait(2))
                self.assertFalse(owner.done())
                self.assertFalse(guest.done())
                data = {"title": "د ملګري لګښت", "amount": 60000, "payer": 3, "category": "food",
                        "day": "2026-12-05", "participants": [1, 3, 4]}
                status, result = peer(addresses[0], "/api/expenses", sessions[0], data)
                self.assertEqual(status, 200)
                owner_status, owner_state = owner.result(timeout=3)
                guest_status, guest_state = guest.result(timeout=3)
                self.assertEqual((owner_status, guest_status), (200, 200))
                self.assertEqual(owner_state["expenses"], result["expenses"])
                self.assertEqual(guest_state["expenses"], result["expenses"])
                self.assertTrue(owner_state["admin"])
                self.assertEqual(guest_state["me"], 4)

        status, next_state = self.call("/api/members", {"name": "حامد", "invite": "123457"})
        self.assertEqual(status, 200)
        status, peer_state = peer(addresses[0], "/api/state?since=" + result["version"], sessions[0])
        self.assertEqual(status, 200)
        self.assertEqual(peer_state["members"], next_state["members"])
        self.server.hotspot_routes = {}
        self.assertEqual(peer(addresses[0], "/api/state", sessions[0])[0], 401)

    def test_watch_timeout_and_idempotent_retry(self):
        initial = self.call("/api/state")[1]["version"]
        with patch.object(room_server, "SYNC_WAIT", 0.02):
            self.assertEqual(self.call("/api/state?since=" + initial), (204, None))
        headers = {"X-Otaq-Operation": "0a" * 16}
        first = self.call("/api/members", {"name": "حامد", "invite": "123457"}, extra_headers=headers)
        second = self.call("/api/members", {"name": "حامد", "invite": "123457"}, extra_headers=headers)
        self.assertEqual(first, second)
        self.assertEqual(first[0], 200)
        self.assertEqual(len(first[1]["members"]), 5)
        self.assertEqual(self.call("/api/members", {"name": "بل نوم", "invite": "123458"}, extra_headers=headers)[0], 400)

    def test_personal_ownership_archive_profile_and_quantity(self):
        data = {"title": "اوړه", "amount": 40000, "payer": 3, "category": "groceries",
                "day": "2026-12-05", "participants": [2, 3], "quantity": "1.5", "unit": "کیلو"}
        self.assertEqual(self.call("/api/expenses", data, extra_headers=self.actor(2))[0], 403)
        status, state = self.call("/api/expenses", data)
        self.assertEqual(status, 200)
        item = state["expenses"][0]
        self.assertEqual((item["quantity"], item["unit"]), ("1.5", "کیلو"))
        forged = {**data, "payer": 2, "id": item["id"]}
        self.assertEqual(self.call("/api/expenses", forged)[0], 403)
        self.assertEqual(self.call("/api/remove", {"kind": "expense", "id": item["id"]}, extra_headers=self.actor(2))[0], 403)
        status, revised = self.call("/api/expenses", {**data, "id": item["id"], "quantity": "2"})
        self.assertEqual(status, 200)
        self.assertEqual(revised["expenses"][0]["quantity"], "2")
        self.assertEqual(self.call("/api/profile", {"name": "زیار نوی"}, extra_headers=self.actor(3))[0], 200)
        self.assertEqual(self.call("/api/archive", {"member": 3, "active": False})[0], 200)
        self.assertEqual(self.call("/api/expenses", data)[0], 403)
        state = self.call("/api/state")[1]
        self.assertEqual(state["expenses"][0]["payer"], 3)
        person = next(person for person in state["members"] if person["id"] == 3)
        self.assertEqual((person["active"], person["name"]), (0, "زیار نوی"))

    def test_bill_description_can_be_edited_after_payment(self):
        bill = self.bill()
        self.assertEqual(self.payment(20000, 1, bill=bill)[0], 200)
        record = {"id": bill, "vendor": "نانوایي", "title": "سم شوی نوم", "amount": 90000,
                  "stamp": "2026-12-05T19:00", "participants": [1, 3, 4], "quantity": "3", "unit": "دانه"}
        self.assertEqual(self.call("/api/vendor-bills", record, extra_headers=self.actor(2))[0], 403)
        self.assertEqual(self.call("/api/vendor-bills", record)[0], 200)
        self.assertEqual(self.call("/api/vendor-bills", {**record, "amount": 10000})[0], 400)

    def test_one_time_invitation_and_backup_restore(self):
        self.assertEqual(self.call("/api/sign-in", {"member": 1, "pin": "123456", "newPin": "554321"})[0], 403)
        snapshot = android_host.backup(self.home.name, self.home.name)
        with tempfile.TemporaryDirectory() as folder:
            android_host.restore(folder, snapshot)
            with room_server.create_server(folder, 0) as restored, room_server.database(restored.db_path) as db:
                self.assertEqual(len(room_server.load_state(db)["members"]), 4)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM member_sessions").fetchone()[0], 0)
                with self.assertRaises(ValueError):
                    android_host.restore(folder, snapshot)

    def test_hotspot_routes_reject_nonprivate_or_outside_peers(self):
        routes = room_server.hotspot_routes("192.168.43.1/24\n172.20.10.1/28\n127.0.0.1/8\n8.8.8.8/24\ninvalid")
        self.assertEqual(set(routes), {"192.168.43.1", "172.20.10.1"})
        self.assertTrue(room_server.hotspot_peer(routes, "172.20.10.1", "172.20.10.4"))
        self.assertFalse(room_server.hotspot_peer(routes, "172.20.10.1", "172.20.10.33"))
        self.assertFalse(room_server.hotspot_peer(routes, "172.20.10.1", "172.20.10.1"))
        self.assertFalse(room_server.hotspot_peer(routes, "192.168.3.1", "192.168.3.2"))


class MigrationTest(unittest.TestCase):
    def test_existing_expenses_keep_shares_and_unknown_time(self):
        with tempfile.TemporaryDirectory() as folder:
            with sqlite3.connect(Path(folder) / "otaq-hesab.sqlite3") as original:
                original.executescript(room_server.SCHEMA)
                original.execute("INSERT INTO members(name) VALUES('احمد')")
                original.execute("INSERT INTO expenses(title, amount, payer, category, day) VALUES('ډوډۍ', 5000, 1, 'food', '2026-12-03')")
                original.execute("INSERT INTO shares VALUES(1, 1, 5000)")
            with room_server.create_server(folder, 0) as upgraded, room_server.database(upgraded.db_path) as db:
                state = room_server.load_state(db)
                self.assertIsNone(state["expenses"][0]["stamp"])
                self.assertEqual(state["expenses"][0]["shares"], [{"member": 1, "amount": 5000}])
                self.assertEqual(state["vendorPayments"], [])

    def test_desktop_start_prints_room_code_and_address(self):
        with tempfile.TemporaryDirectory() as folder:
            process = subprocess.Popen(
                [sys.executable, str(ROOT / "server.py"), "--port", "0", "--data-dir", folder],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            try:
                # The two flushed lines are printed before any network address discovery.
                intro = process.stdout.readline() + process.stdout.readline()
                address = process.stdout.readline()
                self.assertIn("ROOM CODE:", intro)
                self.assertIn("http://127.0.0.1:", address)
            finally:
                process.terminate()
                process.communicate(timeout=5)
