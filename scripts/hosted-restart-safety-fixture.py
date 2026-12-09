"""Isolated pre-change schema and Docker Unix socket for the hosted deploy test."""

from http.server import BaseHTTPRequestHandler
from hashlib import sha256
import json
import os
from pathlib import Path
import socketserver
import sqlite3
import sys
from threading import Thread
import time


ENGINE = "fixture-engine"
NOW = "2026-01-01T00:00:00.000Z"
EXPIRY = "2099-01-01T00:00:00.000Z"
PODS = {"inventory-held": "a" * 64, "legacy-replaced-one": "b" * 64, "legacy-replaced-two": "c" * 64}
AZURE_CURRENT = "10000000-0000-0000-0000-000000000001"
AZURE_PRIOR = "10000000-0000-0000-0000-000000000002"
AZURE_EXTRA = "10000000-0000-0000-0000-000000000003"


def compact(value):
    return json.dumps(value, separators=(",", ":"))


AZURE_SCOPE = compact(["https://example.invalid", "subscription", "resource", "sandbox-group"])
FRESH_PRIOR = "e" * 64
UNTRACKED = "9" * 64
LEGACY_PRIOR = "7" * 64
RETIRED_ID, RETIRED_POD = "f" * 64, "retired-history"


def owned_allocation(db, pod, cid, attempt=None, engine=ENGINE):
    attempt = attempt or cid
    db.execute("""INSERT INTO retained_allocation_attempts
        (id,version,task_id,execution_id,pod_id,generation,role,locator)
        VALUES (?,1,?,?,?,1,'container',?)""",
               (attempt, "task:" + pod, "execution:" + pod, pod, cid))
    db.execute("INSERT INTO retained_allocation_facts VALUES (?,'owned',?)",
               (attempt, compact({"engineId": engine, "id": cid})))


def seed_retired(db, mode):
    db.execute("""INSERT INTO pods(id,profile_name,task,model,branch,user_id,status,container_id)
        VALUES (?,'fixture','synthetic work','fixture-model','fixture-branch','fixture-user','killed',?)""",
               (RETIRED_POD, RETIRED_ID))
    task = "task:" + RETIRED_POD
    db.execute("INSERT INTO logical_tasks VALUES (?,?,?)", (task, RETIRED_POD, NOW))
    db.execute("INSERT INTO task_executions VALUES (?,?,?,NULL,?)",
               (RETIRED_POD, "execution:" + RETIRED_POD, task, NOW))
    owned_allocation(db, RETIRED_POD, RETIRED_ID)
    db.execute("INSERT INTO retained_allocation_facts VALUES (?,'create-reply',?)",
               (RETIRED_ID, compact({"engineId": ENGINE, "id": RETIRED_ID})))
    if mode == "fresh-retired-conflict":
        owned_allocation(db, RETIRED_POD, RETIRED_ID, "conflict", "another-engine")
    if mode != "fresh-retired-no-closure":
        subject = {"id": RETIRED_POD, "execution_target": "local", "lifecycle_generation": 1,
                   "container_id": RETIRED_ID}
        db.execute("""INSERT INTO deletion_cleanup_intents(id,pod_id,task_id,identity,created_at)
            VALUES ('retirement',?,?,?,?)""",
                   (RETIRED_POD, task, compact({"pod": subject, "configuration": "fixture"}), NOW))
        db.execute("INSERT INTO deletion_cleanup_attempts VALUES ('cleanup','retirement',?,?)", (NOW, NOW))
        for step in ("preview", "sidecars", "container", "network", "test branches", "worktree", "runtime state"):
            db.execute("INSERT INTO deletion_cleanup_steps VALUES ('retirement',?,'cleanup',?)", (step, NOW))
        db.execute("UPDATE deletion_cleanup_intents SET completed_at=? WHERE id='retirement'", (NOW,))
    db.execute("INSERT INTO task_history_deletions VALUES (?,?)", (RETIRED_POD, NOW))
    db.execute("INSERT INTO task_history_pods SELECT * FROM pods WHERE id=?", (RETIRED_POD,))
    db.execute("INSERT INTO task_history_task_executions SELECT * FROM task_executions WHERE pod_id=?",
               (RETIRED_POD,))
    db.execute("DELETE FROM pods WHERE id=?", (RETIRED_POD,))


