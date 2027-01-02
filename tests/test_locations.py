"""Regression tests for "address is right, marker is wrong".

    uv run python -m unittest discover -s tests
"""

import os
import struct
import unittest
from unittest import mock

os.environ.setdefault("SUPABASE_URL", "http://localhost")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "test")

from coffee_pocket.agents.enrich import google_scraper  # noqa: E402
from coffee_pocket.agents.prepare.refresh_cafes import build_plan, check_guards  # noqa: E402
from coffee_pocket.agents.shared.doorplate import (  # noqa: E402
    DoorplateIndex, checked_location, distance_m, parse_address, twd97_to_wgs84,
)
from coffee_pocket.agents.shared.places_lookup import address_conflict_m  # noqa: E402
from coffee_pocket.agents.sources.cafenomad import new_cafe_rows  # noqa: E402
from coffee_pocket.agents.sources.tainan_list import parse_place_url  # noqa: E402

# Real rows from the Tainan doorplate dataset.
CSV = """\
67000,6703400,北華里,17,忠義路三段,,,,６８號,168580.01,2544536.01
67000,6703700,南美里,7,民權路二段,,,,１１８號一樓之１,168336.08,2543952.44
67000,6703700,五條港里,3,民權路三段,,,,５５號,167802.72,2544114.05
67000,6703100,東橋里,9,東橋十街,,８８巷,１弄,６號,171396.04,2546914.35
67000,6701500,十份里,3,,十份,,,４５號,158456.82,2554856.95
67000,6703000,楠坑里,3,,楠坑,,,１２號,183768.29,2535608.28
67000,6703000,楠坑里,2,,樹子林,,,１２號,184873.64,2536948.25
67000,6702300,豐里里,8,,豐里,,,８９之１６號,192567.74,2559483.86
67000,6700600,高原里,5,,高原,,,１０９之１７號,199562.21,2575488.36
"""
INDEX = DoorplateIndex(line.split(",") for line in CSV.splitlines())

TEA37_ADDR = "台南市北區忠義路三段68號1樓"
TEA37_TRUE = (23.000292378, 120.205769898)  # same plate via pyproj EPSG:3826→4326
TEA37_NOMAD = (22.9973, 120.200721)  # what Cafe Nomad serves, by 西門圓環
FOLLOW1_ADDR = "台南市中西區民權路二段118號"
FOLLOW2_ADDR = "臺南市中西區民權路三段55號"
FOLLOW1_NOMAD = (22.9948241, 120.2033048)


def point_hex(lat, lng):
    return "0101000020E6100000" + struct.pack("<dd", lng, lat).hex()


def row(**kw):
    base = {
        "id": "a", "name": "叁七茶房(37茶房)", "address": TEA37_ADDR, "google_place_id": "P1",
        "location": point_hex(*TEA37_NOMAD), "business_status": "operational", "duplicate_of": None, "slug": "x",
    }
    return {**base, **kw}


def place(name="叁七茶房(37茶房)", at=TEA37_TRUE, status="OPERATIONAL"):
    return {
        "id": "P1", "displayName": {"text": name}, "businessStatus": status,
        "location": {"latitude": at[0], "longitude": at[1]},
    }


class Doorplate(unittest.TestCase):
    def test_projection(self):
        self.assertLess(distance_m(twd97_to_wgs84(168580.01, 2544536.01), TEA37_TRUE), 15)

    def test_address_spellings(self):
        for text in (TEA37_ADDR, "704臺南市北區北華里忠義路三段68號", "台南市北區忠義路3段６８號", "704台南市北区北华里忠義路三段68號1樓"):
            self.assertIsNotNone(INDEX.locate(text), text)
        a = parse_address("710臺南市永康區東橋里東橋十街88巷1弄6號")
        self.assertEqual((a.road, a.lane, a.alley, a.number), ("東橋十街", "88", "1", 6))
        self.assertIsNone(INDEX.locate("臺南市安平區安億橋"))

    def test_village_only_address_needs_unique_match(self):
        self.assertIsNotNone(INDEX.locate("台南市七股區十份里45號"))
        self.assertIsNone(INDEX.locate("臺南市龍崎區楠坑里12號"))  # two settlements, same number

    def test_village_ending_in_li_parses_cleanly(self):
        hit = INDEX.locate("臺南市玉井區豐里里豐里89之16號")
        self.assertIsNotNone(hit)
        self.assertEqual(hit.precision, "exact")


