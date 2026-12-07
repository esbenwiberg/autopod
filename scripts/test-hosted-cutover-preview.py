"""Offline contract for the read-only, non-authorizing cutover preview."""

import base64
from contextlib import redirect_stdout
import copy
import hashlib
import io
import json
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
from unittest.mock import Mock, patch
import zlib


SCRIPTS = Path(__file__).resolve().parent
SCOPE = '["https://example.invalid","subscription","resource","sandbox-group"]'
LIVE = "a" * 40
TARGET = "b" * 40


class AzureFixture:
    def __init__(self):
        self.inventory = []
        self.exact = {}
        self.gets = []

    def list(self):
        return copy.deepcopy(self.inventory)

    def inspect(self, sid):
        self.gets.append(sid)
        return self.exact.get(sid)


class PreviewTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.gate = runpy.run_path(str(SCRIPTS / "hosted-restart-safety.py"))
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.database = Path(cls.tmp.name) / "fixture.db"
        subprocess.run([sys.executable, "-B", str(SCRIPTS / "hosted-restart-safety-fixture.py"),
                        "seed", str(cls.database), "azure-retained"], check=True)

    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.create_function("autopod_paths_overlap", 2, lambda _left, _right: 0)
        self.addCleanup(self.db.close)
        with sqlite3.connect(self.database) as source:
            source.backup(self.db)
        self.provider = AzureFixture()

    def ledger(self):
        return self.gate["preview_ledger"](self.db, SCOPE)

    def capture(self, expected=None):
        ledger, targets, issues = self.ledger()
        azure, provider_issues = self.gate["preview_azure"](self.provider, targets,
                                                          {p["id"] for p in ledger["subjects"]})
        return self.gate["preview_report"]({"host": {"live": LIVE}, "target": TARGET,
                                            "ledger": ledger, "azure": azure},
                                           issues + provider_issues, expected)

    def test_exact_snapshot_matches_but_never_authorizes_restart(self):
        before = self.db.total_changes
        report = self.capture()
        self.assertEqual(report["state"], "snapshot")
        self.assertEqual(len(report["selection"]["azure"]["exact"]), 2)
        ledger = report["selection"]["ledger"]
        self.assertRegex(ledger["fenceEvidenceDigest"], r"^[0-9a-f]{64}$")
        for pod in ledger["subjects"]:
            self.assertNotIn("binding", pod["fence"])
        self.assertEqual(self.db.total_changes, before)
        self.assertEqual(self.capture(report["digest"])["state"], "matches_snapshot")
        self.assertFalse(report["restartAuthorized"])
        self.assertEqual(report["incumbentIdle"], "unverified")

    def test_work_and_selection_drift_refuse(self):
        before = self.capture()["digest"]
        self.db.execute("UPDATE pods SET status='awaiting_input' WHERE execution_target='sandbox'")
        after_status = self.capture(before)
        self.assertEqual(after_status["state"], "blocked")
        self.assertIn("reviewed snapshot changed", after_status["blockers"])
        self.db.execute("UPDATE pods SET lifecycle_generation=lifecycle_generation+1 WHERE execution_target='sandbox'")
        after_generation = self.capture()
        self.assertEqual(after_generation["state"], "blocked")
        self.assertTrue(any("exact disposal fence" in reason for reason in after_generation["blockers"]))

    def test_new_pod_outside_blocking_statuses_changes_match(self):
        before = self.capture()["digest"]
        self.db.execute("""INSERT INTO pods(id,profile_name,task,model,branch,user_id,status)
          VALUES ('new-terminal','fixture','fixture','fixture','fixture','fixture','complete')""")
        self.assertEqual(self.capture(before)["blockers"], ["reviewed snapshot changed"])

    def test_ledger_keeps_idless_reviewer_visible_not_settled(self):
        pod = self.db.execute("SELECT id FROM pods WHERE execution_target='sandbox'").fetchone()[0]
        self.db.execute("""INSERT INTO isolated_reviewer_runs
          (id,pod_id,lifecycle_generation,configuration_digest,account_id,runtime,model,
           execution_target,state,cleanup,allocation_attempted,created_at,updated_at)
          VALUES ('review-no-id',?,1,'fixture','fixture','codex','fixture','sandbox',
            'failed','uncertain',1,'2026-01-01','2026-01-01')""", (pod,))
        subject = next(p for p in self.capture()["selection"]["ledger"]["subjects"] if p["id"] == pod)
        self.assertIn("open or external reviewer", subject["holds"])
        self.assertEqual(subject["reviewers"][0]["id"], "review-no-id")
        self.assertIsNone(subject["reviewers"][0]["container_id"])

    def test_live_and_unattributed_azure_resources_block(self):
        _, targets, _ = self.ledger()
        sid, owner = next(iter(targets.items()))
        row = {"id": sid, "state": "Running", "labels": {"podId": owner, "managedBy": "autopod"}}
        self.provider.inventory = [row]
        self.provider.exact = {sid: row}
        report = self.capture()
        self.assertEqual(report["state"], "blocked")
        self.assertTrue(any("not stopped" in r for r in report["blockers"]))
        self.provider.inventory = [{**row, "id": "20000000-0000-0000-0000-000000000001", "state": "Stopped"}]
        self.provider.exact = {}
        self.assertTrue(any("unexpected Azure allocation" in r for r in self.capture()["blockers"]))

    def test_listing_omission_cannot_substitute_for_exact_absence(self):
        _, targets, _ = self.ledger()
        sid, owner = next(iter(targets.items()))
        self.provider.exact = {sid: {"id": sid, "state": "Stopped",
                                    "labels": {"podId": owner, "managedBy": "autopod"}}}
        self.assertTrue(any("Azure inventory disagrees" in r for r in self.capture()["blockers"]))

    def test_scope_mismatch_refuses_before_any_provider_read(self):
        with self.assertRaisesRegex(self.gate["Refusal"], "Azure allocation scope differs"):
            self.gate["preview_ledger"](self.db, SCOPE.replace("sandbox-group", "other-group"))
        self.assertEqual(self.provider.gets, [])

    def test_health_requires_full_queue_evidence(self):
        health = self.gate["preview_health"]
        response = {"status": "ok", "release": {"commitSha": LIVE, "dirty": False}}
        fetch = Mock(side_effect=[response, {**response, "queue": {"active_sessions": 0, "queued_sessions": 1}}])
        with patch.dict(health.__globals__, {"preview_get": fetch}):
            with self.assertRaisesRegex(self.gate["Refusal"], "daemon queue evidence unavailable"):
                health(LIVE, 1)
            self.assertEqual(health(LIVE, 1), [0, 1])
        self.assertTrue(all(call[0][0] == "http://127.0.0.1:3100/health?detail=full"
                            for call in fetch.call_args_list))

    def test_cutover_does_not_infer_exact_absence_from_http_200_null(self):
        fetch = self.gate["preview_get"]
        response = Mock(status=200)
        response.read.return_value = b"null"
        with patch("urllib.request.build_opener") as build:
            build.return_value.open.return_value.__enter__.return_value = response
            with self.assertRaisesRegex(self.gate["Refusal"], "invalid exact Azure resource response"):
                fetch("https://example.invalid/sandboxes/exact", {}, time.monotonic() + 1, 200,
                      exact_absence=True)

    def test_same_category_custody_change_invalidates_reviewed_digest(self):
        pod = self.db.execute("SELECT id FROM pods WHERE execution_target='sandbox'").fetchone()[0]
        self.db.execute("""INSERT INTO github_operations
            (pod_id,operation_key,request_digest,operation,repository_id,snapshot_digest,
             snapshot_rule_id,ceiling_rule_id,state,created_at,updated_at)
            VALUES (?,'fixture-key','fixture-request','fixture-op','fixture-repo','fixture-snapshot',
                    'fixture-rule','fixture-ceiling','sending','2026-01-01','2026-01-01')""", (pod,))
        before = self.capture()
        self.assertEqual(before["state"], "snapshot")
        subject = next(p for p in before["selection"]["ledger"]["subjects"] if p["id"] == pod)
        self.assertIn("unsettled GitHub operation", subject["holds"])
        self.db.execute("UPDATE github_operations SET state='uncertain' WHERE pod_id=?", (pod,))
        self.assertEqual(self.capture(before["digest"])["blockers"], ["reviewed snapshot changed"])

    def test_disposal_receipt_change_invalidates_reviewed_digest(self):
        pod = self.db.execute("SELECT id FROM pods WHERE execution_target='sandbox'").fetchone()[0]
        key = self.db.execute("SELECT request_key FROM operator_disposal_intents WHERE pod_id=?",
                              (pod,)).fetchone()[0]
        before = self.capture()
        self.db.execute("""INSERT INTO operator_disposal_events
            (pod_id,request_key,kind,evidence,recorded_at)
            VALUES (?,?,'diagnostic','{"message":"fixture"}','2026-01-02')""", (pod, key))
        self.assertEqual(self.capture(before["digest"])["blockers"], ["reviewed snapshot changed"])

    def test_disposal_claim_needs_independent_scoped_identity(self):
        pod = self.db.execute("SELECT id FROM pods WHERE execution_target='sandbox'").fetchone()[0]
        key = self.db.execute("SELECT request_key FROM operator_disposal_intents WHERE pod_id=?",
                              (pod,)).fetchone()[0]
        evidence = json.dumps({"scope": SCOPE, "sandboxIds": ["20000000-0000-0000-0000-000000000001"]})
        self.db.execute("""INSERT INTO operator_disposal_events
            (pod_id,request_key,kind,evidence,recorded_at)
            VALUES (?,?,'sandbox-execution-closed',?,'2026-01-02')""", (pod, key, evidence))
        report = self.capture()
        self.assertIn(pod + ": unbound Azure execution identity", report["blockers"])
        self.assertIsNone(report["digest"])
        self.assertNotIn("20000000-0000-0000-0000-000000000001", self.provider.gets)

    def test_exact_provider_code_not_generic_404(self):
        fetch = self.gate["preview_get"]
        with patch("urllib.request.build_opener") as build:
            client = build.return_value
            for payload, expected in ((b'{"title":"NotFound","status":404}', False),
                                      (b'{"title":"SandboxNotFound","status":404}', True)):
                url = "https://example.invalid/sandboxes/exact"
                client.open.side_effect = urllib.error.HTTPError(url, 404, "fixture", {}, io.BytesIO(payload))
                if expected:
                    self.assertIsNone(fetch(url, {}, time.monotonic() + 1, 200, exact_absence=True))
                else:
                    with self.assertRaisesRegex(self.gate["Refusal"], "exact Azure absence is unverified"):
                        fetch(url, {}, time.monotonic() + 1, 200, exact_absence=True)
                self.assertEqual(client.open.call_args[0][0].get_method(), "GET")

    def test_live_queue_and_docker_refuse_the_preview(self):
        collect = self.gate["collect_cutover_preview"]
        args = ("111", LIVE, TARGET, json.loads(SCOPE), "principal", self.database, Path("/fixture.sock"))
        docker = Mock()
        docker.identity.return_value = ((0, 0, "engine"), 1, 0)
        cid = "a" * 64
        docker.inventory.return_value = {cid}
        host = {"queue": [1, 0]}
        registry = {"preview_host": Mock(return_value=host), "Docker": Mock(return_value=docker),
                    "CutoverAzure": Mock(return_value=self.provider)}
        with patch.dict(collect.__globals__, registry):
            _, issues = collect(*args)
            self.assertIn("daemon queue is not empty", issues)
            docker.inspect_exited.assert_called_once_with(cid)
            docker.inventory.side_effect = self.gate["Refusal"]("local Docker inventory contains non-exited work")
            self.provider.gets.clear()
            with self.assertRaisesRegex(self.gate["Refusal"], "non-exited work"):
                collect(*args)
            self.assertEqual(self.provider.gets, [])

    def test_process_or_queue_drift_after_provider_gets_refuses(self):
        collect = self.gate["collect_cutover_preview"]
        docker = Mock()
        docker.identity.return_value = ((0, 0, "engine"), 0, 0)
        docker.inventory.return_value = set()
        registry = {"preview_host": Mock(side_effect=[{"pid": "111", "queue": [0, 0]},
                                                      {"pid": "112", "queue": [0, 0]}]),
                    "Docker": Mock(return_value=docker), "CutoverAzure": Mock(return_value=self.provider)}
        with patch.dict(collect.__globals__, registry):
            snapshot, issues = collect("111", LIVE, TARGET, json.loads(SCOPE), "principal",
                                       self.database, Path("/fixture.sock"))
        report = self.gate["preview_report"](snapshot, issues, None)
        self.assertIn("incumbent identity or queue changed during preview", report["blockers"])
        self.assertEqual(report["state"], "blocked")
        self.assertIsNone(report["digest"])
        self.assertEqual(len(self.provider.gets), 2)

    def test_committed_database_drift_never_yields_a_digest(self):
        collect = self.gate["collect_cutover_preview"]
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "fixture.db"
            writer = sqlite3.connect(path)
            self.addCleanup(writer.close)
            self.db.backup(writer)
            self.assertEqual(writer.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
            writer.execute("PRAGMA user_version=1")  # Materialize WAL and SHM before the read-only connection.
            writer.commit()
            docker = Mock()
            docker.identity.return_value = ((0, 0, "engine"), 0, 0)
            docker.inventory.return_value = set()

            def provider_list():
                writer.execute("UPDATE pods SET status='awaiting_input' WHERE execution_target='sandbox'")
                writer.commit()
                return []

            self.provider.list = provider_list
            registry = {"preview_host": Mock(return_value={"queue": [0, 0]}),
                        "Docker": Mock(return_value=docker), "CutoverAzure": Mock(return_value=self.provider)}
            with patch.dict(collect.__globals__, registry):
                snapshot, issues = collect("111", LIVE, TARGET, json.loads(SCOPE), "principal",
                                           path, Path("/fixture.sock"))
        report = self.gate["preview_report"](snapshot, issues, None)
        self.assertIn("database changed during preview", report["blockers"])
        self.assertIsNone(report["digest"])

    def test_run_command_encoding_preserves_digest_or_refuses_oversize(self):
        emit = self.gate["preview_output"]
        compressible = self.capture()
        selection = {**compressible["selection"],
                     "many": [hashlib.sha256(str(n).encode()).hexdigest() for n in range(600)]}
        large = self.gate["preview_report"](selection, ["database changed during preview"], None)
        for original, allowed in ((compressible, True), (large, False)):
            with redirect_stdout(io.StringIO()) as buff:
                self.assertEqual(emit(original, True), allowed)
            line = buff.getvalue().strip()
            self.assertTrue(line.startswith("CUTOVER_PREVIEW_ZLIB_BASE64="))
            value = json.loads(zlib.decompress(base64.b64decode(line.split("=", 1)[1], validate=True)))
            self.assertLess(len(line), 3600)
            if allowed:
                self.assertEqual(value, original)
            else:
                self.assertEqual(value["state"], "blocked")
                self.assertIsNone(value["selection"])
                self.assertIsNone(value["digest"])
                self.assertIn("database changed during preview", value["blockers"])
                self.assertEqual(value["diagnosticSummary"]["knownAzure"], 2)
                self.assertEqual(len(value["diagnosticSummary"]["subjects"]),
                                 len(compressible["selection"]["ledger"]["subjects"]))

    def test_provider_inventory_drift_blocks(self):
        changed = [{"id": "20000000-0000-0000-0000-000000000001", "state": "Stopped", "labels": {}}]
        with patch.object(self.provider, "list", side_effect=[[], changed]):
            self.assertIn("Azure inventory changed during preview", self.capture()["blockers"])


if __name__ == "__main__":
    unittest.main()