def seed_azure(db, mode, pid, path):
    task, execution = "task:" + pid, "execution:" + pid
    generation, request_key = 2, "kill"
    scope = AZURE_SCOPE if mode != "azure-scope" else AZURE_SCOPE.replace("sandbox-group", "other-group")
    pod_status = ("running" if mode.startswith("fresh-azure") or mode in
                  ("azure-stale", "azure-stale-old", "azure-pointerless", "azure-modern-proven", "azure-validation-closure")
                  else "review_required")
    current = None if mode == "azure-pointerless" else AZURE_CURRENT
    db.execute("""INSERT INTO pods(id,profile_name,task,model,branch,user_id,status,
        container_id,worktree_path,execution_target,lifecycle_generation,profile_snapshot)
        VALUES (?,'fixture','synthetic work','fixture-model','fixture-branch','fixture-user',
        ?,?,?,'sandbox',?,'{"name":"fixture","executionTarget":"sandbox","testPipeline":null}')""",
               (pid, pod_status, current, path, generation))
    db.execute("INSERT INTO logical_tasks VALUES (?,?,?)", (task, pid, NOW))
    db.execute("INSERT INTO task_executions VALUES (?,?,?,NULL,?)", (pid, execution, task, NOW))
    request = {"requestKey": request_key, "expectedGeneration": generation, "intent": "kill"}
    if mode.endswith("-modern") or mode == "azure-modern-proven":
        request.update(intent="azure-sandbox-kill", acknowledgeDataLoss=True)
    if mode == "azure-modern-proven":
        request["previewToken"] = "20000000-0000-4000-8000-000000000001"
    subject = {"id": pid, "status": pod_status, "lifecycle_generation": generation,
               "container_id": current, "execution_target": "sandbox", "worktree_path": path,
               "branch": "fixture-branch", "scope": "exact-pod-unpublished-resources"}
    if mode == "azure-fence":
        subject["lifecycle_generation"] -= 1
    db.execute("INSERT INTO operator_disposal_intents VALUES (?,?,?,?,?,?,?,?)",
               (pid, request_key, generation, task, compact(request),
                '{"type":"human","userId":"fixture-operator"}', compact(subject), NOW))
    if mode in ("azure-stale", "azure-stale-old"):
        request_key = "delete"
        request.update(requestKey=request_key, intent="delete", acknowledgeDataLoss=True)
        db.execute("INSERT INTO operator_disposal_intents VALUES (?,?,?,?,?,?,?,?)",
                   (pid, request_key, generation, task, compact(request),
                    '{"type":"human","userId":"fixture-operator"}', compact(subject), NOW))

    def event(kind, evidence):
        db.execute("""INSERT INTO operator_disposal_events(pod_id,request_key,kind,evidence,recorded_at)
            VALUES (?,?,?,?,?)""", (pid, request_key, kind, compact(evidence), NOW))

    receipt = {"proof": "azure-sandboxes-absent", "scope": scope, "sandboxIds": [AZURE_CURRENT, AZURE_PRIOR]}
    if mode == "azure-modern-proven":
        actor = {"type": "human", "userId": "fixture-operator"}
        event("azure-selection-v1", {"scope": scope, "sandboxIds": [AZURE_CURRENT, AZURE_PRIOR],
                                     "podId": pid, "generation": generation, "liveIds": [AZURE_CURRENT],
                                     "bindingHash": "1" * 64})
        event("azure-delete:" + AZURE_CURRENT, {"sandboxId": AZURE_CURRENT, "scope": scope})
        for sid in (AZURE_PRIOR, AZURE_CURRENT):
            event("absent:" + sid, {"target": sid, "observedAt": NOW, "observedBy": actor})
        event("azure-sandbox-deletion-verified", {**receipt, "observedAt": NOW, "observedBy": actor})
    elif mode.endswith(("-modern", "-selection")):
        event("azure-selection-v1", {"scope": scope, "sandboxIds": [AZURE_CURRENT, AZURE_PRIOR],
                                     "podId": pid, "generation": generation, "liveIds": [AZURE_CURRENT]})
        if mode.endswith("-modern"):
            for sid in (AZURE_CURRENT, AZURE_PRIOR):
                event("absent:" + sid, {"target": sid, "observedAt": NOW, "observedBy": "fixture-operator"})
            event("azure-sandbox-deletion-verified", {
                **receipt, "observedAt": NOW, "observedBy": "fixture-operator",
            })
    elif mode in ("azure-stale", "azure-stale-old"):
        event("sandbox-execution-closed", {
            **receipt, "observedAt": NOW,
            "observedBy": {"type": "human", "userId": "fixture-operator"},
        })
        db.execute("""INSERT INTO provider_attempts(pod_id,ordinal,provider,runtime,model,
            profile_reference,profile_snapshot,started_at)
            VALUES (?,12,'fixture','codex','fixture-model','fixture','{}',?)""", (pid, NOW))
        db.execute("""INSERT INTO validation_recovery_budgets
            (id,pod_id,task_id,generation,result_hash,binding,seconds,actor,reason,created_at,expires_at)
            VALUES ('historical-budget',?,?,1,'fixture','{}',60,'{}','fixture',
                    '2026-01-01T00:00:00Z','2026-01-01T00:01:00Z')""", (pid, task))
    elif mode not in ("azure-validation-closure", "azure-retained"):
        event("sandbox-execution-closed", receipt)

    def admission(admission_id, stage, attempt_generation, outcome="pass"):
        db.execute("""INSERT INTO task_retry_attempts
            (id,task_id,pod_id,execution_id,generation,stage,identity,binding_hash,
             admitted_at,not_before,started_at,ended_at,outcome)
            VALUES (?,?,?,?,?,?,'{}','binding',?,?,?,?,?)""",
                   (admission_id, task, pid, execution, attempt_generation, stage,
                    NOW, NOW, NOW, NOW if outcome else None, outcome))

    for sid, attempt_generation in ((AZURE_CURRENT, 2), (AZURE_PRIOR, 1)):
        if mode != "azure-unbound" or sid != AZURE_PRIOR:
            db.execute("INSERT INTO sandbox_compute_cost VALUES (?,?,?,'{}',0)",
                       (compact([scope, sid]), sid, pid))
        admission("startup-" + str(attempt_generation), "sandbox_startup", attempt_generation,
                  "unknown" if mode == "azure-startup" and attempt_generation == 2 else "pass")
        marker = "allocation-" + str(attempt_generation)
        db.execute("""INSERT INTO retained_allocation_attempts
            (id,version,task_id,execution_id,pod_id,generation,role,locator)
            VALUES (?,1,?,?,?,?,'unsupported','provisioning')""",
                   (marker, task, execution, pid, attempt_generation))
        db.execute("INSERT INTO retained_allocation_facts VALUES (?,'unverified',?)",
                   (marker, '{"detail":"unsupported-provisioning-topology"}'))
    if mode == "azure-extra-claim":
        db.execute("INSERT INTO sandbox_compute_cost VALUES (?,?,?,'{}',0)",
                   (compact([scope, AZURE_EXTRA]), AZURE_EXTRA, pid))
    if mode == "azure-foreign-claim":
        db.execute("INSERT INTO sandbox_compute_cost VALUES (?,?,?,'{}',0)",
                   (compact([scope.replace("sandbox-group", "foreign-group"), AZURE_PRIOR]),
                    AZURE_PRIOR, "foreign-owner"))
    db.execute("""INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at,ended_at,outcome)
        VALUES ('azure-run',?,1,1,?,?,?,'failed')""",
               (pid, compact({"resource": {"executionTarget": "sandbox", "containerId": AZURE_PRIOR}}),
                NOW, None if mode == "azure-worker" else NOW))
    if mode != "azure-worker-admission":
        admission("azure-run", "worker", 1, "nonretryable")
    if mode == "azure-pointerless":
        db.execute("""INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at,ended_at,outcome)
            VALUES ('current-run',?,2,1,?,?,?,'failed')""",
                   (pid, compact({"resource": {"executionTarget": "sandbox", "containerId": AZURE_CURRENT}}),
                    NOW, NOW))
        admission("current-run", "worker", 2, "nonretryable")
    validation_generation = generation if mode == "azure-validation-closure" else 1
    if mode != "azure-admission":
        admission("azure-validation", "validation", validation_generation,
                  None if mode == "azure-open-validation" else
                  "nonretryable" if mode == "azure-validation-closure" else "pass")
    dispatch = {"podId": pid, "taskId": task, "generation": validation_generation, "cycle": 1,
                "admissionId": "azure-validation", "executionTarget": "sandbox", "worktreePath": path,
                "containerId": AZURE_CURRENT if mode == "azure-validation-closure" else AZURE_PRIOR,
                "resourceScope": scope}
    db.execute("INSERT INTO validation_dispatches VALUES ('azure-dispatch',?,?,?,1,'azure-validation',?,?)",
               (pid, task, validation_generation, compact(dispatch), NOW))
    if mode != "azure-no-result":
        result = {"podId": pid, "overall": "pass", "timestamp": NOW}
        if mode == "azure-validation-closure":
            result.update(overall="fail", executionDispatchId="azure-dispatch",
                          infrastructureFailure={"code": "EXEC_EXIT_UNVERIFIED"})
            db.execute("UPDATE pods SET last_validation_result=? WHERE id=?", (compact(result), pid))
            event("sandbox-execution-closed", {
                **receipt, "observedAt": NOW, "observedBy": {"type": "human", "userId": "fixture-operator"},
                "validationBinding": compact([{"id": "azure-dispatch", "binding": dispatch,
                                               "hashes": {"result": "fixture", "outcome": None, "publication": None}}]),
            })
        db.execute("INSERT INTO validation_dispatch_results VALUES ('azure-dispatch','fixture',?)",
                   (compact(result),))
    if mode == "azure-wake":
        resource = compact([scope, AZURE_CURRENT])
        db.execute("INSERT INTO sandbox_wakeup_baselines VALUES (?,?,?)", (resource, AZURE_CURRENT, NOW))
        db.execute("""INSERT INTO sandbox_wakeup_intents(id,resource_key,sandbox_id,pod_id,started_at)
            VALUES ('wake',?,?,?,?)""", (resource, AZURE_CURRENT, pid, NOW))