class RootCauseWrongSourceCoordinates(unittest.TestCase):
    def test_bad_source_coordinate_is_replaced(self):
        point, origin = checked_location(TEA37_ADDR, TEA37_NOMAD, INDEX)
        self.assertEqual(origin, "doorplate")
        self.assertLess(distance_m(point, TEA37_TRUE), 15)

    def test_good_source_coordinate_is_kept(self):
        self.assertEqual(checked_location(TEA37_ADDR, TEA37_TRUE, INDEX), (TEA37_TRUE, "source"))

    def test_outside_tainan_is_rejected(self):
        self.assertEqual(checked_location("苗栗縣卓蘭鎮西坪路43-15號", (24.33, 120.83), INDEX), (None, "rejected"))

    def test_cafenomad_import(self):
        item = {"id": "n1", "name": "叁七茶房", "address": TEA37_ADDR, "latitude": "22.99730000", "longitude": "120.20072100"}
        (new,) = new_cafe_rows([item], set(), INDEX)
        lng, lat = map(float, new["location"].split("(")[1].rstrip(")").split())
        self.assertLess(distance_m((lat, lng), TEA37_TRUE), 15)
        # Re-import must not overwrite a row that has been corrected since.
        self.assertEqual(new_cafe_rows([item], {"n1"}, INDEX), [])

    def test_list_import_uses_pin_not_viewport(self):
        got = parse_place_url("https://www.google.com/maps/place/x/@23.5626562,119.7522975,9z/data=!8m2!3d23.0000416!4d120.2066358!16s")
        self.assertEqual((got["lat"], got["lng"]), (23.0000416, 120.2066358))
        self.assertIsNone(parse_place_url("https://www.google.com/maps/place/x/@23.56,119.75,9z")["lat"])


class RootCauseWrongBranch(unittest.TestCase):
    branch2 = place("花樓咖啡 Follow Coffee 二店", (22.99642, 120.19814))

    def test_other_branch_is_a_conflict(self):
        self.assertGreater(address_conflict_m(self.branch2, FOLLOW1_ADDR, INDEX), 500)
        self.assertIsNone(address_conflict_m(self.branch2, FOLLOW2_ADDR, INDEX))

    def test_scraper_does_not_link_other_branch(self):
        cafe = {"id": "a", "name": "花樓follow_coffee", "address": FOLLOW1_ADDR}
        with mock.patch.object(google_scraper, "find_place", return_value=self.branch2), \
             mock.patch("coffee_pocket.agents.shared.places_lookup.get_index", return_value=INDEX), \
             mock.patch.object(google_scraper, "get_client") as db, \
             self.assertRaises(google_scraper.PlaceAddressConflict):
            google_scraper.resolve_place_id(cafe)
        db.assert_not_called()

    def test_relocation_moves_address_and_marker_together(self):
        r = row(name="花樓咖啡 Follow Coffee 二店", address=FOLLOW1_ADDR, location=point_hex(*FOLLOW1_NOMAD))
        batch = {"relocations": [{"cafe_id": "a", "address": FOLLOW2_ADDR, "kind": "wrong_branch"}]}
        plan = build_plan([r], {"a": self.branch2}, batch, INDEX)
        self.assertEqual(plan.updates["a"]["address"], FOLLOW2_ADDR)
        self.assertIn("location", plan.updates["a"])
        self.assertNotIn("review:address_conflict", plan.log)
        # Without curation: reported, not guessed.
        plan = build_plan([r], {"a": self.branch2}, {}, INDEX)
        self.assertEqual(plan.updates, {})
        self.assertIn("review:address_conflict", plan.log)

    def test_relocation_without_coordinate_is_not_written(self):
        batch = {"relocations": [{"cafe_id": "a", "address": "臺南市東區不存在路1號", "kind": "moved"}]}
        plan = build_plan([row(location=point_hex(*TEA37_TRUE))], {"a": place()}, batch, INDEX)
        self.assertEqual(plan.updates, {})

    def test_good_surveyed_coordinate_is_not_overwritten_by_offset_doorplate(self):
        # Rural doorplate CSV for 高原109之17號 is ~726 m off from the actual building.
        actual = (23.2832255, 120.5012583)
        r = row(
            name="大鋤花間咖啡生態農場 Dachu Coffee Estate",
            address="臺南市東山區高原里高原109之17號",
            location=point_hex(*actual),
        )
        g = place("Dachu Coffee Estate", at=(23.2834, 120.5013))
        plan = build_plan([r], {"a": g}, {}, INDEX)
        self.assertEqual(plan.updates, {})
        self.assertNotIn("review:address_conflict", plan.log)


