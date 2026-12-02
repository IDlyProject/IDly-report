import base64
import csv
import io
import json
import os
import unittest
from unittest.mock import patch

# .env의 실제 DB(팀 공용)에 붙지 않게 app을 불러오기 전에 비운다
os.environ["DATABASE_URL"] = ""
os.environ["IDLY_DB"] = ":memory:"

from fastapi.testclient import TestClient  # noqa: E402

import app  # noqa: E402
import db  # noqa: E402

REASON = "한 달 무료 끝나고 볼 게 없어서 손이 안 가게 됐어요"
PROOF = "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8\xff\xe0fake-jpeg").decode()


def svc(name, reason=REASON, proof=PROOF):
    return {"name": name, "reason": reason, "proof": proof}


def entry(**overrides):
    body = {
        "services": [svc(n) for n in ("밀리의서재", "왓챠", "클래스101")],
        "reward": "굿노트",
        "email": "Student@Example.com",
        "privacy": True,
        "share": True,
        "source": {"utm_source": "everytime", "evil": "x"},
    }
    body.update(overrides)
    return body


class PocEntryTest(unittest.TestCase):
    def setUp(self):
        db.conn().execute("DELETE FROM poc_proofs")
        db.conn().execute("DELETE FROM poc_entries")
        app._poc_buckets.clear()
        app._poc_rank_cache["data"] = None
        self.client = TestClient(app.app)

    def test_resubmitting_same_contact_adds_to_one_entry(self):
        self.assertEqual(self.client.post("/api/poc", json=entry()).status_code, 204)
        again = self.client.post("/api/poc", json=entry(email="student@example.com", services=[svc("티빙")], reward="왓챠"))
        self.assertEqual(again.status_code, 204)
        rows = db.poc_entries()
        self.assertEqual(len(rows), 1)  # 구독권은 연락처당 한 번
        self.assertEqual(rows[0]["email"], "student@example.com")
        self.assertEqual([s["name"] for s in json.loads(rows[0]["services"])], ["밀리의서재", "왓챠", "클래스101", "티빙"])
        self.assertEqual(rows[0]["reward"], "왓챠")
        self.assertIsNotNone(db.poc_proof(rows[0]["id"], 3))
        self.assertNotIn("evil", rows[0]["source"])

    def test_one_service_is_enough(self):
        self.assertEqual(self.client.post("/api/poc", json=entry(services=[svc("넷플릭스")])).status_code, 204)

    def test_total_services_per_contact_is_capped(self):
        many = [svc(f"서비스{i}") for i in range(app.POC_MAX_SERVICES)]
        self.assertEqual(self.client.post("/api/poc", json=entry(services=many)).status_code, 204)
        self.assertEqual(self.client.post("/api/poc", json=entry(services=[svc("하나더")])).status_code, 400)

    def test_phone_contact_is_normalized(self):
        ok = self.client.post("/api/poc", json=entry(contact_type="phone", email="010-1234-5678"))
        self.assertEqual(ok.status_code, 204)
        self.assertEqual(db.poc_entries()[0]["email"], "01012345678")
        same = self.client.post("/api/poc", json=entry(contact_type="phone", email="+82 10 1234 5678", services=[svc("티빙")]))
        self.assertEqual(same.status_code, 204)
        self.assertEqual(len(db.poc_entries()), 1)
        bad = self.client.post("/api/poc", json=entry(contact_type="phone", email="12345"))
        self.assertEqual(bad.status_code, 400)

    def test_rejects_short_reason_and_empty_services(self):
        short = entry(services=[svc("A", reason="짧음"), svc("B"), svc("C")])
        self.assertEqual(self.client.post("/api/poc", json=short).status_code, 400)
        self.assertEqual(self.client.post("/api/poc", json=entry(services=[])).status_code, 400)

    def test_reward_is_any_named_subscription(self):
        self.assertEqual(self.client.post("/api/poc", json=entry(reward="직접 적기")).status_code, 400)
        ok = self.client.post("/api/poc", json=entry(reward="직접 적기", reward_other="디즈니+ 스탠다드"))
        self.assertEqual(ok.status_code, 204)
        self.assertEqual(db.poc_entries()[0]["reward"], "디즈니+ 스탠다드")

    def test_each_service_needs_an_image_proof(self):
        missing = entry(services=[svc("A"), svc("B"), svc("C", proof="")])
        self.assertEqual(self.client.post("/api/poc", json=missing).status_code, 400)
        not_image = "data:image/png;base64," + base64.b64encode(b"<html>hi</html>").decode()
        fake = entry(services=[svc("A"), svc("B"), svc("C", proof=not_image)])
        self.assertEqual(self.client.post("/api/poc", json=fake).status_code, 400)
        self.assertEqual(db.poc_entries(), [])

    def test_ranking_starts_with_popular_services_at_zero(self):
        data = self.client.get("/api/poc/ranking").json()
        self.assertEqual(data["participants"], 0)
        self.assertEqual(len(data["services"]), len(app.POC_POPULAR))
        self.assertEqual(data["services"][0], {"name": "유튜브 프리미엄", "domain": "youtube.com", "count": 0})
        self.assertTrue(all(s["count"] == 0 for s in data["services"]))

    def test_ranking_counts_people_merges_aliases_and_shows_new_services(self):
        self.client.post("/api/poc", json=entry(email="a@x.co", services=[svc("밀리의서재"), svc("새서비스"), svc("혼자앱")]))
        self.client.post("/api/poc", json=entry(email="b@x.co", services=[svc("밀리의 서재"), svc("Netflix"), svc("새 서비스")]))
        self.client.post("/api/poc", json=entry(email="c@x.co", services=[svc("밀리"), svc("밀리의서재 "), svc("넷플릭스"), svc("티빙")]))
        rows = self.client.get("/api/poc/ranking").json()["services"]
        names = [r["name"] for r in rows]
        self.assertEqual(rows[0], {"name": "밀리의서재", "domain": "millie.co.kr", "count": 3})
        self.assertEqual(rows[1]["name"], "넷플릭스")
        self.assertEqual(rows[1]["count"], 2)
        self.assertIn({"name": "새서비스", "domain": "", "count": 2}, rows)
        self.assertIn({"name": "혼자앱", "domain": "", "count": 1}, rows)
        # 후기가 있는 서비스는 0명인 기본 목록보다 위에 온다
        self.assertLess(names.index("혼자앱"), names.index("유튜브 프리미엄"))

    def test_closed_after_deadline(self):
        from datetime import datetime, timedelta, timezone
        with patch.object(app, "POC_DEADLINE", datetime.now(timezone.utc) - timedelta(seconds=1)):
            self.assertEqual(self.client.post("/api/poc", json=entry()).status_code, 410)
        self.assertEqual(db.poc_entries(), [])
        self.assertEqual(self.client.get("/api/config").json()["poc"]["deadline"], "2026-12-06T23:59:00+09:00")

    def test_requires_both_consents(self):
        self.assertEqual(self.client.post("/api/poc", json=entry(share=False)).status_code, 400)

    def test_honeypot_is_dropped_silently(self):
        self.assertEqual(self.client.post("/api/poc", json=entry(website="spam")).status_code, 204)
        self.assertEqual(db.poc_entries(), [])

    def test_export_needs_token(self):
        self.client.post("/api/poc", json=entry())
        with patch.object(app, "POC_ADMIN_TOKEN", ""):
            self.assertEqual(self.client.get("/api/poc/export?token=").status_code, 404)
        with patch.object(app, "POC_ADMIN_TOKEN", "secret"):
            self.assertEqual(self.client.get("/api/poc/export?token=wrong").status_code, 404)
            res = self.client.get("/api/poc/export?token=secret")
        self.assertEqual(res.status_code, 200)
        rows = list(csv.DictReader(io.StringIO(res.text.lstrip("\ufeff"))))
        self.assertEqual([r["service"] for r in rows], ["밀리의서재", "왓챠", "클래스101"])
        self.assertEqual(rows[0]["utm_source"], "everytime")
        proof_path = rows[1]["proof_url"].split("testserver", 1)[1]
        self.assertEqual(self.client.get(proof_path.replace("token=secret", "token=no")).status_code, 404)
        with patch.object(app, "POC_ADMIN_TOKEN", "secret"):
            img = self.client.get(proof_path)
        self.assertEqual(img.status_code, 200)
        self.assertEqual(img.headers["content-type"], "image/jpeg")
        self.assertTrue(img.content.startswith(b"\xff\xd8\xff"))


if __name__ == "__main__":
    unittest.main()
