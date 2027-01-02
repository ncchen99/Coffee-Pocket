"""The unattended run must refuse odd plans, never overlap, and be repeatable."""

import json
import os
import struct
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

os.environ.setdefault("SUPABASE_URL", "http://localhost")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "test")

import httpx  # noqa: E402

from coffee_pocket.agents.prepare import monthly_refresh as mr, refresh_cafes as rc  # noqa: E402
from coffee_pocket.agents.shared.doorplate import DoorplateIndex  # noqa: E402
from coffee_pocket.agents.sources.candidates import Candidate, unseen  # noqa: E402

INDEX = DoorplateIndex([])  # no doorplates: coordinates stay as they are
HERE = (23.0, 120.2)
TAICHUNG = (24.15, 120.67)


def cafe(i, status="operational", **kw):
    return {
        "id": f"c{i}", "name": f"咖啡店第{i}號", "address": "", "google_place_id": f"P{i}", "cafe_nomad_id": None,
        "location": "0101000020E6100000" + struct.pack("<dd", HERE[1], HERE[0]).hex(),
        "business_status": status, "duplicate_of": None, "slug": f"s{i}", **kw,
    }


def google(row, status="OPERATIONAL", name=None, at=HERE):
    return {
        "displayName": {"text": name or row["name"]}, "businessStatus": status,
        "location": {"latitude": at[0], "longitude": at[1]},
    }


class FakeStore:
    def __init__(self):
        self.files, self.gen, self.uploads = {}, 0, []

    def read(self, name):
        return self.files.get(name)

    def write(self, name, text):
        self.gen += 1
        self.files[name] = (text, self.gen, datetime.now(timezone.utc))

    def create(self, name, text):
        if name in self.files:
            return None
        self.write(name, text)
        return self.gen

    def delete(self, name, generation):
        if name in self.files and self.files[name][1] == generation:
            del self.files[name]

    def upload_new(self, name, path):
        self.uploads.append(name)
        return name


class MonthlyRun(unittest.TestCase):
    def setUp(self):
        self.rows = [cafe(i) for i in range(300)]
        self.places = {r["id"]: google(r) for r in self.rows}
        self.store, self.events = FakeStore(), []

        def apply_plan(plan):
            self.events.append("write")
            for r in self.rows:
                r.update(plan.updates.get(r["id"], {}))

        def dump_all(out):
            self.events.append("backup")
            out.mkdir()
            return {"cafes": len(self.rows)}

        for target, new in {
            "fetch_rows": lambda: [dict(r) for r in self.rows],
            "fetch_places": lambda rows, **kw: (self.places, len(rows)),
            "get_index": lambda: INDEX,
            "find_candidates": lambda rows, decode: ([], []),
            "apply_plan": apply_plan, "dump_all": dump_all,
        }.items():
            p = mock.patch.object(mr, target, new)
            p.start()
            self.addCleanup(p.stop)

    def close(self, n, status="CLOSED_PERMANENTLY"):
        for r in self.rows[:n]:
            self.places[r["id"]] = google(r, status)

    def latest(self):
        return self.store.files["reports/latest.md"][0]

    def test_backs_up_before_writing_and_second_run_changes_nothing(self):
        self.close(3)
        self.assertEqual(mr.run(self.store, apply=True)["updates"], 3)
        self.assertEqual(self.events, ["backup", "write"])
        self.assertEqual(mr.run(self.store, apply=True)["updates"], 0)
        self.assertNotIn("state/lock", self.store.files)

    def test_dry_run_writes_nothing(self):
        self.close(3)
        self.assertEqual(mr.run(self.store, apply=False)["updates"], 3)
        self.assertEqual(self.events, [])
        self.assertNotIn("state/seen.json", self.store.files)

    def test_limits_block_the_whole_batch(self):
        for n, status in ((6, "CLOSED_PERMANENTLY"), (11, "CLOSED_TEMPORARILY")):
            self.close(n, status)
            with self.assertRaises(rc.RefreshAborted):
                mr.run(self.store, apply=True)
            self.assertEqual(self.events, [])
            self.assertIn("為什麼沒有寫入", self.latest())
            self.assertNotIn("state/lock", self.store.files)

    def test_two_percent_limit_applies_to_a_small_table(self):
        del self.rows[100:]
        self.close(3)
        with self.assertRaises(rc.RefreshAborted):
            mr.run(self.store, apply=True)

    def test_simulation_never_writes(self):
        self.assertEqual(mr.run(self.store, apply=True, simulate_closed=2)["updates"], 2)
        with self.assertRaises(rc.RefreshAborted):
            mr.run(self.store, apply=True, simulate_closed=6)
        self.assertIn("模擬測試", self.latest())
        self.assertEqual(self.events, [])

    def test_failed_backup_stops_the_write(self):
        self.close(1)
        with mock.patch.object(mr, "dump_all", side_effect=OSError("disk")), self.assertRaises(OSError):
            mr.run(self.store, apply=True)
        self.assertEqual(self.events, [])

    def test_only_one_run_at_a_time_but_a_dead_lock_expires(self):
        self.store.create("state/lock", "other")
        with self.assertRaises(mr.Locked):
            mr.run(self.store, apply=True)
        self.assertEqual(self.events, [])
        text, gen, _ = self.store.files["state/lock"]
        self.store.files["state/lock"] = (text, gen, datetime.now(timezone.utc) - mr.LOCK_TTL - timedelta(minutes=1))
        mr.run(self.store, apply=True)
        self.assertNotIn("state/lock", self.store.files)

    def test_review_items_are_marked_new_only_once(self):
        r = self.rows[0]
        self.places[r["id"]] = google(r, at=TAICHUNG)
        self.assertEqual(mr.run(self.store, apply=True)["new_items"], 1)
        self.assertIn("【新】", self.latest())
        self.assertEqual(mr.run(self.store, apply=True)["new_items"], 0)
        self.assertNotIn("【新】", self.latest())