class Status(unittest.TestCase):
    def status(self, before, place_):
        plan = build_plan([row(business_status=before, location=point_hex(*TEA37_TRUE))], {"a": place_}, {}, INDEX)
        return plan.updates.get("a", {}).get("business_status"), plan

    def test_status_rules(self):
        self.assertEqual(self.status("operational", place(status="CLOSED_PERMANENTLY"))[0], "permanently_closed")
        self.assertEqual(self.status("operational", place(status="CLOSED_TEMPORARILY"))[0], "temporarily_closed")
        self.assertEqual(self.status("temporarily_closed", place())[0], "operational")

    def test_ambiguous_goes_to_review(self):
        for before, place_, kind in [
            ("operational", None, "review:place_id_gone"),
            ("operational", place("別的店", status="CLOSED_PERMANENTLY"), "review:renamed"),
            ("permanently_closed", place(), "review:reopened"),
        ]:
            value, plan = self.status(before, place_)
            self.assertIsNone(value)
            self.assertIn(kind, plan.log)

    def test_guard_blocks_mass_closure(self):
        rows = [row(id=str(i), google_place_id=str(i), location=point_hex(*TEA37_TRUE)) for i in range(4)]
        plan = build_plan(rows, {r["id"]: place(status="CLOSED_PERMANENTLY") for r in rows}, {}, INDEX)
        self.assertTrue(check_guards(plan, rows))


class Additions(unittest.TestCase):
    new = {"name": "花樓咖啡 二店", "address": FOLLOW2_ADDR, "google_place_id": "P2", "source": "web"}

    def test_insert_is_idempotent_and_has_no_invented_data(self):
        r = row(location=point_hex(*TEA37_TRUE))
        plan = build_plan([r], {"a": place()}, {"additions": [self.new]}, INDEX)
        (ins,) = plan.inserts
        self.assertFalse({"business_hours", "google_rating", "photos", "summary_ai"} & ins.keys())
        existing = row(id="b", name=ins["name"], google_place_id="P2", location=r["location"], slug=ins["slug"])
        self.assertEqual(build_plan([r, existing], {"a": place()}, {"additions": [self.new]}, INDEX).inserts, [])

    def test_insert_with_surveyed_point_works_without_doorplate(self):
        r = row(location=point_hex(*TEA37_TRUE))
        rural = {
            "name": "山裏 Plant Vibes Coffee",
            "address": "臺南市白河區關嶺里崩山農路",
            "google_place_id": "P3",
            "source": "openstreetmap",
            "source_url": "https://www.openstreetmap.org/node/12483795972",
            "point": [23.33221, 120.51029],
            "point_source": "https://www.openstreetmap.org/node/12483795972",
        }
        plan = build_plan([r], {"a": place()}, {"additions": [rural]}, INDEX)
        (ins,) = plan.inserts
        self.assertEqual(ins["location"], "SRID=4326;POINT(120.51029 23.33221)")
        self.assertEqual(check_guards(plan, [r]), [])

    def test_insert_with_point_without_source_is_rejected(self):
        r = row(location=point_hex(*TEA37_TRUE))
        no_src = {
            "name": "山裏 Plant Vibes Coffee",
            "address": "臺南市白河區關嶺里崩山農路",
            "google_place_id": "P3",
            "source": "openstreetmap",
            "point": [23.33221, 120.51029],
        }
        plan = build_plan([r], {"a": place()}, {"additions": [no_src]}, INDEX)
        self.assertEqual(plan.inserts, [])
        self.assertIn("review:new_without_doorplate", plan.log)


if __name__ == "__main__":
    unittest.main()