def seed_closed_workspace(db, mode):
    pid, sid, generation = 'closed-workspace', AZURE_CURRENT, 1
    user, key, recovery, reason = 'fixture-operator', 'delete', 'free-storage', 'Workspace no longer needed'
    path, branch = '/example/worktrees/closed-workspace', 'fixture-branch'
    actor = {"type": "human", "userId": user}
    db.execute("""INSERT INTO pods(id,profile_name,task,model,branch,user_id,status,pause_reason,
        container_id,worktree_path,execution_target,lifecycle_generation,agent_mode)
        VALUES (?,'fixture','synthetic work','fixture-model',?,?,'paused','manual',?,?,'sandbox',?,'interactive')""",
        (pid, branch, user, sid, path, generation))
    db.execute("INSERT INTO pod_fleet_archives VALUES (?,?,?,?,NULL)", (pid, NOW, user, reason))
    request = {"requestKey": key, "expectedGeneration": generation, "intent": "delete", "acknowledgeDataLoss": True}
    subject = {"id": pid, "status": "paused", "lifecycle_generation": generation,
               "container_id": sid, "execution_target": "sandbox", "worktree_path": path,
               "branch": branch, "scope": "exact-pod-unpublished-resources"}
    if mode == 'closed-workspace-stale':
        subject['container_id'] = AZURE_PRIOR
    db.execute("INSERT INTO operator_disposal_intents VALUES (?,?,?,?,?,?,?,?)",
        (pid, key, generation, None, compact(request), compact(actor), compact(subject), NOW))
    uri_group = 'another-group' if mode == 'closed-workspace-wrong-scope' else 'sandbox-group'
    uri = f'https://example.invalid/subscriptions/subscription/resourcegroups/resource/sandboxgroups/{uri_group}/sandboxes/{sid}'
    db.execute("""INSERT INTO sandbox_recovery_requests
        (id,pod_id,sandbox_id,resource_key,generation,action,user_id,reason,request_hash,binding,intent_ids,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        (recovery, pid, sid, uri, generation, 'abandon', user, reason, 'request', '0' * 64, '[]', NOW))
    db.execute("INSERT INTO sandbox_recovery_events(request_id,kind,recorded_at) VALUES (?,'deleted',?)", (recovery, NOW))
    db.execute("UPDATE sandbox_recovery_requests SET completed_at=? WHERE id=?", (NOW, recovery))
    events = [('complete', {'state': 'sandbox_deleted', 'recoveryId': recovery})]
    if mode != 'closed-workspace-no-proof':
        events.append(('sandbox-execution-closed', {'proof': 'azure-sandboxes-absent',
            'scope': AZURE_SCOPE, 'sandboxIds': [sid], 'observedAt': NOW, 'observedBy': actor}))
    for kind, proof in events:
        db.execute("""INSERT INTO operator_disposal_events(pod_id,request_key,kind,evidence,recorded_at)
            VALUES (?,?,?,?,?)""", (pid, key, kind, compact(proof), NOW))
    if mode == 'closed-workspace-worker':
        task = 'task:' + pid
        db.execute('INSERT INTO logical_tasks VALUES (?,?,?)', (task, pid, NOW))
        db.execute('INSERT INTO task_executions VALUES (?,?,?,NULL,?)',
            (pid, 'execution:' + pid, task, NOW))
        db.execute("""INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at)
            VALUES ('worker',?,1,1,'{}',?)""", (pid, NOW))


def seed(database, mode):
    migrations = Path(__file__).resolve().parents[1] / "packages/daemon/src/db/migrations"
    with sqlite3.connect(database) as db:
        # This disposable seed is closed before the observer opens it. Avoid
        # syncing each migration statement on slow worker filesystems.
        db.execute("PRAGMA synchronous=OFF")
        # The fixture has no retained path ownership records or real mounts.
        db.create_function("autopod_paths_overlap", 2, lambda _left, _right: 0)
        # 194's runner-only rebuild removes a legacy profile FK. These fixtures
        # keep their profile, so the inline migration's schema suffices.
        for path in sorted(migrations.glob("*.sql")):
            sql = path.read_text()
            if "-- @allow-duplicate-columns" not in sql:
                db.executescript(sql)
            else:
                for statement in sql.split(";"):
                    try:
                        db.execute(statement)
                    except sqlite3.OperationalError as error:
                        if "duplicate column name" not in str(error):
                            raise
        if mode != "missing-drain":
            db.execute("INSERT INTO hosted_deploy_drain(singleton,actor_user_id,expires_at) VALUES (1,'fixture',?)",
                       (EXPIRY,))
        db.execute("INSERT INTO profiles(name) VALUES ('fixture')")
        if mode.startswith('closed-workspace'):
            seed_closed_workspace(db, mode)
            return
        db.execute("INSERT INTO pod_fleet_archives VALUES ('inventory-held',?,'fixture','fixture',NULL)",
                   (NOW,))
        if mode == "archived-ordinary":
            db.execute("""INSERT INTO pods(id,profile_name,task,model,branch,user_id,status)
                VALUES ('ordinary-archive','fixture','synthetic work','fixture-model',
                        'fixture-branch','fixture-user','running')""")
            db.execute("INSERT INTO pod_fleet_archives VALUES ('ordinary-archive',?,'fixture','fixture',NULL)",
                       (NOW,))
        for index, (pid, cid) in enumerate(PODS.items()):
            task = "task:" + pid
            generation = 4 if index == 0 and mode.startswith("ordinary-stale") else 1
            path = "/example/worktrees/" + pid
            if mode.startswith("fresh-azure"):
                if index == 0:
                    seed_azure(db, mode, pid, path)
                continue
            if mode.startswith("azure-") and index == 0:
                seed_azure(db, mode, pid, path)
                continue
            if mode.startswith("fresh") and (index != 1 or mode == "fresh-empty"):
                continue
            target = "sandbox" if mode == "sandbox" and index == 0 else "local"
            pod_status = ("failed" if mode == "fresh-failed" else
                          "running" if mode.startswith("fresh") or (index == 0 and
                              (mode.startswith("ordinary-stale") or mode.startswith("force-open-provider")))
                          else "review_required")
            db.execute("""INSERT INTO pods(id,profile_name,task,model,branch,user_id,status,
                container_id,worktree_path,execution_target,profile_snapshot,require_sidecars,lifecycle_generation)
                VALUES (?,'fixture','synthetic work','fixture-model','fixture-branch','fixture-user',
                ?,?,?,?,?,?,?)""",
                       (pid, pod_status, cid, path, target, '{"name":"fixture","executionTarget":"local","testPipeline":null}',
                        '["example"]' if mode == "sidecar" and index == 0 else None, generation))
            db.execute("INSERT INTO logical_tasks VALUES (?,?,?)", (task, pid, NOW))
            db.execute("INSERT INTO task_executions VALUES (?,?,?,NULL,?)", (pid, "execution:" + pid, task, NOW))
            if mode == "fresh-failed":
                owned_allocation(db, pid, cid)
                continue
            request = {"requestKey": "delete", "expectedGeneration": generation,
                       "intent": "delete", "acknowledgeDataLoss": True}
            subject = {"id": pid, "status": pod_status, "lifecycle_generation": generation,
                       "container_id": cid, "execution_target": target, "worktree_path": path,
                       "branch": "fixture-branch", "scope": "exact-pod-unpublished-resources"}
            if mode.startswith("ordinary-stale") and index == 0:
                subject["status"] = "review_required"
                request = {"requestKey": "kill", "expectedGeneration": generation,
                           "expectedContainerId": cid, "intent": "kill"}
            if mode == "wrong-subject" and index == 0:
                subject["worktree_path"] += "-stale"
            db.execute("INSERT INTO operator_disposal_intents VALUES (?,?,?,?,?,?,?,?)",
                       (pid, request["requestKey"], generation, task, json.dumps(request),
                        json.dumps({"type": "human", "userId": "fixture-operator"}), json.dumps(subject), NOW))

            docker = {"kind": "docker_container", "id": cid, "namespace": (
                "another-engine" if mode == "foreign-engine" and index == 0 else ENGINE)}

            def event(kind, evidence):
                db.execute("""INSERT INTO operator_disposal_events(pod_id,request_key,kind,evidence,recorded_at)
                    VALUES (?,?,?,?,?)""", (pid, request["requestKey"], kind, json.dumps(evidence), NOW))

            if mode != "unbound-engine" or index != 0:
                event("stopped:" + cid, {"target": docker})
            if index == 0:
                if mode != "unbound-engine":
                    event("targets", [docker, {"kind": "docker_bridge", "id": "d" * 64, "namespace": ENGINE},
                                      {"kind": "host_worktree", "id": path, "namespace": "retained-fs"}])
                event("diagnostic", {"message": "Exact ownership or physical closure observation failed."})
                if mode.startswith("ordinary-stale"):
                    prior = LEGACY_PRIOR
                    run_binding = compact({"version": 2, "runtime": "codex", "resource": {
                        "executionTarget": "local", "containerId": prior}})
                    db.execute("""INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at,ended_at)
                        VALUES ('original-run',?,1,1,?,?,?)""", (pid, run_binding, NOW, NOW))
                    if mode != "ordinary-stale-unbound":
                        owned_allocation(db, pid, prior)
                    db.execute("""INSERT INTO stalled_worker_recoveries
                        (request_key,pod_id,task_id,container_id,request_hash,binding,receipt,archive_path,original_evidence)
                        VALUES ('recovery',?,?,?,'fixture',?,?,'/fixture/archive','{}')""",
                               (pid, task, prior, compact({
                                   "resourceKey": compact(["docker", ENGINE, prior]),
                                   "run": {"id": "original-run", "podId": pid, "generation": 1,
                                           "binding": run_binding},
                               }), compact({"state": "pending" if mode == "ordinary-stale-pending" else "settled",
                                            "settledAt": NOW})))
                    event("docker-execution-closed", {
                        "proof": "docker-containers-stopped", "engineId": ENGINE,
                        "containerIds": [cid, prior], "observedAt": NOW,
                        "observedBy": {"type": "human", "userId": "fixture-operator"},
                    })
            else:
                previous = ("e" if index == 1 else "f") * 64
                db.execute("""INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at,ended_at,outcome)
                    VALUES (?,?,1,1,?,?,?,'failed')""",
                           ("run:" + pid, pid, json.dumps({"resource": {
                               "executionTarget": "local", "containerId": previous}}), NOW, NOW))
                if mode == "unbound-worker" and index == 1:
                    continue
                dispatch = "dispatch:" + pid
                if not mode.startswith("fresh") or mode == "fresh-open-validation":
                    db.execute("INSERT INTO validation_dispatches VALUES (?,?,?,?,?,?,?,?)",
                               (dispatch, pid, task, generation, 1, "admission:" + pid, json.dumps({
                                   "podId": pid, "taskId": task, "cycle": 1, "admissionId": "admission:" + pid,
                                   "generation": generation, "executionTarget": "local",
                                   "worktreePath": path, "containerId": previous, "resourceScope": json.dumps(
                                       ["docker", "another-engine" if mode == "foreign-validation" else ENGINE, previous],
                                       separators=(",", ":"))}), NOW))
                    db.execute("INSERT INTO validation_dispatch_outcomes VALUES (?,?,?)",
                               (dispatch, "fixture", '{"status":"unverified","category":"timeout"}'))
                event("diagnostic", {"message": "Recorded predecessor lacks independently verified stop closure."})
            if mode.startswith("fresh"):
                for resource in (cid, previous):
                    if resource == previous and mode == "fresh-unbound":
                        continue
                    owned_allocation(db, pid, resource)
        if mode.startswith("fresh-retired"):
            seed_retired(db, mode)
        if mode.startswith("force-open-provider"):
            db.execute("""INSERT INTO provider_attempts(pod_id,ordinal,provider,runtime,model,
                profile_reference,profile_snapshot,started_at)
                VALUES ('inventory-held',12,'fixture','codex','fixture-model','fixture','{}',?)""", (NOW,))
        if mode.startswith("ordinary-stale"):
            db.execute("""INSERT INTO provider_attempts(pod_id,ordinal,provider,runtime,model,
                profile_reference,profile_snapshot,started_at)
                VALUES ('inventory-held',11,'fixture','codex','fixture-model','fixture','{}',?)""", (NOW,))
            if mode == "ordinary-stale-late":
                db.execute("DROP INDEX provider_attempts_one_active_per_pod")
                db.execute("""INSERT INTO provider_attempts(pod_id,ordinal,provider,runtime,model,
                    profile_reference,profile_snapshot,started_at)
                    VALUES ('inventory-held',12,'fixture','codex','fixture-model','fixture','{}',?)""",
                           ("2026-12-31T00:00:00Z",))
        if mode == "force-open-provider-linked":
            db.execute("UPDATE task_executions SET parent_pod_id='legacy-replaced-one' WHERE pod_id='inventory-held'")
        if mode in ("reviewer", "external-reviewer"):
            db.execute("""INSERT INTO isolated_reviewer_runs(
                id,pod_id,lifecycle_generation,configuration_digest,account_id,runtime,model,
                execution_target,state,cleanup,created_at,updated_at)
                VALUES ('review','inventory-held',1,'digest','account','codex','fixture',?,?,?, ?,?)""",
                       ("sandbox" if mode == "external-reviewer" else "local",
                        "completed" if mode == "external-reviewer" else "running",
                        "clean" if mode == "external-reviewer" else "pending", NOW, NOW))
        if mode == "pipeline":
            db.execute("INSERT INTO action_audit(pod_id,action_name) VALUES ('inventory-held','ado_run_test_pipeline')")


def serve(database, socket_path, state_path, mode):
    # Stand in for MainPID with a real open DB descriptor. The production gate
    # still reads /proc and verifies that the socket and DB belong to this host.
    with sqlite3.connect(database) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("SELECT count(*) FROM pods").fetchone()
        fresh = mode.startswith("fresh")
        fresh_azure = mode.startswith("fresh-azure")
        retired = mode.startswith("fresh-retired")
        fresh_owner = "legacy-replaced-one"

        def fresh_inventory(state):
            work = ({} if fresh_azure or mode == "fresh-empty"
                    else {PODS[fresh_owner]: "exited", FRESH_PRIOR: "exited"})
            if mode == "fresh-failed":
                work.pop(FRESH_PRIOR)
            if retired and state in ("retired-running", "retired-stopped"):
                work[RETIRED_ID] = "running" if state == "retired-running" else "exited"
            if state == "fresh-absent":
                work.pop(FRESH_PRIOR)
            if state in ("running", "foreign", "starting"):
                work[UNTRACKED] = "restarting" if state == "starting" else "running"
            return work

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                mode = Path(state_path).read_text().strip()
                inventory = {cid: "exited" for cid in PODS.values()}
                if fresh:
                    inventory = fresh_inventory(mode)
                elif mode == "running":
                    inventory["e" * 64] = "running"
                elif mode in ("legacy-prior-running", "legacy-unbound-exited"):
                    inventory[LEGACY_PRIOR if mode == "legacy-prior-running" else UNTRACKED] = (
                        "running" if mode == "legacy-prior-running" else "exited")
                elif mode.startswith("stale-") or mode == "force-contradictory-inspect":
                    inventory[UNTRACKED] = "exited"
                if mode == "current-missing":
                    inventory.pop(PODS["inventory-held"])
                status = 200
                if self.path == "/info":
                    body = {"ID": ENGINE, "Containers": len(inventory), "ContainersRunning": int(mode == "running" or mode.startswith("stale-")),
                            "ContainersPaused": 0, "Swarm": {"LocalNodeState": "inactive"}}
                elif self.path == "/containers/json?all=1":
                    body = [{"Id": cid, "State": state} for cid, state in inventory.items()]
                    if mode == "truncated-inventory":
                        body.pop()
                    if mode == "duplicate-inventory":
                        body.append(body[0])
                else:
                    cid = self.path.split("/")[2]
                    owner = (fresh_owner if fresh and cid == FRESH_PRIOR else
                             RETIRED_POD if retired and cid == RETIRED_ID else
                             "inventory-held" if mode == "legacy-unbound-exited" and cid == UNTRACKED else
                             next((pid for pid, value in PODS.items() if value == cid), None))
                    if cid == UNTRACKED and mode in ("stale-idle", "stale-live", "force-contradictory-inspect"):
                        active = mode != "stale-idle"
                        body = {"Id": cid, "State": {"Status": "exited", "Pid": 99 if active else 0,
                                "Running": active, "Paused": False, "Restarting": False, "Dead": False}}
                    elif cid not in inventory or not owner or mode == "inspect-error":
                        status = 404
                        body = ({"message": "No such container: " + cid}
                                if cid not in inventory and mode not in ("inspect-error", "current-missing")
                                else {})
                    else:
                        running = inventory[cid] == "running"
                        body = {"Id": cid, "State": {"Status": inventory[cid], "Pid": 99 if running else 0,
                                "Running": running,
                                "Paused": False, "Restarting": mode == "inspect-conflict", "Dead": False},
                                "Config": {"Env": ["POD_ID=" + owner], "Labels": {"com.autopod.pod-id": owner}},
                                "HostConfig": {"Privileged": False, "PidMode": "", "IpcMode": "private",
                                               "NetworkMode": "fixture", "VolumesFrom": None,
                                               "RestartPolicy": {"Name": "always" if mode == "auto-restart" else "no"}}}
                encoded = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                try:
                    self.wfile.write(encoded)
                except BrokenPipeError:
                    # The gate closes failed HTTP responses without consuming the body.
                    pass

        if fresh or os.environ.get("AUTOPOD_HOSTED_RESTART_AZURE") == "1":
            directory = Path(database).parent / ".hosted-restart"
            directory.mkdir(mode=0o700, exist_ok=True)
            address = directory / (str(os.getpid()) + ".sock")

            class Observer(socketserver.StreamRequestHandler):
                def handle(self):
                    raw = self.rfile.readline(8192)
                    if not raw:
                        return
                    request = json.loads(raw)
                    state = Path(state_path).read_text().strip()
                    if request.get("version") == 2:
                        if not fresh or state == "unavailable":
                            self.wfile.write(b"null\n")
                            return
                        assert request["drain"] in ("", EXPIRY)
                        owners = [] if mode == "fresh-empty" else ["inventory-held" if fresh_azure else fresh_owner]
                        assert request["pods"] == owners
                        with Path(state_path + ".gets").open("a") as log:
                            print("fresh", request["drain"] or "preflight", file=log)
                        if state == "fresh-db-drift":
                            with sqlite3.connect(database) as writer:
                                writer.execute("UPDATE profiles SET test_pipeline='null' WHERE name='fixture'")
                        work = fresh_inventory(state)
                        rows = []
                        omitted = ({FRESH_PRIOR} if state == "fresh-absent" else set())
                        if retired and RETIRED_ID not in work:
                            omitted.add(RETIRED_ID)
                        for cid in sorted(set(work) | omitted):
                            effect = {"exited": "stopped", "restarting": "starting"}.get(work.get(cid),
                                                                                        work.get(cid, "unknown"))
                            rows.append({
                                "id": cid, "state": effect, "exact": {"state": effect},
                                "discovery": {"state": effect} if cid in work else None,
                                "podClaims": [] if cid == UNTRACKED else [{"podId": fresh_owner}],
                                "ownership": ("foreign" if state == "foreign" else "potential-autopod")
                                if cid == UNTRACKED else "verified-autopod",
                                "reasons": [] if cid in work else ["absence-unverified", "state-unverified"],
                            })
                            if cid in omitted:
                                rows[-1]["ownership"] = "potential-autopod"
                                rows[-1]["reasons"].append("ownership-unverified")
                            if cid == RETIRED_ID:
                                rows[-1]["podClaims"] = [] if state == "retired-unowned" else [{"podId": RETIRED_POD}]
                                if state == "retired-unknown":
                                    rows[-1]["reasons"] = ["read-failed", "state-unverified"]
                        coverage = {key: {"status": "complete"} for key in ("ledger", "discovery", "exact")}
                        if state == "partial":
                            coverage["ledger"] = {"status": "partial", "reasons": ["read-limit"]}
                        if omitted:
                            coverage["exact"] = {"status": "partial",
                                                 "reasons": ["absence-unverified", "ownership-unverified"]}
                        azure = None
                        if fresh_azure:
                            current = "gone" if state == "azure-exact-404" else "stopped"
                            azure_rows = [
                                {"id": sid, "state": effect, "exact": {"state": effect},
                                 "discovery": {"state": "stopped"} if sid == AZURE_PRIOR else None,
                                 "podClaims": [{"podId": "inventory-held"}],
                                 "ownership": "potential-autopod" if effect == "gone" else "verified-autopod",
                                 "reasons": ["exact-not-found"] if effect == "gone" else []}
                                for sid, effect in ((AZURE_CURRENT, current), (AZURE_PRIOR, "stopped"))
                            ]
                            if state == "azure-starting-untracked":
                                azure_rows.append({
                                    "id": AZURE_EXTRA, "state": "starting",
                                    "discovery": {"state": "starting"}, "exact": {"state": "starting"},
                                    "podClaims": [], "ownership": "potential-autopod", "reasons": [],
                                })
                            azure = {"scopeId": sha256(AZURE_SCOPE.encode()).hexdigest(),
                                     "sources": coverage, "resources": azure_rows}
                        self.wfile.write(compact({
                            "version": 2, "startedAt": time.time_ns() // 1_000_000
                            - (11_000 if state == "stale-evidence" else 0),
                            "dockerEngine": ENGINE, "dockerSocket": socket_path,
                            "azure": azure, "azureScope": AZURE_SCOPE if fresh_azure else None,
                            "docker": {"sources": coverage, "resources": rows,
                                       "scopeId": sha256(compact(["docker", ENGINE]).encode()).hexdigest()},
                        }).encode() + b"\n")
                        return
                    if request["scope"] != AZURE_SCOPE:
                        self.wfile.write(b"null\n")
                        return
                    assert request["podId"] == "inventory-held" and request["generation"] == 2
                    assert request["drain"] in ("", EXPIRY)
                    assert request["ids"] == [AZURE_CURRENT, AZURE_PRIOR]
                    # The group list omits the current sandbox even with HTTP 200
                    # and no continuation. Exact results model the real observer wire.
                    def sandbox(sid):
                        return {"id": sid, "owner": "inventory-held", "managedBy": "autopod", "state": "Stopped"}

                    inventory = [sandbox(AZURE_PRIOR)]
                    if state == "azure-extra":
                        inventory.append(sandbox(AZURE_EXTRA))
                    if state == "azure-list-foreign":
                        inventory[0]["owner"] = "foreign-owner"
                    if state == "azure-list-running":
                        inventory[0]["state"] = "Running"
                    if state == "azure-unavailable":
                        self.wfile.write(b"null\n")
                        return
                    if state == "azure-disposal-in-flight":
                        # The exact provider state is still azure-all-absent.
                        # MainPID refuses before querying it because a legacy
                        # disposal observation holds an unpersisted flight.
                        self.wfile.write(b"null\n")
                        return
                    if state == "azure-db-drift":
                        with sqlite3.connect(database) as writer:
                            writer.execute("""INSERT INTO task_agent_runs
                                (id,pod_id,generation,cycle,binding,started_at)
                                VALUES ('late-run','inventory-held',2,1,'{}',?)""", (NOW,))
                    current = {"azure-exact-404": "absent", "azure-generic-404": "unknown",
                               "azure-running": "running", "azure-transitional": "unknown",
                               "azure-foreign": "unknown"}.get(state, "stopped")
                    prior = "stopped"
                    if state in ("azure-all-absent", "azure-contradictory"):
                        current = prior = "absent"
                        if state == "azure-all-absent":
                            inventory = []
                    with Path(state_path + ".gets").open("a") as log:
                        for sid in request["ids"]:
                            print(request["drain"] or "preflight", sid, file=log)
                    evidence = {"version": 1, "inventory": inventory,
                                "exact": [{"id": AZURE_CURRENT, "state": current},
                                          {"id": AZURE_PRIOR, "state": prior}]}
                    self.wfile.write(compact(evidence).encode() + b"\n")

            observer = socketserver.UnixStreamServer(str(address), Observer)
            Thread(target=observer.serve_forever, daemon=True).start()
        with socketserver.UnixStreamServer(socket_path, Handler) as server:
            server.serve_forever()


if __name__ == "__main__":
    if sys.argv[1] == "seed":
        seed(*sys.argv[2:])
    elif sys.argv[1] == "serve":
        serve(*sys.argv[2:])