class Ambiguous(unittest.TestCase):
    def plan(self, row, place):
        return rc.build_plan([row], {row["id"]: place} if place != "failed" else {}, {}, INDEX)

    def test_status_of_another_place_is_only_reported(self):
        r = cafe(1)
        for place, kind in (
            (google(r, "CLOSED_PERMANENTLY", at=TAICHUNG), "review:status_of_other_place"),
            (google(r, "CLOSED_PERMANENTLY", name="Totally Different Bistro"), "review:renamed"),
            (None, "review:place_id_gone"),
            ("failed", "review:lookup_failed"),
        ):
            plan = self.plan(r, place)
            self.assertEqual(plan.updates, {}, kind)
            self.assertIn(kind, plan.log)

    def test_hidden_rows_are_never_reopened(self):
        for status in ("permanently_closed", "not_found"):
            r = cafe(1, status)
            self.assertEqual(self.plan(r, google(r)).updates, {})

    def test_report_does_not_quote_google(self):
        r = cafe(1)
        plan = self.plan(r, google(r, "CLOSED_PERMANENTLY", name="Totally Different Bistro", at=TAICHUNG))
        self.assertNotIn("Bistro", json.dumps(plan.log))


class PlacesLookups(unittest.TestCase):
    def fetch(self, handler, n=40, **kw):
        client = httpx.Client(transport=httpx.MockTransport(handler))
        with mock.patch.object(rc.settings, "google_places_api_key", "k"), \
                mock.patch.object(rc.httpx, "Client", return_value=client), mock.patch.object(rc.time, "sleep"):
            return rc.fetch_places([cafe(i) for i in range(n)], **kw)

    def test_outage_aborts(self):
        with self.assertRaises(rc.RefreshAborted):
            self.fetch(lambda req: httpx.Response(503))

    def test_call_cap_includes_retries(self):
        seen = []
        with self.assertRaises(rc.RefreshAborted):
            self.fetch(lambda req: seen.append(1) or httpx.Response(500), max_calls=50)
        self.assertEqual(len(seen), 50)
        with self.assertRaises(rc.RefreshAborted):
            self.fetch(lambda req: self.fail("should not call"), max_calls=39)

    def test_gone_differs_from_failed(self):
        def handler(req):
            return httpx.Response({"P1": 404, "P2": 403}.get(req.url.path.split("/")[-1], 200), json={})

        places, calls = self.fetch(handler)
        self.assertIsNone(places["c1"])
        self.assertNotIn("c2", places)
        self.assertEqual(calls, 40)


class Candidates(unittest.TestCase):
    def test_known_chain_and_repeated_cafes_are_dropped(self):
        rows = [cafe(1, "permanently_closed", name="老店咖啡", cafe_nomad_id="n1")]
        found = [
            Candidate("nomad:n1", "改過名字", "", HERE, ""),
            Candidate("osm:node/1", "老店咖啡", "", HERE, ""),
            Candidate("osm:node/2", "星巴克", "", HERE, ""),
            Candidate("osm:node/3", "新店", "", HERE, ""),
            Candidate("nomad:n2", "新店", "", HERE, ""),
            Candidate("osm:node/4", "外縣市", "", TAICHUNG, ""),
        ]
        self.assertEqual([c.key for c in unseen(found, rows, rc.decode_point)], ["osm:node/3"])


if __name__ == "__main__":
    unittest.main()
