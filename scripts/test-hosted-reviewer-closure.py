"""Offline ordinary restart gate: an exact reviewer absence isn't a usage settlement."""

import json
from pathlib import Path
import runpy
import shutil
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch


SCRIPTS = Path(__file__).resolve().parent
FIXTURE = runpy.run_path(str(SCRIPTS / 'hosted-restart-safety-fixture.py'))
GATE = runpy.run_path(str(SCRIPTS / 'hosted-restart-safety.py'))
PID, RID, CID = 'inventory-held', 'review-fixture', '1' * 64
DIGEST = 'sha256:' + '8' * 64
ENGINE, NOW = FIXTURE['ENGINE'], FIXTURE['NOW']
BINDING = json.dumps(['docker', ENGINE, CID])


class ReviewerGateTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.template = Path(tmp.name) / 'template.db'
        FIXTURE['seed'](cls.template, 'ordinary')
        with sqlite3.connect(cls.template) as db:
            launch = {'digest': DIGEST, 'intent': 'task', 'worker': None, 'requiredSidecarIds': [],
                      'resolvedExecution': {'target': 'local', 'sidecars': {}}, 'execution': {'target': 'local'}}
            db.execute('INSERT INTO pod_launch_snapshots VALUES (?,?,?,NULL,?,?)',
                       (PID, DIGEST, json.dumps(launch), DIGEST, NOW))
            db.execute('UPDATE pods SET launch_config_digest=? WHERE id=?', (DIGEST, PID))

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'db'
        shutil.copyfile(self.template, self.path)
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        # Original current and historical worker resources, independent of RID.
        self.owners = dict((cid, pid) for pid, cid in FIXTURE['PODS'].items())
        self.owners.update({'e' * 64: 'legacy-replaced-one', 'f' * 64: 'legacy-replaced-two'})
        self.inventory = dict.fromkeys(self.owners, 'exited')
        self.absence = (404, {'message': 'No such container: ' + CID})

    def reviewer(self, **overrides):
        row = dict(id=RID, pod_id=PID, lifecycle_generation=1, configuration_digest=DIGEST,
                   account_id='account', runtime='codex', model='fixture', execution_target='local',
                   container_id=CID, created_at=NOW, updated_at=NOW, state='uncertain', cleanup='clean',
                   bridge_create_state='returned', allocation_attempted=1, docker_resource_key=BINDING)
        row.update(overrides)
        self.db.execute('INSERT INTO isolated_reviewer_runs (' + ','.join(row) + ') VALUES (' +
                        ','.join('?' for _ in row) + ')', list(row.values()))

    def qualify(self, *, changed_engine=False, force_scope=''):
        self.db.commit()
        seen = []

        def response():
            route = seen[-1]
            status = 200
            if route == '/containers/json?all=1':
                value = [{'Id': cid, 'State': state} for cid, state in self.inventory.items()]
            elif route == '/containers/' + CID + '/json':
                status, value = self.absence
            else:
                self.assertRegex(route, r'^/containers/[a-f0-9]{64}/json$')
                cid = route.split('/')[2]
                value = {'Id': cid, 'State': dict(Status='exited', Pid=0, Running=False, Paused=False,
                                                  Restarting=False, Dead=False),
                         'Config': {'Env': ['POD_ID=' + self.owners[cid]], 'Labels': {}},
                         'HostConfig': {'Privileged': False, 'VolumesFrom': None, 'RestartPolicy': {'Name': 'no'},
                                        'PidMode': '', 'IpcMode': '', 'NetworkMode': ''}}
            body = json.dumps(value).encode()
            return Mock(status=status, length=len(body), read=Mock(return_value=body))

        docker = GATE['Docker'](Path('/unused'))
        docker.request = lambda method, route: seen.append(route) if method == 'GET' else self.fail(method)
        docker.getresponse = response
        identity = ((1, 2, ENGINE), len(self.inventory), 0)
        docker.identity = Mock(side_effect=[identity, ((1, 3, 'changed'), len(self.inventory), 0)
                                            if changed_engine else identity])
        gate = GATE['vm_count']
        with patch.dict(gate.__globals__, Docker=lambda _: docker, service_config=lambda *_: 1):
            result = gate('1', str(self.path), '/unused', PID, '', 'preflight', force_scope)
        return result, seen

    def test_exact_absence_qualifies_execution_not_accounting(self):
        self.reviewer()
        read = 'SELECT state,cleanup,input_tokens,output_tokens,usage_basis,reconciled_at FROM isolated_reviewer_runs'
        before = self.db.execute(read).fetchall()
        self.assertEqual(before, [('uncertain', 'clean', None, None, None, None)])
        result, seen = self.qualify()
        self.assertEqual(result, 0)
        self.assertEqual(seen.count('/containers/' + CID + '/json'), 1)
        self.assertEqual(self.db.execute(read).fetchall(), before)

    def test_legacy_and_migrated_unknown_stay_blocked(self):
        self.reviewer(docker_resource_key=None)
        for suffix in ('immutable', 'no_delete', 'no_replace'):
            self.db.execute('DROP TRIGGER reviewer_docker_binding_' + suffix)
        self.db.execute('ALTER TABLE isolated_reviewer_runs DROP COLUMN docker_resource_key')
        for migrate in (False, True):
            if migrate:
                sql = SCRIPTS.parent / 'packages/daemon/src/db/migrations/300_reviewer_docker_binding.sql'
                self.db.executescript(sql.read_text())
                self.assertIsNone(self.db.execute('SELECT docker_resource_key FROM isolated_reviewer_runs').fetchone()[0])
            with self.assertRaisesRegex(GATE['Refusal'], 'creation binding'):
                self.qualify()

    def test_stale_foreign_active_or_unverified_rows_refuse(self):
        for overrides in [dict(container_id=None), dict(docker_resource_key=json.dumps(['docker', 'other', CID])),
                          dict(docker_resource_key=json.dumps(['docker', ENGINE, '9' * 64])),
                          dict(configuration_digest='stale'), dict(lifecycle_generation=2),
                          dict(bridge_create_state='outstanding'), dict(allocation_attempted=None),
                          dict(updated_at='2099-01-01'), dict(state='running'), dict(state='preparing'),
                          dict(cleanup='uncertain'), dict(execution_target='sandbox'),
                          dict(docker_resource_key=None, usage_basis='unknown-accepted', reconciled_at=NOW)]:
            with self.subTest(overrides=overrides):
                self.reviewer(**overrides)
                with self.assertRaises(GATE['Refusal']):
                    self.qualify()
                with sqlite3.connect(self.template) as source:
                    source.backup(self.db)

    def test_conflicting_reviewer_or_open_parent_work_still_blocks(self):
        self.reviewer()
        self.reviewer(id='other', state='running', container_id=None, docker_resource_key=None)
        with self.assertRaisesRegex(GATE['Refusal'], 'open or external reviewer'):
            self.qualify()
        self.db.execute("DELETE FROM isolated_reviewer_runs WHERE id='other'")
        self.reviewer(id='other', state='completed', docker_resource_key=None)
        with self.assertRaisesRegex(GATE['Refusal'], 'conflicting reviewer'):
            self.qualify()
        self.db.execute("DELETE FROM isolated_reviewer_runs WHERE id='other'")
        self.db.execute("""INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at)
            VALUES ('worker',?,1,1,?,?)""", (PID, json.dumps({'resource': {
                'executionTarget': 'local', 'containerId': FIXTURE['PODS'][PID]}}), NOW))
        with self.assertRaisesRegex(GATE['Refusal'], 'open or unsupported worker run'):
            self.qualify()

    def test_only_exact_fresh_absence_on_stable_engine_is_accepted(self):
        self.reviewer()
        for state in ('running', 'exited'):
            self.inventory[CID] = state
            with self.assertRaises(GATE['Refusal']):
                self.qualify()
        del self.inventory[CID]
        for status, body in [(404, {'message': 'Not found'}), (200, {'Id': CID}), (500, {})]:
            self.absence = status, body
            with self.assertRaises(GATE['Refusal']):
                self.qualify()
        self.absence = 404, {'message': 'No such container: ' + CID}
        with self.assertRaisesRegex(GATE['Refusal'], 'engine changed'):
            self.qualify(changed_engine=True)
        with self.assertRaisesRegex(GATE['Refusal'], 'open or external reviewer'):
            self.qualify(force_scope=PID)


if __name__ == '__main__':
    unittest.main()
