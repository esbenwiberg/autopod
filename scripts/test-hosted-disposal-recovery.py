"""Ordinary gate consumption of the recovery producer's immutable SQLite events."""
import json
from pathlib import Path
import runpy
import sqlite3
import unittest

GATE = runpy.run_path(str(Path(__file__).with_name('hosted-restart-safety.py')))
SID = '12345678-0000-0000-0000-000000000001'
OTHER = '12345678-0000-0000-0000-000000000002'
NOW = '2026-01-01T00:00:00Z'
ACTOR = {'type': 'human', 'userId': 'operator'}


class RecoveryEvidence(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.execute('CREATE TABLE operator_disposal_events (sequence INTEGER PRIMARY KEY,'
                        'pod_id TEXT,request_key TEXT,kind TEXT,evidence TEXT)')
        self.requests = {'key': 'kill'}

    def event(self, kind, value, key='key', pod='pod'):
        return self.db.execute('INSERT INTO operator_disposal_events VALUES(NULL,?,?,?,?)',
                               (pod, key, kind, json.dumps(value))).lastrowid

    def request(self, key='key', pod='pod', **overrides):
        return self.event('verification-requested-v1', dict({
            'requestedBy': ACTOR, 'bindingHash': '2' * 64, 'scope': 'scope',
            'operation': 'azure-execution', 'resourceIds': [SID]}, **overrides), key, pod)

    def proof(self, seq, kind='sandbox-execution-closed'):
        self.event(kind, {'observedBy': {'type': 'daemon-recovery', 'authoritySequence': seq},
                          'observedAt': NOW, 'proof': 'azure-sandboxes-absent',
                          'scope': 'scope', 'sandboxIds': [SID]})

    def qualify(self, ordinary=True):
        return GATE['azure_disposal_events'](self.db, {'pod': 'pod'}, self.requests,
            {'id': 'pod', 'lifecycle_generation': 1}, 'scope', {SID}, ordinary)[0]

    def test_exact_recovered_closure_including_crash_before_finish(self):
        seq = self.request()
        self.proof(seq)
        self.assertTrue(self.qualify())
        self.event(f'verification-finished:{seq}', {})
        self.assertTrue(self.qualify())
        with self.assertRaises(GATE['Refusal']):
            self.qualify(False)

    def test_unattributed_legacy_target_list_remains_history_only(self):
        old = {'scope': 'scope', 'sandboxIds': [SID]}
        self.event('sandbox-execution-closed', old)
        self.assertFalse(self.qualify())
        self.event('sandbox-execution-closed', {**old, 'validationBinding': '[{"id":"v"}]'})
        with self.assertRaises(GATE['Refusal']):
            self.qualify()

    def test_request_finish_and_partial_absence_are_not_closure(self):
        seq = self.request()
        with self.assertRaises(GATE['Refusal']):
            self.qualify()
        self.event(f'verification-finished:{seq}', {})
        self.assertFalse(self.qualify())
        self.proof(seq, 'azure-subject-absent')
        with self.assertRaises(GATE['Refusal']):
            self.qualify()

    def test_stale_foreign_malformed_wrong_or_superseded_authority(self):
        for args, diff, finished in [
            ({'pod': 'other'}, 0, False), ({'key': 'other'}, 0, False),
            ({'scope': 'another'}, 0, False), ({'operation': 'azure-subject'}, 0, False),
            ({'resourceIds': [OTHER]}, 0, False), ({'requestedBy': {'type': 'daemon'}}, 0, False),
            ({'bindingHash': ''}, 0, False), ({}, 1, False), ({}, 0, True),
        ]:
            with self.subTest(args=args, diff=diff, finished=finished):
                self.db.execute('DELETE FROM operator_disposal_events')
                seq = self.request(**args)
                if finished:
                    self.event(f'verification-finished:{seq}', {})
                self.proof(seq + diff)
                with self.assertRaises(GATE['Refusal']):
                    self.qualify()

    def test_new_same_target_request_supersedes_interrupted_verification_not_its_proof(self):
        for use in ('new', 'old', 'pending', 'different-target'):
            with self.subTest(use=use):
                self.db.execute('DELETE FROM operator_disposal_events')
                old = self.request()
                new = self.request(resourceIds=[OTHER] if use == 'different-target' else [SID])
                if use != 'pending':
                    self.proof(old if use == 'old' else new)
                if use == 'new':
                    self.assertTrue(self.qualify())
                else:
                    with self.assertRaises(GATE['Refusal']):
                        self.qualify()

    def test_modern_recovery_keeps_exact_selection_and_dispatch_checks(self):
        self.requests = {'key': 'azure-sandbox-kill'}
        seq = self.event('azure-selection-v1', {'podId': 'pod','generation': 1,'scope':'scope',
            'liveIds':[SID], 'sandboxIds':[SID], 'bindingHash':'a'*64})
        self.event('azure-delete:'+SID, {'sandboxId': SID, 'scope': 'scope'})
        self.event('absent:'+SID, {'observedAt': NOW, 'target': SID,
            'observedBy': {'type':'daemon-recovery','authoritySequence': seq}})
        self.proof(seq, 'azure-sandbox-deletion-verified')
        self.assertTrue(self.qualify())
        self.db.execute("DELETE FROM operator_disposal_events WHERE kind LIKE 'azure-delete:%'")
        with self.assertRaises(GATE['Refusal']):
            self.qualify()

    def test_docker_authority_is_bound_to_engine_operation_and_all_ids(self):
        ids = ['a' * 64, 'b' * 64]
        evidence = {'observedAt': NOW, 'observedBy': {'type':'daemon-recovery','authoritySequence':1}}
        journal = GATE['VerificationJournal']('engine', local=True)
        journal.bookkeeping({'request_key':'key','kind':'verification-requested-v1','sequence':1},
            {'operation':'docker-execution','scope':'engine','resourceIds':ids,
             'requestedBy':ACTOR,'bindingHash':'c'*64})
        row = {'request_key':'key', 'sequence':2}
        with self.assertRaises(GATE['Refusal']):
            journal.observed(row, evidence, 'docker-execution', ids[:1], True)
        with self.assertRaises(GATE['Refusal']):
            journal.require_settled()
        self.assertTrue(journal.observed(row, evidence, 'docker-execution', ids, True))
        journal.require_settled()


if __name__ == '__main__':
    unittest.main()
