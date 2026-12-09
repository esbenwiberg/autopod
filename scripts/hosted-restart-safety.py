"""Read-only hosted deploy gate, streamed to the VM by deploy-hosted-daemon.sh."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
import hashlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib


BLOCKING = (
    "provisioning running awaiting_input paused validating validated review_required "
    "approved merging merge_pending killing"
).split()
KNOWN = set(BLOCKING + "research_ready queued failed complete handoff killed".split())
DOCKER_ID = re.compile(r"[a-f0-9]{64}")
ENGINE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9:._-]{0,255}")
POD_ID = re.compile(r"[a-zA-Z0-9_-]{1,128}")
SANDBOX_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
MAX_BODY = 8 * 1024 * 1024


class Refusal(Exception):
    pass


class DrainRefusal(Refusal):
    pass


class ObserverUnavailable(Refusal):
    pass


class AzureRunning(Refusal):
    pass


def require(condition, reason):
    if not condition:
        raise Refusal(reason)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate JSON field")
        result[key] = value
    return result


def decode(raw):
    require(isinstance(raw, (str, bytes)) and len(raw) <= MAX_BODY, "invalid JSON observation")
    return json.loads(raw, object_pairs_hook=unique_object)


def object_of(raw):
    value = decode(raw)
    require(isinstance(value, dict), "expected a JSON object")
    return value


def api_count(ordinary=False):
    # One explicit compact page. A continuation, undocumented shape, duplicate,
    # or invalid row sends the whole observation to the authoritative VM path.
    page = object_of(sys.stdin.buffer.read(MAX_BODY + 1))
    require(set(page) == {"pods", "nextCursor"} and page["nextCursor"] is None,
            "incomplete API pod page")
    require(isinstance(page["pods"], list), "invalid API pod list")
    ids = set()
    review_ids = []
    blocking_ids = []
    count = 0
    for pod in page["pods"]:
        require(isinstance(pod, dict) and isinstance(pod.get("id"), str)
                and POD_ID.fullmatch(pod["id"]) and pod["id"] not in ids
                and pod.get("status") in KNOWN, "invalid API pod row")
        ids.add(pod["id"])
        if pod["status"] in BLOCKING:
            blocking_ids.append(pod["id"])
        if pod["status"] == "review_required":
            review_ids.append(pod["id"])
        elif pod["status"] in BLOCKING:
            count += 1
    if ordinary and blocking_ids:
        require(len(blocking_ids) <= 64, "too many API restart subjects")
        return "subjects:" + ",".join(blocking_ids)
    if not review_ids:
        return count
    require(len(review_ids) <= 64, "too many API review candidates")
    return "review:" + ",".join(review_ids)


def drain_expiry():
    active = object_of(sys.stdin.buffer.read(MAX_BODY + 1))["active"]
    expiry = active["expiresAt"]
    require(isinstance(expiry, str) and re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", expiry
    ) and datetime.fromisoformat(expiry.replace("Z", "+00:00")) > datetime.now(timezone.utc),
        "drain expiry unavailable")
    return expiry


def file_identity(path):
    info = path.stat()
    return info.st_dev, info.st_ino


def service_config(pid, db_path, socket_path=None):
    require(re.fullmatch(r"[1-9][0-9]*", pid), "daemon MainPID unavailable")
    proc = Path("/proc") / pid
    with (proc / "environ").open("rb") as stream:
        env = stream.read(MAX_BODY + 1)
    require(len(env) <= MAX_BODY and env.endswith(b"\0"), "daemon environment unavailable")
    settings = {}
    for entry in env.split(b"\0"):
        key, _, value = entry.partition(b"=")
        if key == b"DB_PATH" or key.startswith(b"DOCKER_") or key == b"AUTOPOD_MOCK_DOCKER":
            require(key not in settings, "ambiguous daemon configuration")
            settings[key] = os.fsdecode(value)
    require(stat.S_ISREG(db_path.stat().st_mode), "hosted database is not a regular file")
    db_identity = file_identity(db_path)
    require(any(same_file(fd, db_identity) for fd in (proc / "fd").iterdir()),
            "daemon does not have the hosted database open")
    if b"DB_PATH" in settings:
        configured = Path(settings[b"DB_PATH"])
        daemon_path = (proc / "root" / configured.relative_to("/") if configured.is_absolute()
                       else proc / "cwd" / configured)
        require(same_file(daemon_path, db_identity), "daemon configured database differs from hosted database")
    # /proc/environ shows exec-time settings. The daemon can also load .env
    # before creating Dockerode. Accept the default only in a stable launch
    # directory without a competing dotenv Docker configuration.
    start = (proc / "stat").read_text().rsplit(")", 1)[1].split()[19]
    if socket_path is None:
        return start
    boot = next(line.split()[1] for line in Path("/proc/stat").read_text().splitlines()
                if line.startswith("btime "))
    started = int(boot) + int(start) / os.sysconf("SC_CLK_TCK")
    workdir = proc / "cwd"
    local = (
        settings.get(b"AUTOPOD_MOCK_DOCKER") != "true"
        and settings.get(b"DOCKER_HOST", "unix://" + str(socket_path)) == "unix://" + str(socket_path)
        and not any(key.startswith(b"DOCKER_") and key != b"DOCKER_HOST" for key in settings)
        and same_file(proc / "root" / socket_path.relative_to("/"), file_identity(socket_path))
        and default_docker_dotenv(workdir, started)
    )
    require(local, "configured daemon Docker endpoint is not the supported local socket")
    return start


def same_file(path, identity):
    try:
        return file_identity(path) == identity
    except FileNotFoundError:
        return False


def default_docker_dotenv(workdir, started):
    # A newer directory or dotenv file could hide a removed or changed launch
    # setting. Refuse to reconstruct historical configuration in that case.
    if workdir.stat().st_ctime >= started:
        return False
    dotenv = workdir / ".env"
    try:
        info = dotenv.lstat()
    except FileNotFoundError:
        return True
    if not stat.S_ISREG(info.st_mode) or info.st_ctime >= started or info.st_size > MAX_BODY:
        return False
    with dotenv.open("rb") as stream:
        data = stream.read(MAX_BODY + 1)
    return len(data) == info.st_size and b"DOCKER_" not in data


class Docker(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=3)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(str(self.path))

    def get(self, route, absent_container=None):
        try:
            self.request("GET", route)
            response = self.getresponse()
            require(response.status == 200 or (absent_container and response.status == 404),
                    "Docker GET failed for " + route)
            length = response.length
            body = response.read(MAX_BODY + 1)
            require(length is None or len(body) == length, "Docker response body is incomplete")
            evidence = decode(body)
            if response.status == 404:
                require(evidence == {"message": "No such container: " + absent_container},
                        "Docker exact absence is unverified")
                return None
            return evidence
        finally:
            self.close()

    def identity(self, allow_paused=False):
        st = self.path.stat()
        require(stat.S_ISSOCK(st.st_mode), "configured Docker endpoint is not a socket")
        info = self.get("/info")
        require(isinstance(info, dict) and isinstance(info.get("ID"), str) and ENGINE_ID.fullmatch(info["ID"])
                and type(info.get("Containers")) is int and 0 <= info["Containers"] <= 4096
                and type(info.get("ContainersRunning")) is int
                and 0 <= info["ContainersRunning"] <= info["Containers"]
                and type(info.get("ContainersPaused")) is int
                and 0 <= info["ContainersPaused"] <= (info["Containers"] if allow_paused else 0)
                and info["Swarm"]["LocalNodeState"] == "inactive",
                "Docker engine identity or idle state is unverified")
        return (st.st_dev, st.st_ino, info["ID"]), info["Containers"], info["ContainersRunning"]

    def inventory(self, require_exited=True):
        rows = self.get("/containers/json?all=1")
        require(isinstance(rows, list) and len(rows) <= 4096, "Docker inventory is malformed")
        ids = {}
        for row in rows:
            require(isinstance(row, dict) and isinstance(row.get("Id"), str)
                    and DOCKER_ID.fullmatch(row["Id"]) and row["Id"] not in ids,
                    "Docker inventory contains an invalid or duplicate ID")
            require(not require_exited or row.get("State") == "exited",
                    "local Docker inventory contains non-exited work")
            ids[row["Id"]] = row.get("State")
        return set(ids) if require_exited else ids

    def inspect_exited(self, cid):
        live = self.get("/containers/" + cid + "/json")
        require(isinstance(live, dict) and live.get("Id") == cid,
                "Docker inspect does not match the exact container")
        state = live["State"]
        require(state["Status"] == "exited" and type(state["Pid"]) is int and state["Pid"] == 0
                and all(state[key] is False for key in ("Running", "Paused", "Restarting", "Dead")),
                "Docker inspect does not confirm exited execution")
        return live

    def check_exited(self, cid, pid):
        live = self.inspect_exited(cid)
        config, host = live["Config"], live["HostConfig"]
        labels = config["Labels"] if config["Labels"] is not None else {}
        require(isinstance(config["Env"], list)
                and [v for v in config["Env"] if v.startswith("POD_ID=")] == ["POD_ID=" + pid]
                and labels.get("com.autopod.pod-id", pid) == pid,
                "Docker container has conflicting or missing pod identity")
        require(host["Privileged"] is False and host["VolumesFrom"] in (None, [])
                and host["RestartPolicy"]["Name"] in ("", "no")
                and all(isinstance(host[key], str) and host[key] != "host"
                        and not host[key].startswith("container:")
                        for key in ("PidMode", "IpcMode", "NetworkMode")),
                "Docker execution uses unsupported namespaces or restart policy")

    def check_no_unbound_execution(self, inventory, ids, pid):
        require(len(inventory) <= 128, "too many containers to confirm exact Docker custody")
        for cid in sorted(inventory - ids):
            live = self.inspect_exited(cid)
            config, host = live["Config"], live["HostConfig"]
            require(isinstance(config["Env"], list)
                    and "POD_ID=" + pid not in config["Env"]
                    and (config["Labels"] or {}).get("com.autopod.pod-id") != pid,
                    "Docker inventory contains an unbound container for the fenced pod")
            require(host["VolumesFrom"] in (None, [])
                    and all(isinstance(host[key], str) and not host[key].startswith("container:")
                            for key in ("PidMode", "IpcMode", "NetworkMode")),
                    "unverified Docker namespace attachment")

    def check_absent(self, cid):
        require(self.get("/containers/" + cid + "/json", absent_container=cid) is None,
                "Docker exact inspect contradicts inventory omission")


# These are execution/admission ledgers, not cleanup receipts. Narrowly exclude
# auxiliary or unsettled work that a stopped Docker guest cannot account for.
UNSUPPORTED = {
    "open provider attempt": "provider_attempts WHERE pod_id=:pod AND ended_at IS NULL",
    "open retry admission": "task_retry_attempts WHERE pod_id=:pod AND ended_at IS NULL",
    "open rework admission": "rework_requests WHERE pod_id=:pod AND settled_at IS NULL",
    "open podsitter dispatch": "podsitter_action_audit WHERE pod_id=:pod AND dispatch_state='dispatching'",
    "open or external reviewer": """isolated_reviewer_runs WHERE pod_id=:pod
        AND (execution_target IS NOT 'local' OR state NOT IN ('completed','failed') OR cleanup IS NOT 'clean')""",
    "managed execution": "managed_pods WHERE pod_id=:pod",
    "native Goal execution": "pod_goals WHERE pod_id=:pod",
    "external delivery": "external_delivery_observations WHERE pod_id=:pod",
    "pipeline action": """action_audit WHERE pod_id=:pod
        AND action_name IN ('ado.run_test_pipeline','ado_run_test_pipeline')""",
    "unsettled GitHub operation": "github_operations WHERE pod_id=:pod AND state IN ('sending','uncertain')",
    "unsettled source publication": """source_publication_intents i WHERE pod_id=:pod AND NOT EXISTS
        (SELECT 1 FROM source_publication_receipts r WHERE r.intent_id=i.id)""",
    "admitted merge": "merge_intents WHERE pod_id=:pod",
    "source rewrite": "approval_source_rewrites WHERE pod_id=:pod",
    "checkpoint recovery": "retained_checkpoint_recoveries WHERE pod_id=:pod",
    "stalled worker recovery": "stalled_worker_recoveries WHERE pod_id=:pod",
    "coding continuation": "retained_coding_continuations WHERE pod_id=:pod",
    "sandbox wakeup": "sandbox_wakeup_intents WHERE pod_id=:pod",
    "sandbox recovery": "sandbox_recovery_requests WHERE pod_id=:pod",
    "artifact checks recovery": "artifact_checks_recoveries WHERE pod_id=:pod",
    "source adoption": "source_adoptions WHERE pod_id=:pod",
    "recovery fork": "recovery_forks WHERE parent_pod_id=:pod",
    "saved-work draft PR": "saved_work_draft_pr_operations WHERE pod_id=:pod",
    "fresh handoff": "fresh_handoff_preparations WHERE pod_id=:pod",
    "separate retained finalization": "retained_finalizations WHERE pod_id=:pod",
    "separate retained cleanup admission": "retained_cleanup_requests WHERE pod_id=:pod",
    "separate deletion admission": "deletion_cleanup_intents WHERE pod_id=:pod",
    "open source preservation": """validation_preservation_attempts p
        JOIN validation_dispatches d ON d.id=p.dispatch_id WHERE d.pod_id=:pod AND p.settled_at IS NULL""",
    "linked pod or dependent": """pods WHERE id<>:pod AND (
        linked_pod_id=:pod OR fix_pod_id=:pod OR depends_on_pod_id=:pod OR
        EXISTS(SELECT 1 FROM json_each(depends_on_pod_ids) WHERE value=:pod))""",
}

HISTORICAL_ONLY = {
    "saved-work draft PR": """saved_work_draft_pr_operations WHERE pod_id=:pod
        AND json_extract(body,'$.state') IS NOT 'published'
        AND json_extract(body,'$.state') IS NOT 'cancelled'""",
    "separate deletion admission": "deletion_cleanup_intents WHERE pod_id=:pod AND completed_at IS NULL",
}


def assert_provider_accounting_fenced(db, pid, closure):
    attempt = db.execute("""SELECT ordinal,
        julianday(started_at) <= julianday((
          SELECT accepted_at FROM operator_disposal_intents WHERE pod_id=:pod ORDER BY rowid LIMIT 1
        )) AS preceded_fence
        FROM provider_attempts WHERE pod_id=:pod AND ended_at IS NULL
        ORDER BY preceded_fence, ordinal LIMIT 1""", {"pod": pid}).fetchone()
    if attempt:
        require(attempt["preceded_fence"] == 1,
                f'open provider attempt {attempt["ordinal"]}: start does not precede the disposal fence')
        require(closure,
                f'open provider attempt {attempt["ordinal"]}: exact fenced execution closure missing')
    return attempt is not None


def check_profile(db, pod, target="local"):
    snapshot = db.execute("SELECT digest,payload FROM pod_launch_snapshots WHERE pod_id=?",
                          (pod["id"],)).fetchone()
    if snapshot or pod["launch_config_digest"] is not None:
        require(snapshot and snapshot["digest"] == pod["launch_config_digest"],
                "launch snapshot unavailable or uses a changed phase")
        launch = object_of(snapshot["payload"])
        execution = launch["resolvedExecution"]
        require(launch["digest"] == snapshot["digest"]
                and launch["intent"] == "task" and launch["worker"] is None
                and "derivation" not in launch and launch["requiredSidecarIds"] == []
                and launch["execution"]["target"] == execution["target"] == target
                and execution["sidecars"] == {}, "unsupported launch snapshot topology")
    else:
        # Legacy execution settings can still come from the live profile.
        name = pod["profile_name"]
        for _ in range(6):
            profile = db.execute("SELECT extends,test_pipeline FROM profiles WHERE name=?", (name,)).fetchone()
            require(profile is not None and (profile["test_pipeline"] is None
                    or decode(profile["test_pipeline"]) is None), "live legacy profile or pipeline is unsupported")
            name = profile["extends"]
            if name is None:
                break
        else:
            raise Refusal("unsupported legacy profile inheritance")
        frozen = object_of(pod["profile_snapshot"])
        require(frozen["name"] == pod["profile_name"]
                and frozen["executionTarget"] in ((None, target) if target == "local" else (target,))
                and frozen["testPipeline"] is None,
                "legacy profile snapshot has unsupported topology")


def assert_local_reviewers_closed(db, pod, engine, docker, inventory):
    # Only the ordinary, already-fenced local path calls this. Keep the existing
    # completed/failed predicate; for every other row, check execution, not spend.
    candidates = bounded_rows(db, """SELECT *, julianday(created_at) <= julianday(updated_at)
        AND julianday(updated_at) <= julianday((SELECT accepted_at FROM operator_disposal_intents
            WHERE pod_id=:pod ORDER BY rowid LIMIT 1)) AS before_fence
        FROM """ + UNSUPPORTED["open or external reviewer"], {"pod": pod["id"]})
    for run in candidates:
        require(run["execution_target"] == "local" and run["state"] == "uncertain"
                and run["cleanup"] == "clean", "open or external reviewer")
        cid = run["container_id"]
        require(isinstance(run["id"], str) and POD_ID.fullmatch(run["id"])
                and "docker_resource_key" in run.keys() and run["docker_resource_key"]
                and isinstance(cid, str) and DOCKER_ID.fullmatch(cid)
                and decode(run["docker_resource_key"]) == ["docker", engine, cid],
                "uncertain reviewer lacks exact creation binding on the observed Docker engine")
        require(run["allocation_attempted"] == 1 and run["bridge_create_state"] == "returned"
                and run["lifecycle_generation"] == pod["lifecycle_generation"] and run["before_fence"] == 1
                and run["configuration_digest"] and run["configuration_digest"] == pod["launch_config_digest"],
                "reviewer does not bind the current fenced pod generation and configuration")
        require(cid != pod["container_id"] and not db.execute("""SELECT 1 FROM isolated_reviewer_runs
                WHERE id<>? AND container_id=? LIMIT 1""", (run["id"], cid)).fetchone(),
                "conflicting reviewer container claim")
        require(cid not in inventory, "uncertain reviewer container is still present")
        docker.check_absent(cid)


def disposal_fence(db, pod, target, ordinary=False, reviewer_observation=None):
    pid, generation, cid = (pod[key] for key in ("id", "lifecycle_generation", "container_id"))
    if target == "sandbox" and not ordinary:
        require(db.execute("""SELECT 1 FROM operator_disposal_intents WHERE pod_id=:pod
            AND json_extract(request,'$.intent')='azure-sandbox-kill'
            UNION ALL SELECT 1 FROM operator_disposal_events WHERE pod_id=:pod
            AND kind='azure-selection-v1' LIMIT 1""", {"pod": pid}).fetchone() is None,
            "modern Azure Kill restart qualification unsupported")
    id_pattern = DOCKER_ID if target == "local" else SANDBOX_ID
    require(pod["execution_target"] == target and pod["agent_mode"] == "auto"
            and pod["output_mode"] == "pr" and pod["output_target"] in ("pr", "branch")
            and isinstance(pod["worktree_path"], str) and pod["worktree_path"].startswith("/")
            and isinstance(pod["branch"], str) and pod["branch"]
            and ((isinstance(cid, str) and id_pattern.fullmatch(cid))
                 or (ordinary and target == "sandbox" and cid is None))
            and type(generation) is int and generation >= 0,
            "unsupported task or missing exact container identity")
    task = db.execute("""
        SELECT e.task_id,e.execution_id FROM task_executions e JOIN logical_tasks t ON t.id=e.task_id
        WHERE e.pod_id=? AND t.root_pod_id=e.pod_id AND e.parent_pod_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM retained_task_executions x
            WHERE x.task_id=e.task_id AND x.pod_id<>e.pod_id)
    """, (pid,)).fetchone()
    require(task is not None, "task membership is missing or not a singleton")
    intents = db.execute("""SELECT * FROM operator_disposal_intents
        WHERE pod_id=? OR task_id=? ORDER BY rowid LIMIT 4""", (pid, task["task_id"])).fetchall()
    require(0 < len(intents) <= (3 if ordinary and target == "sandbox" else 2),
            "exact operator disposal fence unavailable")
    prior_intent = None
    keys = {}
    for intent in intents:
        request, actor, subject = (object_of(intent[key]) for key in ("request", "actor", "subject"))
        modern = ordinary and target == "sandbox" and request.get("intent") == "azure-sandbox-kill"
        require(intent["pod_id"] == pid and intent["task_id"] == task["task_id"]
                and intent["generation"] == generation and request.get("expectedGeneration") == generation
                and type(request["expectedGeneration"]) is int
                and isinstance(intent["request_key"], str)
                and re.fullmatch(r"[a-zA-Z0-9-]{1,64}", intent["request_key"])
                and request.get("requestKey") == intent["request_key"]
                and (modern or request.get("intent") in ("kill", "delete"))
                and set(request) <= ({"requestKey", "expectedGeneration", "intent", "acknowledgeDataLoss"}
                                     | ({"previewToken"} if modern else set())
                                     | ({"expectedContainerId"} if target == "local" else set()))
                and ("expectedContainerId" not in request or (
                    request["intent"] == "kill" and request["expectedContainerId"] == cid))
                and (not modern or (isinstance(request.get("previewToken"), str)
                                    and SANDBOX_ID.fullmatch(request["previewToken"])))
                and ("acknowledgeDataLoss" not in request or request["acknowledgeDataLoss"] is True)
                and (request["intent"] == "kill" or request.get("acknowledgeDataLoss") is True)
                and (prior_intent is None or (prior_intent, request["intent"]) == ("kill", "delete")
                     or (modern and prior_intent in ("kill", "delete")))
                and actor.get("type") == "human" and isinstance(actor.get("userId"), str)
                and actor["userId"].strip() and intent["accepted_at"]
                and subject.get("scope") == "exact-pod-unpublished-resources"
                and subject.get("id") == pid and subject.get("lifecycle_generation") == generation
                and type(subject["lifecycle_generation"]) is int
                and subject.get("status") in KNOWN
                and (ordinary or subject["status"] == pod["status"])
                and all(key in subject and subject[key] == pod[key] for key in
                        ("container_id", "execution_target", "worktree_path", "branch")),
                "operator disposal does not bind the current exact human subject")
        prior_intent = request["intent"]
        keys[intent["request_key"]] = prior_intent

    require(not any(pod[key] is not None for key in (
        "linked_pod_id", "fix_pod_id", "depends_on_pod_id", "recovery_worktree_path", "series_id"
    )), "pod has linked, series or recovery execution")
    for key, empty in (("depends_on_pod_ids", []), ("require_sidecars", []),
                       ("sidecar_container_ids", {}), ("test_run_branches", [])):
        require(pod[key] is None or decode(pod[key]) == empty, "unsupported topology in " + key)
    check_profile(db, pod, target)
    for reason, query in UNSUPPORTED.items():
        if ordinary and target == "local" and reason == "open or external reviewer" and reviewer_observation:
            assert_local_reviewers_closed(db, pod, *reviewer_observation)
            continue
        if ordinary and reason == "open provider attempt":
            continue  # Checked against the complete backend-specific closure below.
        if ordinary and target == "local" and reason == "stalled worker recovery":
            continue  # Exact settled recovery is checked alongside Docker worker history.
        if target == "sandbox" and reason == "sandbox wakeup":
            continue  # Azure checks settled historical exact claims below.
        if ordinary:
            query = HISTORICAL_ONLY.get(reason, query)
        require(db.execute("SELECT 1 FROM " + query + " LIMIT 1", {"pod": pid}).fetchone() is None, reason)
    return task, keys


def execution_claims(db, pod, engine, ordinary=False, reviewer_observer=None):
    pid, generation, cid = (pod[key] for key in ("id", "lifecycle_generation", "container_id"))
    task, keys = disposal_fence(db, pod, "local", ordinary,
                                (engine, *reviewer_observer) if reviewer_observer else None)

    ids = {cid}
    engine_bound = set()
    closed = set()
    latest_closure = None
    journal = VerificationJournal(engine, local=True)
    for event in bounded_rows(db, """SELECT e.* FROM operator_disposal_events e
        WHERE e.pod_id=? ORDER BY e.sequence""", (pid,)):
        kind, evidence = event["kind"], decode(event["evidence"])
        require(event["request_key"] in keys, "unbound disposal evidence")
        if ordinary and journal.bookkeeping(event, evidence):
            continue
        if kind == "docker-execution-closed":
            references = evidence["containerIds"]
            require(evidence["engineId"] == engine and evidence["proof"] == "docker-containers-stopped"
                    and isinstance(references, list) and 0 < len(references) <= 32
                    and journal.observed(event, evidence, "docker-execution", references, ordinary)
                    and len(references) == len(set(references))
                    and all(DOCKER_ID.fullmatch(ref) for ref in references),
                    "unbound Docker execution closure receipt")
            closed.update(references)
            if event["request_key"] == next(reversed(keys)):
                require(latest_closure is None, "duplicate Docker execution closure receipt")
                latest_closure = set(references)
            continue
        if kind == "targets":
            require(isinstance(evidence, list), "invalid disposal target inventory")
            targets = evidence
        elif kind.startswith(("stop:", "stopped:", "remove:")):
            target = evidence["target"]
            # The cleanup workflow also records a stopped exact ID without an engine.
            if kind.startswith("stopped:") and target == kind.removeprefix("stopped:"):
                require(DOCKER_ID.fullmatch(target), "invalid disposal stop evidence")
                ids.add(target)
                continue
            require(isinstance(target, dict) and target.get("id") == kind.split(":", 1)[1],
                    "disposal evidence disagrees with the exact target")
            targets = [target]
        else:
            require(kind in ("diagnostic", "complete") or kind.startswith("absent:"),
                    "unknown disposal evidence")
            require(isinstance(evidence, dict), "invalid disposal evidence")
            if kind == "diagnostic":
                require(isinstance(evidence.get("message"), str), "invalid disposal diagnostic")
            elif kind == "complete":
                require((keys[event["request_key"]], evidence.get("state")) in
                        ([("kill", "stopped"), ("delete", "discarded")] if ordinary else [("kill", "stopped")]),
                        "disposal outcome conflicts with the retained current container")
            else:
                require(evidence.get("target") == kind.split(":", 1)[1] != "",
                        "invalid disposal absence evidence")
                require(ordinary or evidence["target"] != cid,
                        "disposal absence conflicts with the current container")
            continue
        for target in targets:
            require(isinstance(target, dict), "invalid disposal target")
            if target.get("kind") in ("host_worktree", "host_prepared_root"):
                require(isinstance(target.get("id"), str) and target["id"].startswith("/")
                        and isinstance(target.get("namespace"), str) and target["namespace"],
                        "invalid host cleanup target reference")
                continue
            require(target.get("kind") in ("docker_container", "docker_bridge")
                    and target.get("namespace") == engine and isinstance(target.get("id"), str)
                    and DOCKER_ID.fullmatch(target["id"]), "disposal target has an unknown or foreign engine")
            if target["kind"] == "docker_container":
                ids.add(target["id"])
                engine_bound.add(target["id"])

    journal.require_settled()
    recovered = {}
    if ordinary:
        for row in bounded_rows(db, """SELECT * FROM stalled_worker_recoveries
            WHERE pod_id=:pod OR task_id=:task""", {"pod": pid, "task": task["task_id"]}):
            receipt = object_of(row["receipt"])
            binding = object_of(row["binding"])
            run = binding["run"]
            require(row["pod_id"] == run["podId"] == pid and row["task_id"] == task["task_id"]
                    and receipt["state"] == "settled" and isinstance(receipt["settledAt"], str)
                    and receipt["settledAt"] and run["id"] not in recovered
                    and decode(binding["resourceKey"]) == ["docker", engine, row["container_id"]],
                    "stalled worker recovery has open or conflicting Docker custody")
            recovered[run["id"]] = (run["generation"], run["binding"], row["container_id"])
    has_recovery = bool(recovered)
    for run in bounded_rows(db, "SELECT * FROM task_agent_runs WHERE pod_id=?", (pid,)):
        binding = object_of(run["binding"])["resource"]
        proof = recovered.pop(run["id"], None)
        require(proof is None or proof == (run["generation"], run["binding"], binding["containerId"]),
                "stalled worker recovery does not bind the historical Docker run")
        require(run["ended_at"]
                and (run["outcome"] in ("completed", "failed", "paused", "stopped")
                     or (proof and run["outcome"] is None))
                and (run["generation"] == generation or (ordinary and 0 < run["generation"] < generation))
                and binding["executionTarget"] == "local"
                and DOCKER_ID.fullmatch(binding["containerId"]), "open or unsupported worker run")
        ids.add(binding["containerId"])
    require(not recovered, "stalled worker recovery lacks its original Docker run")
    for dispatch in bounded_rows(db, "SELECT * FROM validation_dispatches WHERE pod_id=?", (pid,)):
        binding = object_of(dispatch["binding"])
        require(dispatch["generation"] == binding["generation"]
                and (dispatch["generation"] == generation
                     or (ordinary and 0 < dispatch["generation"] < generation))
                and dispatch["task_id"] == binding["taskId"] == task["task_id"]
                and binding["podId"] == pid and binding["admissionId"] == dispatch["admission_id"]
                and binding["cycle"] == dispatch["cycle"] and binding["executionTarget"] == "local"
                and binding["worktreePath"] == pod["worktree_path"]
                and DOCKER_ID.fullmatch(binding["containerId"]), "unsupported validation execution binding")
        require(decode(binding["resourceScope"]) == ["docker", engine, binding["containerId"]],
                "validation dispatch has an unknown or foreign engine")
        ids.add(binding["containerId"])
        engine_bound.add(binding["containerId"])
    for allocation in bounded_rows(db, """SELECT a.*,f.kind,f.evidence FROM retained_allocation_attempts a
        LEFT JOIN retained_allocation_facts f ON f.attempt_id=a.id AND f.kind<>'create-reply'
        WHERE a.pod_id=? OR a.task_id=?""", (pid, task["task_id"])):
        require(allocation["pod_id"] == pid and allocation["execution_id"] == task["execution_id"]
                and allocation["task_id"] == task["task_id"]
                and (allocation["generation"] == generation
                     or (ordinary and 0 < allocation["generation"] < generation))
                and allocation["recovery_id"] is None and allocation["kind"] == "owned"
                and allocation["role"] in ("container", "bridge", "original-worktree"),
                "unverified or unsupported allocation")
        evidence = object_of(allocation["evidence"])
        if allocation["role"] in ("container", "bridge"):
            require(evidence.get("engineId") == engine and DOCKER_ID.fullmatch(evidence["id"]),
                    "allocation has an unknown or foreign engine")
        if allocation["role"] == "container":
            ids.add(evidence["id"])
            engine_bound.add(evidence["id"])
    require(cid in engine_bound, "current container has no durable binding to the observed Docker engine")
    # A worker binding's local target identifies a backend, not an engine.
    # An exact ID must be anchored before this engine can establish its absence.
    require(ids <= engine_bound, "historical container has no durable binding to the observed Docker engine")
    require(closed <= ids, "Docker closure receipt lacks independent resource custody")
    require(not has_recovery or latest_closure == ids,
            "stalled worker recovery requires an exact fenced Docker execution closure receipt")
    fenced_accounting = ordinary and assert_provider_accounting_fenced(db, pid, latest_closure == ids)
    require(db.execute("""WITH ids AS (SELECT value FROM json_each(:ids))
        SELECT 1 FROM retained_pods WHERE id<>:pod AND container_id IN ids
        UNION ALL SELECT 1 FROM retained_pods p,json_each(p.sidecar_container_ids) WHERE value IN ids
        UNION ALL SELECT 1 FROM retained_task_agent_runs WHERE pod_id<>:pod
            AND json_extract(binding,'$.resource.containerId') IN ids
        UNION ALL SELECT 1 FROM validation_dispatches WHERE pod_id<>:pod
            AND json_extract(binding,'$.containerId') IN ids
        UNION ALL SELECT 1 FROM retained_allocation_attempts a JOIN retained_allocation_facts f
            ON f.attempt_id=a.id WHERE a.pod_id<>:pod AND json_extract(f.evidence,'$.id') IN ids
        UNION ALL SELECT 1 FROM retained_finalization_resources WHERE pod_id<>:pod AND container_id IN ids
        UNION ALL SELECT 1 FROM stalled_worker_recoveries WHERE pod_id<>:pod AND container_id IN ids
        UNION ALL SELECT 1 FROM retained_checkpoint_recoveries WHERE pod_id<>:pod AND container_id IN ids
        UNION ALL SELECT 1 FROM delivery_cleanup_holds WHERE container_id IN ids
        UNION ALL SELECT 1 FROM managed_validations WHERE container_id IN ids
        UNION ALL SELECT 1 FROM isolated_reviewer_runs WHERE container_id IN ids
        LIMIT 1""", {"pod": pid, "ids": json.dumps(sorted(ids))}).fetchone() is None,
        "another pod claims an exact container")
    if ordinary:
        require(not pod["last_validation_result"] or
                not termination_unverified(object_of(pod["last_validation_result"])),
                "unverified Docker validation projection lacks immutable execution closure")
    if ordinary and (pod["status"] != "review_required" or fenced_accounting or has_recovery):
        history = bounded_rows(db, """SELECT d.id,d.admission_id,r.result,o.result AS outcome_result,
            a.started_at,a.ended_at,a.outcome
            FROM validation_dispatches d
            LEFT JOIN validation_dispatch_results r ON r.dispatch_id=d.id
            LEFT JOIN validation_dispatch_outcomes o ON o.dispatch_id=d.id
            LEFT JOIN task_retry_attempts a ON a.id=d.admission_id AND a.pod_id=d.pod_id
                AND a.task_id=d.task_id AND a.generation=d.generation AND a.stage='validation'
            WHERE d.pod_id=?""", (pid,))
        admissions = set()
        for dispatch in history:
            require(dispatch["result"] and dispatch["started_at"] and dispatch["ended_at"]
                    and dispatch["outcome"] in ("pass", "nonretryable", "transient", "cancelled")
                    and dispatch["admission_id"] not in admissions, "incomplete Docker validation history")
            require(not termination_unverified(object_of(dispatch["result"]))
                    and (not dispatch["outcome_result"] or
                         not termination_unverified(object_of(dispatch["outcome_result"]))),
                    "unverified Docker validation termination")
            admissions.add(dispatch["admission_id"])
        for admission in bounded_rows(db, """SELECT id,task_id,execution_id,generation
            FROM task_retry_attempts WHERE pod_id=? AND stage='validation' AND started_at IS NOT NULL""", (pid,)):
            require(admission["id"] in admissions and admission["task_id"] == task["task_id"]
                    and admission["execution_id"] == task["execution_id"]
                    and 0 < admission["generation"] <= generation, "unbound Docker validation admission")
    return ids, fenced_accounting or has_recovery


def bounded_rows(db, sql, bindings):
    rows = db.execute(sql + " LIMIT 65", bindings).fetchall()
    require(len(rows) < 65, "too many execution claims")
    return rows


def termination_unverified(result):
    failure = (result or {}).get("infrastructureFailure") or {}
    return (failure.get("code") in ("EXEC_EXIT_UNVERIFIED", "CONTINUATION_OUTCOME_UNVERIFIED",
                                   "AZURE_SANDBOX_EXEC_INVALID_RESPONSE",
                                   "VALIDATION_ENGINE_TERMINATION_UNVERIFIED")
            or (failure.get("execution") or {}).get("cleanup") in ("failed", "unverified"))


def human(evidence):
    actor = evidence.get("observedBy")
    return (isinstance(actor, dict) and actor.get("type") == "human"
            and isinstance(actor.get("userId"), str) and actor["userId"].strip()
            and isinstance(evidence.get("observedAt"), str) and evidence["observedAt"])


class VerificationJournal:
    """Parse only the immutable events of one already-fenced pod, in SQLite sequence order.
    A verification request or a finished read is never evidence that execution stopped.
    """

    def __init__(self, scope, local=False):
        self.scope = scope
        self.local = local
        self.pending = {}
        self.proved = set()

    def bookkeeping(self, row, evidence):
        key, kind = row["request_key"], row["kind"]
        if kind == "verification-requested-v1":
            op, refs = evidence.get("operation"), evidence.get("resourceIds")
            actor = evidence.get("requestedBy")
            pattern = DOCKER_ID if self.local else SANDBOX_ID
            require(isinstance(actor, dict)
                    and actor.get("type") == "human" and isinstance(actor.get("userId"), str)
                    and actor["userId"].strip() and evidence.get("scope") == self.scope
                    and op in (("docker-execution",) if self.local else ("azure-execution", "azure-subject"))
                    and isinstance(refs, list) and 0 < len(refs) <= 32
                    and all(isinstance(ref, str) and pattern.fullmatch(ref) for ref in refs)
                    and len(set(refs)) == len(refs) and (op != "azure-subject" or len(refs) == 1)
                    and isinstance(evidence.get("bindingHash"), str)
                    and re.fullmatch(r"[a-f0-9]{64}", evidence["bindingHash"]),
                    "unbound disposal verification request")
            latest = (row["sequence"], op, sorted(refs))
            previous = self.pending.get(key)
            # A fresh authenticated check can supersede an interrupted check of the
            # same subject. It does not inherit proof, or settle a different operation.
            require(not previous or (previous[0] < latest[0] and previous[1:] == latest[1:]),
                    "overlapping verification of a different disposal subject")
            self.proved.discard(key)
            self.pending[key] = latest
            return True
        if kind.startswith("verification-finished:"):
            bound = self.pending.get(key)
            require(bound and kind == "verification-finished:" + str(bound[0])
                    and evidence == {}, "unbound verification completion")
            del self.pending[key]
            self.proved.discard(key)
            return True
        return False

    def observed(self, row, evidence, operation, refs, ordinary, modern_sequence=None):
        key = row["request_key"]
        bound = self.pending.get(key)
        matches = bound and (operation, sorted(refs)) == bound[1:] and bound[0] < row["sequence"]
        if human(evidence):
            if matches:
                self.proved.add(key)
            return True
        actor = evidence.get("observedBy")
        seq = actor.get("authoritySequence") if isinstance(actor, dict) else None
        require(ordinary and isinstance(actor, dict) and actor.get("type") == "daemon-recovery"
                and type(seq) is int and 0 < seq < row["sequence"]
                and isinstance(evidence.get("observedAt"), str) and evidence["observedAt"]
                and ((matches and seq == bound[0]) or (not bound and seq == modern_sequence)),
                "recovered observation lacks its exact preceding authorization")
        if matches:
            self.proved.add(key)
        return True

    def require_settled(self):
        require(not (self.pending.keys() - self.proved), "interrupted disposal observation is unverified")


def azure_disposal_events(db, keys, requests, pod, scope, ids, ordinary):
    modern = "azure-sandbox-kill" in requests.values()
    selection, final = None, False
    dispatched, absent = set(), set()
    validation = {}
    legacy_closure = False
    journal = VerificationJournal(scope)
    modern_sequence = None
    latest = next(reversed(requests))
    for row in bounded_rows(db, """SELECT * FROM operator_disposal_events
        WHERE pod_id=:pod ORDER BY sequence""", keys):
        key, kind = row["request_key"], row["kind"]
        require(key in requests, "unbound Azure disposal evidence")
        evidence = object_of(row["evidence"])
        if ordinary and requests[key] != "azure-sandbox-kill" and journal.bookkeeping(row, evidence):
            continue
        if kind == "diagnostic":
            continue
        if kind == "sandbox-execution-closed" and requests[key] != "azure-sandbox-kill":
            historical = evidence["sandboxIds"]
            require(evidence["scope"] == scope and isinstance(historical, list)
                    and bool(historical) and set(historical) <= ids, "unbound Azure disposal receipt target")
            # Older receipts can identify historical targets without attesting closure.
            # Do not upgrade one lacking observer attribution into accounting/validation proof.
            actor = evidence.get("observedBy")
            attributed = human(evidence) or (isinstance(actor, dict) and actor.get("type") == "daemon-recovery")
            proved = ordinary and key == latest and attributed and journal.observed(
                row, evidence, "azure-execution", historical, ordinary)
            if proved:
                require(not legacy_closure and evidence["proof"] == "azure-sandboxes-absent"
                        and sorted(historical) == sorted(ids),
                        "Azure execution closure does not cover the current exact allocation set")
                legacy_closure = True
            if ordinary and key == latest and "validationBinding" in evidence:
                captures = decode(evidence["validationBinding"])
                require(not validation and isinstance(captures, list) and 0 < len(captures) <= 32
                        and proved and evidence["proof"] == "azure-sandboxes-absent"
                        and sorted(historical) == sorted(ids), "invalid Azure validation closure receipt")
                validation = {capture["id"]: capture for capture in captures}
                require(len(validation) == len(captures), "duplicate Azure validation closure")
            continue
        require(modern and key == latest and not final, "conflicting Azure disposal operation")
        if kind == "azure-selection-v1":
            live = evidence["liveIds"]
            require(selection is None and evidence["podId"] == pod["id"]
                    and evidence["generation"] == pod["lifecycle_generation"] and evidence["scope"] == scope
                    and sorted(evidence["sandboxIds"]) == sorted(ids)
                    and isinstance(live, list) and bool(live) and len(live) == len(set(live))
                    and set(live) <= ids and isinstance(evidence.get("bindingHash"), str)
                    and re.fullmatch(r"[a-f0-9]{64}", evidence["bindingHash"]),
                    "modern Azure Kill has no matching immutable selection")
            selection = set(live)
            modern_sequence = row["sequence"]
        elif kind.startswith("azure-delete:"):
            sid = kind.removeprefix("azure-delete:")
            require(selection and sid in selection and sid not in dispatched
                    and evidence == {"sandboxId": sid, "scope": scope},
                    "modern Azure Kill has an unbound DELETE effect")
            dispatched.add(sid)
        elif kind.startswith("absent:"):
            sid = kind.removeprefix("absent:")
            require(selection and sid in ids and sid not in absent
                    and (sid not in selection or sid in dispatched)
                    and evidence["target"] == sid
                    and journal.observed(row, evidence, "modern-azure", ids, ordinary, modern_sequence),
                    "modern Azure Kill has an unbound absence effect")
            absent.add(sid)
        else:
            require(kind == "azure-sandbox-deletion-verified"
                    and journal.observed(row, evidence, "modern-azure", ids, ordinary, modern_sequence)
                    and evidence["proof"] == "azure-sandboxes-absent" and evidence["scope"] == scope
                    and sorted(evidence["sandboxIds"]) == sorted(ids)
                    and absent == ids and dispatched == selection,
                    "modern Azure Kill has incomplete verification or effects")
            final = True
    journal.require_settled()
    require(not modern or final, "modern Azure Kill has no verified exact deletion receipt")
    return modern or legacy_closure or bool(validation), validation


def azure_claims(db, pod, ordinary=False):
    task, requests = disposal_fence(db, pod, "sandbox", ordinary)
    pid, generation, cid = (pod[key] for key in ("id", "lifecycle_generation", "container_id"))
    require(generation > 0, "Azure lifecycle generation unavailable")
    keys = {"pod": pid, "task": task["task_id"], "execution": task["execution_id"]}
    unsupported = {
        "additional task execution": "retained_task_executions WHERE task_id=:task AND pod_id<>:pod",
        "historical linked pod or dependent": """retained_pods WHERE id<>:pod AND (
           linked_pod_id=:pod OR fix_pod_id=:pod OR depends_on_pod_id=:pod OR
           EXISTS(SELECT 1 FROM json_each(depends_on_pod_ids) WHERE value=:pod))""",
        "managed Azure allocation": "managed_sandbox_allocations WHERE pod_id=:pod",
        "delivery custody with independent resource claims": "delivery_cleanup_holds WHERE pod_id=:pod",
        "open delivery operation": """delivery_intents WHERE (pod_id=:pod OR task_id=:task)
           AND state IN ('creating','uncertain')""",
        "validation recovery custody": "validation_recovery_intents WHERE pod_id=:pod OR task_id=:task",
        "open finalization operation": """pod_finalizations WHERE pod_id=:pod AND
           (agent_settled_at IS NULL OR phase IN ('running','preserving','finalizing'))""",
        "publication resource custody": """source_publication_resources r JOIN source_publication_intents i ON i.id=r.intent_id
           WHERE i.pod_id=:pod AND r.container_id IS NOT NULL""",
        "retained finalization resource custody": "retained_finalization_resources WHERE pod_id=:pod",
    }
    budget = "validation_recovery_budgets WHERE (pod_id=:pod OR task_id=:task)"
    if ordinary:
        budget += " AND (julianday(expires_at) IS NULL OR julianday(expires_at) > julianday('now'))"
    unsupported["validation recovery budget still usable or unverified"] = budget
    for reason, query in unsupported.items():
        require(db.execute("SELECT 1 FROM " + query + " LIMIT 1", keys).fetchone() is None, reason)
    observed = {}
    for row in bounded_rows(db, "SELECT resource_key,sandbox_id FROM sandbox_compute_cost WHERE pod_id=:pod", keys):
        sid = row["sandbox_id"]
        binding = decode(row["resource_key"])
        require(isinstance(binding, list) and len(binding) == 2 and binding[1] == sid
                and SANDBOX_ID.fullmatch(sid) and sid not in observed, "invalid or conflicting Azure resource key")
        observed[sid] = binding[0]
    require(0 < len(observed) <= 32 and (cid in observed or (ordinary and cid is None)),
            "current Azure allocation lacks a bounded exact scope")
    scope = next(iter(observed.values()))
    scope_fields = decode(scope)
    require(isinstance(scope_fields, list) and len(scope_fields) == 4
            and all(isinstance(part, str) and part for part in scope_fields)
            and all(value == scope for value in observed.values()), "unknown or conflicting historical Azure scope")
    ids = set(observed)
    claimed = {cid: generation} if cid else {}
    workers = {}

    def claim(sid, at_generation):
        claimed[sid] = min(claimed.get(sid, at_generation), at_generation)

    for row in bounded_rows(db, "SELECT * FROM task_agent_runs WHERE pod_id=:pod", keys):
        resource = object_of(row["binding"])["resource"]
        require(row["ended_at"] and row["outcome"] in ("completed", "failed", "paused", "stopped")
                and 0 < row["generation"] <= generation and resource["executionTarget"] == "sandbox"
                and resource["containerId"] in ids, "open or unbound Azure worker run")
        claim(resource["containerId"], row["generation"])
        workers[row["id"]] = row["generation"]

    require_absence, validation_closure = azure_disposal_events(db, keys, requests, pod, scope, ids, ordinary)
    if ordinary:
        assert_provider_accounting_fenced(db, pid, require_absence)
    if cid is None:
        require_absence = True
    projection = object_of(pod["last_validation_result"]) if pod["last_validation_result"] else None
    projection_bound = False
    dispatches = {}
    for row in bounded_rows(db, """SELECT d.*,r.result,r.result_hash AS result_hash,
        o.result AS outcome_result,o.result_hash AS outcome_hash,
        p.result_hash AS publication_hash,p.result AS publication_result
        FROM validation_dispatches d LEFT JOIN validation_dispatch_results r ON r.dispatch_id=d.id
        LEFT JOIN validation_dispatch_outcomes o ON o.dispatch_id=d.id
        LEFT JOIN validation_logical_publications p ON p.dispatch_id=d.id
        WHERE d.pod_id=:pod OR d.task_id=:task""", keys):
        binding = object_of(row["binding"])
        require(row["task_id"] == binding["taskId"] == task["task_id"]
                and row["pod_id"] == binding["podId"] == pid
                and 0 < row["generation"] == binding["generation"] <= generation
                and row["admission_id"] == binding["admissionId"] and row["cycle"] == binding["cycle"]
                and binding["executionTarget"] == "sandbox" and binding["resourceScope"] == scope
                and binding["containerId"] in ids and binding["worktreePath"] == pod["worktree_path"],
                "open or unbound Azure validation dispatch")
        result = object_of(row["result"]) if row["result"] else None
        outcome = object_of(row["outcome_result"]) if row["outcome_result"] else None
        if not result or termination_unverified(result) or termination_unverified(outcome):
            proof = validation_closure.pop(row["id"], None)
            require(proof and proof["binding"] == binding and binding["generation"] == generation
                    and binding["containerId"] == cid and proof["hashes"] == {
                        "result": row["result_hash"], "outcome": row["outcome_hash"],
                        "publication": row["publication_hash"],
                    }, "unverified Azure validation has no matching absence closure")
            published = object_of(row["publication_result"]) if row["publication_result"] else None
            if projection and (projection == result or projection == published):
                projection_bound = projection.get("executionDispatchId", row["id"]) == row["id"]
        else:
            require(result.get("podId") == pid and result.get("overall") in ("pass", "fail")
                    and isinstance(result.get("timestamp"), str) and result["timestamp"],
                    "invalid Azure validation result")
        require(row["admission_id"] not in dispatches, "conflicting Azure validation admission")
        dispatches[row["admission_id"]] = (row["generation"], binding["containerId"])
        claim(binding["containerId"], row["generation"])
    require(not validation_closure, "Azure validation closure no longer binds the selected execution")
    if termination_unverified(projection):
        require(projection_bound,
            "unverified Azure validation projection lacks exact closure")
    for row in bounded_rows(db, """SELECT i.*,r.intent_id AS result_id FROM validation_source_intents i
        LEFT JOIN validation_source_results r ON r.intent_id=i.id WHERE i.pod_id=:pod""", keys):
        binding = object_of(row["binding"])
        require(row["result_id"] and row["generation"] == binding["generation"]
                and binding["podId"] == pid and binding["taskId"] == task["task_id"]
                and binding["executionTarget"] == "sandbox" and binding["worktreePath"] == pod["worktree_path"]
                and dispatches.get(binding["admissionId"]) == (row["generation"], binding["containerId"]),
                "open or unbound Azure validation source claim")
    startups = set()
    for row in bounded_rows(db, """SELECT * FROM task_retry_attempts
        WHERE pod_id=:pod OR task_id=:task OR execution_id=:execution""", keys):
        require(row["pod_id"] == pid and row["task_id"] == task["task_id"]
                and row["execution_id"] == task["execution_id"] and 0 < row["generation"] <= generation
                and row["ended_at"], "open or conflicting Azure admission")
        if row["stage"] == "validation" and row["started_at"]:
            require(row["outcome"] in ("pass", "nonretryable", "transient", "cancelled")
                    and dispatches.pop(row["id"], (None, None))[0] == row["generation"],
                    "started Azure validation admission has no settled exact dispatch")
        elif row["stage"] == "sandbox_startup" and row["started_at"]:
            require(row["outcome"] == "pass" and row["generation"] not in startups,
                    "Azure startup admission has an uncertain or ambiguous allocation")
            startups.add(row["generation"])
        elif row["stage"] == "worker":
            require(row["outcome"] in ("pass", "nonretryable", "transient", "cancelled")
                    and workers.pop(row["id"], None) == row["generation"],
                    "Azure worker admission has no settled exact run")
        else:
            require(row["outcome"] in ("pass", "nonretryable", "transient", "cancelled")
                    and row["stage"] in ("validation", "sandbox_startup", "codex_interruption"),
                    "unsupported Azure admission")
    require(not dispatches, "Azure validation dispatch has no settled owning admission")
    require(not workers, "Azure worker run has no settled owning admission")
    require(set(claimed) == ids and set(claimed.values()) == startups and len(ids) == len(startups),
            "Azure allocations and successful startup admissions do not bind one-to-one")
    marked = set()
    for row in bounded_rows(db, """SELECT a.*,f.kind,f.evidence,r.attempt_id AS create_reply
        FROM retained_allocation_attempts a
        LEFT JOIN retained_allocation_facts f ON f.attempt_id=a.id AND f.kind<>'create-reply'
        LEFT JOIN retained_allocation_facts r ON r.attempt_id=a.id AND r.kind='create-reply'
        WHERE a.pod_id=:pod OR a.task_id=:task OR a.execution_id=:execution""", keys):
        # The Docker allocation inventory records this marker before ordinary
        # Azure provisioning. The independently owned startup accounts for it.
        require(row["pod_id"] == pid and row["task_id"] == task["task_id"]
                and row["execution_id"] == task["execution_id"] and row["generation"] in startups
                and row["generation"] not in marked
                and row["recovery_id"] is None and row["role"] == "unsupported"
                and row["locator"] == "provisioning" and row["kind"] == "unverified"
                and row["create_reply"] is None
                and object_of(row["evidence"]) == {"detail": "unsupported-provisioning-topology"},
                "unsupported or unresolved Azure allocation journal")
        marked.add(row["generation"])

    keys["ids"] = json.dumps(sorted(ids))
    for row in bounded_rows(db, """SELECT * FROM sandbox_wakeup_intents
        WHERE pod_id=:pod OR sandbox_id IN (SELECT value FROM json_each(:ids))""", keys):
        require(row["pod_id"] == pid and row["sandbox_id"] in ids and row["ended_at"]
                and decode(row["resource_key"]) == [scope, row["sandbox_id"]],
                "open or conflicting Azure wake claim")
    require(db.execute("""WITH ids AS (SELECT value FROM json_each(:ids))
        SELECT 1 FROM retained_pods WHERE id<>:pod AND container_id IN ids
        UNION ALL SELECT 1 FROM retained_pods p,json_each(p.sidecar_container_ids) WHERE value IN ids
        UNION ALL SELECT 1 FROM sandbox_compute_cost WHERE pod_id<>:pod AND sandbox_id IN ids
        UNION ALL SELECT 1 FROM managed_sandbox_allocations WHERE pod_id<>:pod AND sandbox_id IN ids
        UNION ALL SELECT 1 FROM retained_task_agent_runs WHERE pod_id<>:pod
            AND json_extract(binding,'$.resource.containerId') IN ids
        UNION ALL SELECT 1 FROM validation_dispatches WHERE pod_id<>:pod
            AND json_extract(binding,'$.containerId') IN ids
        UNION ALL SELECT 1 FROM retained_finalization_resources WHERE container_id IN ids
        UNION ALL SELECT 1 FROM retained_allocation_facts f JOIN retained_allocation_attempts a
            ON a.id=f.attempt_id WHERE json_extract(f.evidence,'$.id') IN ids
        UNION ALL SELECT 1 FROM source_publication_resources WHERE container_id IN ids
        UNION ALL SELECT 1 FROM validation_source_intents WHERE pod_id<>:pod
            AND json_extract(binding,'$.containerId') IN ids
        UNION ALL SELECT 1 FROM isolated_reviewer_runs WHERE container_id IN ids
        UNION ALL SELECT 1 FROM managed_validations WHERE container_id IN ids
        UNION ALL SELECT 1 FROM sandbox_recovery_requests WHERE sandbox_id IN ids
        UNION ALL SELECT 1 FROM retained_checkpoint_recoveries WHERE container_id IN ids
        UNION ALL SELECT 1 FROM artifact_checks_recoveries WHERE container_id IN ids
        UNION ALL SELECT 1 FROM stalled_worker_recoveries WHERE container_id IN ids
        UNION ALL SELECT 1 FROM external_delivery_observations WHERE sandbox_id IN ids
        UNION ALL SELECT 1 FROM delivery_cleanup_holds WHERE container_id IN ids
        LIMIT 1""", keys).fetchone() is None, "foreign or auxiliary Azure resource claim")
    return scope, sorted(ids), require_absence


def azure_idle(db, pod, db_path, pid, drain, ordinary=False):
    # Older releases have no daemon-owned read path. Keep a named blocker.
    address = db_path.parent / ".hosted-restart" / (pid + ".sock")
    require(address.is_socket(), "compatible live Azure restart observer unavailable")
    directory = address.parent.lstat()
    require(stat.S_ISDIR(directory.st_mode) and stat.S_IMODE(directory.st_mode) == 0o700
            and directory.st_uid == os.geteuid(), "Azure restart observer directory is not private")
    scope, ids, require_absence = azure_claims(db, pod, ordinary)
    with socket.socket(socket.AF_UNIX) as provider:
        provider.settimeout(13)
        provider.connect(str(address))
        credentials = provider.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        peer, uid, _ = struct.unpack("3i", credentials)
        require(str(peer) == pid and uid == os.geteuid(), "Azure observer is not the live daemon")
        request = {"podId": pod["id"], "generation": pod["lifecycle_generation"],
                   "scope": scope, "ids": ids, "drain": drain}
        provider.sendall(json.dumps(request).encode() + b"\n")
        with provider.makefile("rb") as response:
            raw = response.readline(MAX_BODY + 1)
    require(raw.endswith(b"\n"), "incomplete Azure observation")
    evidence = decode(raw)
    require(isinstance(evidence, dict) and evidence.get("version") == 1,
            "live Azure restart observer could not prove idle execution in the exact subject and scope")
    inventory, exact = evidence["inventory"], evidence["exact"]
    require(isinstance(inventory, list) and len(inventory) <= 4096 and isinstance(exact, list)
            and len(exact) == len(ids), "incomplete Azure inventory or exact observations")
    states = {}
    for entry in exact:
        sid = entry["id"]
        require(sid in ids and sid not in states and entry["state"] in ("stopped", "absent", "running", "unknown"),
                "exact Azure state or ownership is unverified")
        states[sid] = entry["state"]
    if "running" in states.values():
        raise AzureRunning("exact Azure execution is running")
    require("unknown" not in states.values(), "exact Azure state or ownership is unverified")
    require(not require_absence or set(states.values()) == {"absent"},
            "exact Azure absence is required for the selected history")
    listed = set()
    for entry in inventory:
        sid, owner, managed_by, state = (entry[key] for key in ("id", "owner", "managedBy", "state"))
        require(SANDBOX_ID.fullmatch(sid) and sid not in listed
                and all(field is None or (isinstance(field, str) and field)
                        for field in (owner, managed_by, state)), "malformed Azure inventory")
        listed.add(sid)
        require(managed_by != "autopod" or bool(owner), "unattributed Autopod sandbox")
        if ordinary and managed_by == "autopod" and owner != pod["id"]:
            require(state in ("Stopped", "Suspended"),
                    "Azure inventory contains independently active or unverified Autopod work")
        if owner == pod["id"] or sid in states:
            if owner == pod["id"] and managed_by == "autopod" and state == "Running":
                raise AzureRunning("Azure inventory shows owned running execution")
            require(states.get(sid) == "stopped" and owner == pod["id"] and managed_by == "autopod"
                    and state in (None, "Stopped", "Suspended"),
                    "extra, foreign or conflicting Azure sandbox in provider inventory")
    return True


def fresh_observation(db_path, pid, drain, pods):
    directory = db_path.parent / ".hosted-restart"
    address = directory / (pid + ".sock")
    try:
        info = directory.lstat()
        require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
                and info.st_uid == os.geteuid(), "private restart observation unavailable")
        with socket.socket(socket.AF_UNIX) as provider:
            provider.settimeout(12)
            provider.connect(str(address))
            peer, uid, _ = struct.unpack("3i", provider.getsockopt(
                socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
            require(str(peer) == pid and uid == os.geteuid(), "observer is not the live daemon")
            provider.sendall(json.dumps({"version": 2, "drain": drain, "pods": pods}).encode() + b"\n")
            with provider.makefile("rb") as response:
                raw = response.readline(MAX_BODY + 1)
        require(raw.endswith(b"\n"), "incomplete restart observation")
        evidence = decode(raw)
        if not isinstance(evidence, dict) or evidence.get("version") != 2:
            raise ObserverUnavailable("compatible idle restart observer unavailable")
        return evidence
    except (OSError, ValueError) as error:
        raise ObserverUnavailable("compatible restart observer unavailable") from error


def millis():
    return time.time_ns() // 1_000_000


def inventory_rows(section, docker=False):
    sources = section["sources"]
    require(set(sources) == {"ledger", "discovery", "exact"}, "inventory coverage unavailable")
    for kind, source in sources.items():
        # Docker has a narrowly scoped independent predecessor proof below.
        allowed = {"absence-unverified", "ownership-unverified"} if docker and kind == "exact" else set()
        require(source["status"] == "complete" or
                (source["status"] == "partial" and source["reasons"] and
                 set(source["reasons"]) <= allowed), "inventory coverage incomplete")
    rows = section["resources"]
    require(isinstance(rows, list) and len(rows) <= 640, "inventory row limit exceeded")
    result = {}
    for row in rows:
        rid = row["id"]
        require((DOCKER_ID if docker else SANDBOX_ID).fullmatch(rid) and rid not in result,
                "invalid or conflicting inventory identity")
        result[rid] = row
    return result


def check_inventory(rows, expected, absent, docker=False):
    for rid, row in rows.items():
        owners = {claim["podId"] for claim in row["podClaims"]}
        owner = expected.get(rid)
        if (row["ownership"] == "foreign" and not owners and not owner and row["exact"]
                and "conflicting-evidence" not in row["reasons"]):
            continue
        if rid in absent:
            require(owner and owners == {owner} and row["discovery"] is None
                    and row["state"] == "unknown" and "absence-unverified" in row["reasons"]
                    and set(row["reasons"]) <= {
                        "absence-unverified", "ownership-unverified", "state-unverified",
                    } and row["ownership"] in ("verified-autopod", "potential-autopod")
                    and row["exact"] and row["exact"]["state"] == "unknown",
                    "unverified Docker absence")
            continue
        require(row["state"] in (("stopped",) if docker else ("stopped", "gone"))
                and row["exact"] and row["exact"]["state"] == row["state"]
                and set(row["reasons"]) <= ({"exact-not-found", "ownership-unverified"} if not docker else set())
                and (row["ownership"] == "verified-autopod" or
                     (not docker and row["state"] == "gone" and len(owners) == 1)),
                f"relevant execution active or unverified: {rid}")
        require(not owner or owners == {owner}, "inventory contradicts exact execution claim")
        require(row["state"] != "stopped" or owner,
                f"stopped execution lacks an exact fenced owner: {rid}")
    require(set(expected) <= rows.keys(), "current or predecessor missing from fresh evidence")


def retired_docker_owner(db, cid, engine, row):
    blocker = f"unproven retired Docker history: {cid}"
    owners = {claim["podId"] for claim in row["podClaims"]}
    require(len(owners) == 1, blocker)
    owner = next(iter(owners))
    require(POD_ID.fullmatch(owner), blocker)
    # The deletion transaction binds cleanup to the archived pod identity.
    # Its tombstone prevents reusing the pod ID. The owned allocation anchors
    # that same container to this engine, independently of Docker's 404.
    claims = bounded_rows(db, """SELECT a.id AS attempt_id,a.pod_id,a.generation,a.task_id,a.execution_id,
        a.recovery_id,json_extract(f.evidence,'$.engineId') AS engine,
        json_extract(f.evidence,'$.id') AS resource_id,f.kind
        FROM retained_allocation_attempts a JOIN retained_allocation_facts f ON a.id=f.attempt_id
        WHERE a.role='container' AND a.id IN (SELECT attempt_id FROM retained_allocation_facts
            WHERE json_extract(evidence,'$.id')=:cid)""", {"cid": cid})
    proof = db.execute("""SELECT p.lifecycle_generation,e.task_id,e.execution_id,d.identity
        FROM retained_pods p JOIN task_history_deletions h ON h.pod_id=p.id
        JOIN retained_task_executions e ON e.pod_id=p.id
        JOIN deletion_cleanup_intents d ON d.pod_id=p.id AND d.task_id=e.task_id
        WHERE p.id=:pod AND p.history_archived=1 AND p.execution_target='local'
        AND p.container_id=:cid AND d.completed_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM deletion_cleanup_steps s JOIN deletion_cleanup_attempts a
            ON a.id=s.attempt_id AND a.intent_id=s.intent_id
            WHERE s.intent_id=d.id AND s.name='container' AND a.settled_at IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM deletion_cleanup_attempts a
            WHERE a.intent_id=d.id AND a.settled_at IS NULL)""", {"pod": owner, "cid": cid}).fetchone()
    require(proof is not None and sum(claim["kind"] == "owned" for claim in claims) == 1
            and len({claim["attempt_id"] for claim in claims}) == 1
            and all(claim["kind"] in ("owned", "create-reply") and claim["resource_id"] == cid
                    for claim in claims)
            and all((claim["pod_id"], claim["generation"], claim["task_id"], claim["execution_id"],
                     claim["recovery_id"], claim["engine"]) ==
                    (owner, proof["lifecycle_generation"], proof["task_id"], proof["execution_id"],
                     None, engine) for claim in claims),
            blocker)
    try:
        subject = object_of(proof["identity"]).get("pod")
    except (Refusal, ValueError) as error:
        raise Refusal(blocker) from error
    require(isinstance(subject, dict) and subject.get("id") == owner
            and subject.get("container_id") == cid and subject.get("execution_target") == "local"
            and type(subject.get("lifecycle_generation")) is int
            and subject["lifecycle_generation"] == proof["lifecycle_generation"], blocker)
    return owner


def fresh_count(pid, db_name, socket_name, expected_reviews, drain, phase):
    require(phase in ("preflight", "post-drain", "switch"), "unknown gate phase")
    if not drain and phase != "preflight":
        raise DrainRefusal("deployment drain is required for this gate")
    db_path, socket_path = Path(db_name), Path(socket_name)
    start = service_config(pid, db_path, socket_path)
    db_identity = file_identity(db_path)
    started = millis()
    with sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True, timeout=1) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA query_only=ON")
        version = db.execute("PRAGMA data_version").fetchone()[0]
        db.execute("BEGIN")

        def verify_drain():
            row = db.execute("SELECT * FROM hosted_deploy_drain WHERE singleton=1").fetchone()
            if drain and (row is None or row["expires_at"] != drain or
                          datetime.fromisoformat(drain.replace("Z", "+00:00")) <= datetime.now(timezone.utc)):
                raise DrainRefusal("deployment drain changed, disappeared or expired")
            return tuple(row) if row else None

        drain_row = verify_drain()
        statuses = db.execute("SELECT DISTINCT status FROM retained_pods").fetchall()
        require(all(row["status"] in KNOWN for row in statuses), "unknown pod status in live database")
        # All live states can reach dispatch, including failed, complete,
        # handoff and killed. The deployment drain only fences new inserts.
        candidates = db.execute("""SELECT * FROM retained_pods WHERE history_archived=0
            OR status NOT IN ('failed','complete','handoff','killed') ORDER BY id LIMIT 65""").fetchall()
        require(len(candidates) <= 64, "too many restart candidates")
        require(set(filter(None, expected_reviews.split(","))) <=
                {p["id"] for p in candidates if p["status"] == "review_required"},
                "API and live database disagree on review pods")
        for pod in candidates:
            require(POD_ID.fullmatch(pod["id"]), "invalid restart candidate identity")
            require(pod["execution_target"] in ("local", "sandbox"), "unsupported execution target")
        for pod in candidates:
            try:
                disposal_fence(db, pod, pod["execution_target"])
            except Refusal as error:
                raise Refusal(f'{pod["id"]}: exact execution fence unavailable ({error})') from error
        evidence = fresh_observation(db_path, pid, drain, [p["id"] for p in candidates])
        for ledger in (
            "retained_task_agent_runs WHERE ended_at IS NULL",
            "task_retry_attempts WHERE ended_at IS NULL",
            "provider_attempts WHERE ended_at IS NULL",
            "sandbox_wakeup_intents WHERE ended_at IS NULL",
            "isolated_reviewer_runs WHERE state NOT IN ('completed','failed')",
            "rework_requests WHERE settled_at IS NULL",
            "podsitter_action_audit WHERE dispatch_state='dispatching'",
            """validation_dispatches d WHERE NOT EXISTS
            (SELECT 1 FROM validation_dispatch_results r WHERE r.dispatch_id=d.id)""",
            """validation_source_intents i WHERE NOT EXISTS
            (SELECT 1 FROM validation_source_results r WHERE r.intent_id=i.id)""",
            "validation_preservation_attempts WHERE settled_at IS NULL",
            """retained_allocation_attempts a WHERE a.role='container' AND NOT EXISTS
            (SELECT 1 FROM retained_allocation_facts f WHERE f.attempt_id=a.id AND f.kind='owned')""",
        ):
            require(db.execute("SELECT 1 FROM " + ledger + " LIMIT 1").fetchone() is None,
                    "unsettled fleet execution or admission in " + ledger.split()[0])

        require(evidence["dockerSocket"] == str(socket_path), "daemon Docker socket disagrees")
        docker = Docker(socket_path)
        identity = docker.identity(allow_paused=True)
        engine = identity[0][2]
        require(evidence["dockerEngine"] == engine, "daemon Docker engine disagrees")
        local = inventory_rows(evidence["docker"], docker=True)
        docker_scope = hashlib.sha256(json.dumps(["docker", engine], separators=(",", ":")).encode())
        require(evidence["docker"]["scopeId"] == docker_scope.hexdigest(),
                "Docker inventory scope disagrees")
        listed = docker.inventory(require_exited=False)
        require(identity[1] == len(listed) and set(listed) == {
            cid for cid, row in local.items() if row["discovery"] is not None
        }, "Docker list changed or conflicts with fresh observation")
        azure = evidence["azure"]
        remote = inventory_rows(azure) if azure is not None else {}
        if azure is not None:
            require(azure["scopeId"] == hashlib.sha256(evidence["azureScope"].encode()).hexdigest(),
                    "Azure inventory scope disagrees")
        else:
            require(evidence["azureScope"] is None and db.execute("""SELECT 1 FROM sandbox_compute_cost
                UNION ALL SELECT 1 FROM retained_pods
                WHERE execution_target='sandbox' AND container_id IS NOT NULL LIMIT 1""").fetchone() is None,
                    "historical Azure scope is unavailable")
        local_expected, remote_expected, absent = {}, {}, set()
        for pod in candidates:
            pid_key = pod["id"]
            if pod["execution_target"] == "sandbox":
                scope, ids, _ = azure_claims(db, pod)
                require(scope == evidence["azureScope"], "daemon Azure scope disagrees")
                expected = remote_expected
            else:
                ids, _ = execution_claims(db, pod, engine)
                expected = local_expected
                for cid in sorted(ids):
                    if (cid != pod["container_id"] and local.get(cid, {}).get("discovery") is None
                            and "absence-unverified" in local.get(cid, {}).get("reasons", [])):
                        absent.add(cid)
            require(not set(ids) & expected.keys(), "conflicting exact execution claims")
            expected.update(dict.fromkeys(ids, pid_key))
        for cid, row in local.items():
            if (cid not in local_expected and row["discovery"] is None
                    and "absence-unverified" in row["reasons"]):
                local_expected[cid] = retired_docker_owner(db, cid, engine, row)
                absent.add(cid)
        if absent:
            # Retain the old gate's independent exact engine-bound custody,
            # all-exited inventory, count consistency and stable list checks.
            inventory = docker.inventory()
            require(docker.identity() == identity and identity[1] == len(inventory) and not absent & inventory,
                    "independent Docker predecessor proof unavailable")
            for cid in sorted(inventory):
                docker.inspect_exited(cid)
            require(docker.inventory() == inventory, "Docker inventory changed")
        check_inventory(local, local_expected, absent, docker=True)
        check_inventory(remote, remote_expected, set())
        for cid, row in local.items():
            if cid not in absent and row["ownership"] != "foreign":
                owners = {claim["podId"] for claim in row["podClaims"]}
                require(len(owners) == 1, "Docker execution ownership is unresolved")
                docker.check_exited(cid, next(iter(owners)))
        require(docker.inventory(require_exited=False) == listed
                and docker.identity(allow_paused=True) == identity,
                "Docker inventory or engine changed during qualification")
        db.rollback()
        if verify_drain() != drain_row:
            raise DrainRefusal("deployment drain changed during qualification")
        require(db.execute("PRAGMA data_version").fetchone()[0] == version
                and file_identity(db_path) == db_identity
                and service_config(pid, db_path, socket_path) == start,
                "daemon or database changed during qualification")
        finished = millis()
        require(type(evidence["startedAt"]) is int and started <= evidence["startedAt"] <= finished
                and finished < started + 10_000, "restart evidence is stale")
    return 0


def closed_workspace_for_scoped_force(db, pod):
    """Recognize the exact atomic Free storage closeout, not an ordinary archive."""
    if (pod["status"], pod["pause_reason"], pod["agent_mode"], pod["execution_target"]) != (
        "paused", "manual", "interactive", "sandbox"
    ):
        return False
    pid, sid, generation = (pod[k] for k in ("id", "container_id", "lifecycle_generation"))
    if not isinstance(sid, str) or not SANDBOX_ID.fullmatch(sid):
        return False
    if any(pod[k] is not None for k in (
        "linked_pod_id", "fix_pod_id", "depends_on_pod_id", "series_id", "recovery_worktree_path", "pr_url"
    )):
        return False
    for key, empty in (("depends_on_pod_ids", []), ("require_sidecars", []),
                       ("sidecar_container_ids", {}), ("test_run_branches", [])):
        if pod[key] is not None and decode(pod[key]) != empty:
            return False
    selection = db.execute("""SELECT i.request_key,i.request,i.actor,i.subject,
            r.id AS recovery_id,r.user_id,r.resource_key,r.created_at,a.archived_at
        FROM operator_disposal_intents i
        JOIN sandbox_recovery_requests r ON r.pod_id=i.pod_id AND r.generation=i.generation
        JOIN operator_disposal_events e ON e.pod_id=i.pod_id AND e.request_key=i.request_key
            AND e.kind='complete' AND json_extract(e.evidence,'$.state')='sandbox_deleted'
            AND json_extract(e.evidence,'$.recoveryId')=r.id
        JOIN pod_fleet_archives a ON a.pod_id=i.pod_id AND a.restored_at IS NULL
            AND a.actor_id=r.user_id AND a.reason=r.reason
        WHERE i.pod_id=? AND i.generation=? AND i.rowid=(SELECT max(x.rowid)
            FROM operator_disposal_intents x WHERE x.pod_id=i.pod_id)
            AND r.sandbox_id=? AND r.action='abandon' AND r.completed_at IS NOT NULL
            AND julianday(i.accepted_at)<=julianday(r.created_at)
            AND julianday(r.created_at)<=julianday(r.completed_at)
            AND julianday(r.completed_at)<=julianday(a.archived_at)
            AND EXISTS(SELECT 1 FROM sandbox_recovery_events s
                WHERE s.request_id=r.id AND s.kind='deleted') LIMIT 2""", (pid, generation, sid)).fetchall()
    if len(selection) != 1:
        return False
    row = selection[0]
    request, actor, subject = (object_of(row[k]) for k in ("request", "actor", "subject"))
    if (request != {"requestKey": row["request_key"], "expectedGeneration": generation,
                    "intent": "delete", "acknowledgeDataLoss": True}
            or actor.get("type") != "human" or not isinstance(actor.get("userId"), str)
            or not actor["userId"].strip() or not row["user_id"].strip()
            or subject.get("scope") != "exact-pod-unpublished-resources"
            or any(k not in subject or subject[k] != pod[k] for k in (
                "id", "status", "execution_target", "lifecycle_generation", "container_id",
                "worktree_path", "branch"))):
        return False
    closures = db.execute("""SELECT evidence FROM operator_disposal_events WHERE pod_id=?
        AND request_key=? AND kind='sandbox-execution-closed' LIMIT 2""",
        (pid, row["request_key"])).fetchall()
    if len(closures) != 1:
        return False
    closure = object_of(closures[0]["evidence"])
    if (closure.get("proof") != "azure-sandboxes-absent" or closure.get("sandboxIds") != [sid]
            or not human(closure)):
        return False
    scope = decode(closure.get("scope"))
    if not isinstance(scope, list) or len(scope) != 4 or not all(isinstance(v, str) and v for v in scope):
        return False
    endpoint, subscription, resource_group, group = scope
    # Recovery stores getResourceKey() (the lowercased data-plane URI), not
    # the compute allocation's JSON [namespace, sandboxId] key.
    subscription, resource_group, group = (urllib.parse.quote(value, safe="-_.!~*'()")
                                          for value in (subscription, resource_group, group))
    expected_key = (f"{endpoint}/subscriptions/{subscription}/resourceGroups/{resource_group}"
                    f"/sandboxGroups/{group}/sandboxes/{sid}").lower()
    if not endpoint.startswith("https://") or row["resource_key"] != expected_key:
        return False
    for reason, query in {
        **UNSUPPORTED,
        "sandbox recovery": "sandbox_recovery_requests WHERE pod_id=:pod AND id<>:recovery",
        "worker history": "task_agent_runs WHERE pod_id=:pod",
        "validation history": "validation_dispatches WHERE pod_id=:pod",
        "other sandbox owner": "pods WHERE id<>:pod AND container_id=:sandbox",
    }.items():
        if db.execute("SELECT 1 FROM " + query + " LIMIT 1",
                      {"pod": pid, "recovery": row["recovery_id"], "sandbox": sid}).fetchone():
            return False
    return True


def vm_count(pid, db_name, socket_name, expected_reviews, drain, phase, forced_holds="",
             *, force_idle=False):
    require(not force_idle or not forced_holds, "scoped force requires historical qualification")
    require(phase in ("preflight", "post-drain", "switch"), "unknown gate phase")
    if not drain and phase != "preflight":
        raise DrainRefusal("deployment drain is required for this gate")
    db_path, socket_path = Path(db_name), Path(socket_name)
    start = service_config(pid, db_path)
    db_identity = file_identity(db_path)
    with sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True, timeout=1) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA query_only=ON")
        version = db.execute("PRAGMA data_version").fetchone()[0]
        db.execute("BEGIN")
        if drain:
            row = db.execute("SELECT expires_at FROM hosted_deploy_drain WHERE singleton=1").fetchone()
            if row is None or row["expires_at"] != drain:
                raise DrainRefusal("deployment drain changed or disappeared")
        statuses = db.execute("SELECT DISTINCT status FROM pods").fetchall()
        require(all(row["status"] in KNOWN for row in statuses), "unknown pod status in live database")
        subjects = db.execute("SELECT * FROM pods WHERE status IN (" +
                              ",".join("?" for _ in BLOCKING) + ") ORDER BY id LIMIT 65",
                              BLOCKING).fetchall()
        require(len(subjects) <= 64, "too many restart blockers for a bounded observation")
        ordinary = not forced_holds
        if expected_reviews.startswith("subjects:"):
            require(ordinary and set(expected_reviews.removeprefix("subjects:").split(","))
                    <= {p["id"] for p in subjects}, "API and live database disagree on restart subjects")
        else:
            require(not expected_reviews or set(expected_reviews.split(",")) <=
                    {p["id"] for p in subjects if p["status"] == "review_required"},
                    "API and live database disagree on review pods")
        candidates, azure_verified, blockers = [], [], []
        for pod in subjects:
            require(POD_ID.fullmatch(pod["id"]), "malformed restart subject ID")
            require(pod["execution_target"] in ("sandbox", "local"), "unknown execution target")
            if pod["status"] != "review_required":
                if not ordinary or not db.execute("""SELECT 1 FROM operator_disposal_intents
                        WHERE pod_id=? LIMIT 1""", (pod["id"],)).fetchone():
                    blockers.append(pod)
                    if ordinary:
                        print(f'Restart qualification refused for {pod["id"]}: exact disposal fence unavailable',
                              file=sys.stderr)
                    continue
            if pod["execution_target"] == "sandbox":
                try:
                    if azure_idle(db, pod, db_path, pid, drain, ordinary):
                        azure_verified.append(pod["id"])
                        continue
                except Refusal as error:
                    if forced_holds and isinstance(error, AzureRunning):
                        raise Refusal(f'{pod["id"]}: {error}') from error
                    print(f'Azure qualification refused for {pod["id"]}: {error}', file=sys.stderr)
                except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
                    print(f'Azure qualification refused for {pod["id"]}: '
                          'exact observer or durable execution evidence unavailable', file=sys.stderr)
                blockers.append(pod)
            elif db.execute("""
                SELECT 1 FROM operator_disposal_intents WHERE pod_id=? OR
                task_id=(SELECT task_id FROM task_executions WHERE pod_id=?) LIMIT 1""",
                          (pod["id"], pod["id"])).fetchone():
                candidates.append(pod)
            else:
                blockers.append(pod)
        if candidates:
            require(start == service_config(pid, db_path, socket_path), "daemon changed during qualification")
            docker = Docker(socket_path)
            identity, inventory = docker.identity(), docker.inventory()
            require(identity[1] == len(inventory), "Docker inventory count conflicts with engine info")
            claimed = set()
            # Unscoped force counts these subjects as blockers, not as closed
            # work. Require exact inspection of the entire configured Engine
            # instead of using stale history to qualify each disposal record.
            if force_idle:
                blockers.extend(candidates)
            for pod in (() if force_idle else candidates):
                try:
                    ids, fenced_accounting = execution_claims(db, pod, identity[0][2], ordinary,
                                                             (docker, inventory))
                    require(not ids & claimed, "conflicting container claims across restart subjects")
                    claimed.update(ids)
                    require(ordinary or pod["container_id"] in inventory,
                            "current container missing from Docker inventory")
                    for cid in sorted(ids & inventory):
                        docker.check_exited(cid, pod["id"])
                    if ordinary:
                        for cid in sorted(ids - inventory):
                            docker.check_absent(cid)
                    if fenced_accounting:
                        docker.check_no_unbound_execution(inventory, ids, pod["id"])
                except (Refusal, KeyError, TypeError, ValueError) as error:
                    reason = str(error) if isinstance(error, Refusal) else "malformed execution evidence"
                    raise Refusal(f'{pod["id"]}: {reason}') from error
            if identity[2] or force_idle:
                # Check every remaining ID when the running count disagrees or
                # when force relies on engine-wide idleness rather than history.
                # Claimed IDs already passed inspect and stronger ownership checks.
                require(len(inventory) <= 128, "too many containers for exact idle verification")
                for cid in sorted(inventory - claimed):
                    docker.inspect_exited(cid)
            require(docker.inventory() == inventory and docker.identity() == identity,
                    "Docker inventory or engine changed during qualification")
        scoped_workspaces = set()
        if forced_holds:
            for pod in blockers:
                if pod["id"] in forced_holds.split(",") and closed_workspace_for_scoped_force(db, pod):
                    scoped_workspaces.add(pod["id"])
        db.rollback()
        require(file_identity(db_path) == db_identity
                and service_config(pid, db_path, socket_path if candidates else None) == start,
                "daemon or database changed during qualification")
        if drain:
            row = db.execute("SELECT expires_at FROM hosted_deploy_drain WHERE singleton=1").fetchone()
            if row is None or row["expires_at"] != drain:
                raise DrainRefusal("deployment drain changed or disappeared")
            if datetime.fromisoformat(drain.replace("Z", "+00:00")) <= datetime.now(timezone.utc):
                raise DrainRefusal("deployment drain expired before restart")
        require(db.execute("PRAGMA data_version").fetchone()[0] == version,
                "database changed during qualification")
        for pod_id in sorted(azure_verified):
            print(f"Azure qualification verified for {pod_id}", file=sys.stderr)
        if force_idle and candidates:
            print("FORCE: verified idle local Docker; disposal ledger not evaluated", file=sys.stderr)
        require(len(blockers) <= 64, "too many restart blockers for a bounded observation")
        for pod in sorted(blockers, key=lambda row: row["id"]):
            require(POD_ID.fullmatch(pod["id"]) and pod["execution_target"] in ("local", "sandbox"),
                    "malformed restart blocker identity")
            print(f'Restart blocker: {pod["id"]} ({pod["status"]}, {pod["execution_target"]})',
                  file=sys.stderr)
        if forced_holds:
            allowed = forced_holds.split(",")
            require(len(set(allowed)) == len(allowed) and len(allowed) <= 64
                    and all(POD_ID.fullmatch(pod_id) for pod_id in allowed), "invalid force scope")
            for pod in blockers:
                if pod["id"] not in allowed or (pod["status"] not in (
                    "review_required", "validated", "merge_pending"
                ) and pod["id"] not in scoped_workspaces):
                    raise Refusal(f'{pod["id"]}: restart blocker outside approved held-pod scope')
            for pod_id in sorted(scoped_workspaces):
                print(f"FORCE: verified completed workspace recovery for {pod_id}", file=sys.stderr)
        return len(blockers)


# This branch reports evidence only. None of its results is a deploy gate count
# or a proof that the incumbent has fenced and settled its in-memory operations.
CUTOVER_LIMIT = 128
CUTOVER_SHA = re.compile(r"[a-f0-9]{40}")


def preview_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def preview_rows_digest(rows):
    # Bind custody changes, not just the presence of a category. Do not output
    # raw rows: some of the ledgers carry private task or provider evidence.
    return preview_digest(sorted(preview_digest([
        {"blobDigest": hashlib.sha256(value).hexdigest()} if isinstance(value, bytes) else value
        for value in row
    ]) for row in rows))


def preview_fence(db, pod):
    row = db.execute("""SELECT request_key,generation,subject,request,actor,accepted_at
        FROM operator_disposal_intents WHERE pod_id=? ORDER BY rowid DESC LIMIT 1""",
                     (pod["id"],)).fetchone()
    if row is None:
        return None
    subject, request = (object_of(row[k]) for k in ("subject", "request"))
    if (row["generation"] != pod["lifecycle_generation"]
            or request.get("expectedGeneration") != row["generation"]
            or request.get("requestKey") != row["request_key"]
            or request.get("intent") not in ("kill", "delete", "azure-sandbox-kill")
            or not human({"observedBy": object_of(row["actor"]), "observedAt": row["accepted_at"]})
            or any(subject.get(k) != pod[k] for k in ("id", "container_id", "execution_target",
                                                     "worktree_path", "branch", "lifecycle_generation"))):
        return None
    return {"key": row["request_key"], "intent": request["intent"], "binding": preview_digest(dict(row))}


def preview_ledger(db, scope):
    pods = db.execute("""SELECT id,status,execution_target,lifecycle_generation,container_id,
        worktree_path,branch,linked_pod_id,fix_pod_id,depends_on_pod_id,depends_on_pod_ids FROM pods
        ORDER BY id LIMIT 4097""").fetchall()
    require(len(pods) <= 4096, "pod inventory exceeds cutover limit")
    require(all(POD_ID.fullmatch(p["id"]) and p["status"] in KNOWN and
                p["execution_target"] in ("local", "sandbox") and
                type(p["lifecycle_generation"]) is int for p in pods), "invalid pod inventory")
    subjects = [p for p in pods if p["status"] in BLOCKING or p["status"] == "queued"]
    require(len(subjects) <= 64, "too many cutover subjects")
    issues, selection, targets, fence_bindings, custody_bindings = [], [], {}, {}, {}

    def claim(sid, owner):
        require(isinstance(sid, str) and SANDBOX_ID.fullmatch(sid), "invalid scoped Azure ID")
        require(targets.setdefault(sid, owner) == owner, "conflicting Azure identity claims")

    for pod in subjects:
        pid, target = pod["id"], pod["execution_target"]
        fence = preview_fence(db, pod)
        if fence is None:
            issues.append(pid + ": exact disposal fence unavailable")
        else:
            fence_bindings[pid] = fence.pop("binding")
        params = {"pod": pid}
        observed_holds = {}
        for reason, clause in UNSUPPORTED.items():
            rows = bounded_rows(db, "SELECT * FROM " + HISTORICAL_ONLY.get(reason, clause), params)
            if rows:
                observed_holds[reason] = preview_rows_digest(rows)
        holds = list(observed_holds)
        if any(pod[k] for k in ("linked_pod_id", "fix_pod_id", "depends_on_pod_id")) or decode(
                pod["depends_on_pod_ids"] or "[]"):
            holds.append("linked execution or dependency")
        reviewers = bounded_rows(db, """SELECT id,execution_target,container_id,state,cleanup,
            allocation_attempted FROM isolated_reviewer_runs WHERE pod_id=:pod
            AND (state IN ('preparing','running','uncertain') OR cleanup<>'clean') ORDER BY id""", params)
        workers = bounded_rows(db, """SELECT id,binding,ended_at FROM retained_task_agent_runs
            WHERE pod_id=:pod ORDER BY id""", params)
        providers = bounded_rows(db, """SELECT ordinal,started_at FROM provider_attempts
            WHERE pod_id=:pod AND ended_at IS NULL ORDER BY ordinal""", params)
        retries = bounded_rows(db, """SELECT id,stage,started_at FROM task_retry_attempts
            WHERE pod_id=:pod AND ended_at IS NULL ORDER BY id""", params)
        dispatches = bounded_rows(db, """SELECT d.id,d.binding,r.result FROM validation_dispatches d
            LEFT JOIN validation_dispatch_results r ON r.dispatch_id=d.id WHERE d.pod_id=:pod
            ORDER BY d.id""", params)
        disposal = bounded_rows(db, """SELECT request_key,kind,evidence,recorded_at
            FROM operator_disposal_events WHERE pod_id=:pod ORDER BY sequence""", params)
        custody_bindings[pid] = {
            "holds": observed_holds,
            "disposal": preview_rows_digest(disposal),
            "workers": preview_rows_digest(workers),
            "validations": preview_rows_digest(dispatches),
        }
        validations = [d["id"] for d in dispatches if d["result"] is None or
                       termination_unverified(object_of(d["result"]))]
        if validations:
            holds.append("validation exit or result unverified")
        if any(w["ended_at"] is None for w in workers):
            holds.append("unsettled worker run")
        if any(r["execution_target"] == "sandbox" and r["container_id"] is None and
               r["allocation_attempted"] != 0 for r in reviewers):
            holds.append("reviewer allocation has no exact ID")
        scoped = set()
        if target == "sandbox":
            for row in bounded_rows(db, """SELECT sandbox_id,resource_key FROM sandbox_compute_cost
                    WHERE pod_id=:pod ORDER BY sandbox_id""", params):
                sid = row["sandbox_id"]
                require(decode(row["resource_key"]) == [scope, sid], "Azure allocation scope differs")
                require(not db.execute("""SELECT 1 FROM sandbox_compute_cost WHERE sandbox_id=? AND pod_id<>?
                    UNION ALL SELECT 1 FROM retained_pods WHERE container_id=? AND id<>? LIMIT 1""",
                                       (sid, pid, sid, pid)).fetchone(), "Azure allocation has another pod claim")
                claim(sid, pid)
                scoped.add(sid)
            primary = {pod["container_id"]} if pod["container_id"] else set()
            for row in disposal:
                if row["kind"] in ("azure-selection-v1", "azure-sandbox-deletion-verified",
                                   "sandbox-execution-closed", "azure-subject-absent"):
                    evidence = object_of(row["evidence"])
                    if row["kind"] == "azure-subject-absent":
                        selected = evidence.get("target") or {}
                        evidence = {"scope": selected.get("namespace"), "sandboxIds": [selected.get("id")]}
                    ids = evidence.get("sandboxIds")
                    if (evidence.get("scope") != scope or not isinstance(ids, list)
                            or not 1 <= len(ids) <= 32 or not all(
                                isinstance(sid, str) and SANDBOX_ID.fullmatch(sid) for sid in ids)
                            or len(set(ids)) != len(ids)):
                        issues.append(pid + ": disposal Azure namespace or identity unverified")
                    else:
                        primary.update(ids)
            for row in dispatches:
                binding = object_of(row["binding"])
                if binding.get("executionTarget") != "sandbox" or binding.get("resourceScope") != scope:
                    issues.append(pid + ": validation Azure namespace unverified")
                else:
                    primary.add(binding.get("containerId"))
            for row in workers:
                resource = object_of(row["binding"]).get("resource") or {}
                primary.add(resource.get("containerId"))
            if not scoped or not primary.issubset(scoped):
                issues.append(pid + ": unbound Azure execution identity")
            for row in reviewers:
                if row["execution_target"] == "sandbox" and row["container_id"]:
                    # Observe the known auxiliary ID, without claiming that a reviewer can be settled.
                    claim(row["container_id"], row["id"])
                    holds.append("reviewer namespace or settlement unverified")
        selection.append({"id": pid, "status": pod["status"], "target": target,
                          "generation": pod["lifecycle_generation"], "container": pod["container_id"],
                          "fence": fence, "azureIds": sorted(scoped), "holds": sorted(set(holds)),
                          "reviewers": [dict(r) for r in reviewers],
                          "workers": [w["id"] for w in workers if w["ended_at"] is None],
                          "providers": [dict(r) for r in providers], "retries": [dict(r) for r in retries],
                          "validationDispatches": validations})
    require(len(targets) <= CUTOVER_LIMIT, "too many exact Azure targets")
    drain = db.execute("SELECT actor_user_id,expires_at FROM hosted_deploy_drain WHERE singleton=1").fetchone()
    # Bind non-blocking rows too, so new pods cannot disappear into an unchanged blocker count.
    return {"fleetDigest": preview_digest([list(p) for p in pods]), "subjects": selection,
            "fenceEvidenceDigest": preview_digest(fence_bindings),
            "custodyEvidenceDigest": preview_digest(custody_bindings),
            "drain": preview_digest(dict(drain)) if drain else None}, targets, issues


def preview_azure_row(raw):
    require(isinstance(raw, dict) and isinstance(raw.get("id"), str) and SANDBOX_ID.fullmatch(raw["id"])
            and isinstance(raw.get("state"), str), "invalid Azure resource descriptor")
    labels = raw.get("labels", {})
    require(isinstance(labels, dict) and all(labels.get(k) is None or isinstance(labels[k], str)
            for k in ("managedBy", "podId")), "invalid Azure ownership labels")
    return (raw["id"], raw["state"], labels.get("managedBy"), labels.get("podId"))


def preview_azure(client, targets, pod_ids):
    idle = ("Stopped", "Suspended")
    issues = []

    def group():
        rows = client.list()
        require(isinstance(rows, list) and len(rows) <= 512, "Azure inventory is incomplete or exceeds limit")
        descriptors = [preview_azure_row(r) for r in rows]
        result = {r[0]: r for r in descriptors}
        require(len(result) == len(rows), "duplicate Azure inventory ID")
        return result

    before = group()
    ids = sorted(targets)
    with ThreadPoolExecutor(max_workers=4) as pool:
        exact = list(pool.map(client.inspect, ids))
    after = group()
    if before != after:
        issues.append("Azure inventory changed during preview")
    for sid, state, marker, owner in after.values():
        if state not in idle:
            issues.append(sid + ": Azure sandbox is not stopped")
        if not marker or (marker == "autopod" and not owner):
            issues.append(sid + ": unattributed Azure allocation")
        if owner in pod_ids and sid not in targets:
            issues.append(sid + ": unexpected Azure allocation for reviewed subject")
    findings = []
    for sid, row in zip(ids, exact):
        detail = preview_azure_row(row) if row is not None else None
        if after.get(sid) != detail:
            issues.append(sid + ": Azure inventory disagrees with exact GET")
        if detail is not None:
            if detail[0] != sid or detail[2:] != ("autopod", targets[sid]):
                issues.append(sid + ": exact Azure ownership differs")
            if detail[1] not in idle:
                issues.append(sid + ": Azure sandbox is not stopped")
        findings.append({"id": sid, "owner": targets[sid], "state": detail[1] if detail else "absent"})
    return {"inventoryDigest": preview_digest(sorted(after.values())), "listed": len(after),
            "exact": findings}, issues


class CutoverNoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def preview_get(url, headers, deadline, limit, exact_absence=False):
    remaining = deadline - time.monotonic()
    require(remaining > 0, "cutover observation deadline exceeded")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), CutoverNoRedirect())

    def bounded(response):
        payload = response.read(limit + 1)
        require(len(payload) <= limit, "cutover GET response exceeds limit")
        return decode(payload)

    request = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with opener.open(request, timeout=min(remaining, 5)) as response:
            require(response.status == 200, "unexpected cutover GET status")
            value = bounded(response)
            require(not exact_absence or isinstance(value, dict), "invalid exact Azure resource response")
            return value
    except urllib.error.HTTPError as error:
        with error:
            if exact_absence and error.code == 404:
                value = bounded(error)
                require(isinstance(value, dict) and value.get("title") == "SandboxNotFound" and
                        value.get("status") == 404, "exact Azure absence is unverified")
                return None
            raise Refusal("cutover GET refused (HTTP " + str(error.code) + ")") from None


class CutoverAzure:
    def __init__(self, scope, principal, deadline):
        endpoint, sub, rg, group = scope
        self.url = f"{endpoint}/subscriptions/{sub}/resourceGroups/{rg}/sandboxGroups/{group}/sandboxes"
        self.deadline = deadline
        audience = "https://dynamicsessions.io"
        query = urllib.parse.urlencode({"api-version": "2018-02-01", "resource": audience})
        identity = preview_get("http://169.254.169.254/metadata/identity/oauth2/token?" + query,
                               {"Metadata": "true"}, deadline, 32768)
        token = identity["access_token"]
        segments = token.split(".")
        require(len(segments) == 3, "VM identity returned malformed credentials")
        claims = object_of(base64.urlsafe_b64decode(segments[1] + "=" * (-len(segments[1]) % 4)))
        require(claims.get("oid") == principal and claims.get("aud", "").rstrip("/") == audience,
                "VM identity or Azure audience differs")
        self.headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}

    def list(self):
        return preview_get(self.url + "?api-version=2026-02-01-preview", self.headers,
                           self.deadline, 2 * 1024 * 1024)

    def inspect(self, sid):
        require(SANDBOX_ID.fullmatch(sid), "invalid exact Azure request ID")
        return preview_get(self.url + "/" + sid + "?api-version=2026-02-01-preview", self.headers,
                           self.deadline, 65536, exact_absence=True)


def preview_health(live, deadline):
    health = preview_get("http://127.0.0.1:3100/health?detail=full", {}, deadline, 128 * 1024)
    require(isinstance(health, dict), "incumbent health evidence unavailable")
    release = health.get("release")
    require(health.get("status") == "ok" and isinstance(release, dict) and
            release.get("commitSha") == live and release.get("dirty") is False,
            "incumbent release or health differs")
    queue = health.get("queue")
    require(isinstance(queue, dict) and all(type(queue.get(k)) is int and queue[k] >= 0
            for k in ("active_sessions", "queued_sessions")), "daemon queue evidence unavailable")
    return [queue["active_sessions"], queue["queued_sessions"]]


def preview_host(pid, live, db_path, docker_path, deadline):
    result = subprocess.run(["systemctl", "show", "autopod-daemon", "--property=MainPID", "--value"],
                            capture_output=True, text=True, timeout=5, check=False)
    require(result.returncode == 0 and result.stdout.strip() == pid, "systemd MainPID differs")
    current = Path("/opt/autopod/current").resolve(strict=True)
    cwd = (Path("/proc") / pid / "cwd").resolve(strict=True)
    require(current.parent == Path("/opt/autopod/releases") and current.name in (live, live[:8])
            and (cwd == current or current in cwd.parents), "incumbent release directory differs")
    queue = preview_health(live, deadline)
    return {"pid": pid, "processStart": service_config(pid, db_path, docker_path),
            "bootId": Path("/proc/sys/kernel/random/boot_id").read_text().strip(), "live": live,
            "database": file_identity(db_path), "queue": queue}


def preview_report(selection, issues, expected):
    digest = preview_digest(selection) if selection is not None else None
    blockers = list(issues)
    if expected is not None and digest != expected:
        blockers.append("reviewed snapshot changed")
    return {"version": 1, "observedAt": datetime.now(timezone.utc).isoformat(),
            "state": "blocked" if blockers else "matches_snapshot" if expected else "snapshot",
            "restartAuthorized": False, "incumbentIdle": "unverified", "digest": None if blockers else digest,
            "blockers": sorted(set(blockers)), "selection": selection}


def collect_cutover_preview(pid, live, target, scope, principal, db_path, docker_path):
    scope_key = json.dumps(scope, separators=(",", ":"))
    deadline = time.monotonic() + 25
    host = preview_host(pid, live, db_path, docker_path, deadline)
    with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA query_only=ON")
        version = db.execute("PRAGMA data_version").fetchone()[0]
        db.execute("BEGIN")
        ledger, targets, issues = preview_ledger(db, scope_key)
        require(any(s["azureIds"] for s in ledger["subjects"]), "no independently scoped Azure subject")
        if host["queue"] != [0, 0]:
            issues.append("daemon queue is not empty")
        docker = Docker(docker_path)
        initial, inventory = docker.identity(), docker.inventory()
        require(len(inventory) == initial[1] and len(inventory) <= CUTOVER_LIMIT,
                "Docker inventory is incomplete or exceeds limit")
        for cid in sorted(inventory):
            require(time.monotonic() < deadline, "cutover observation deadline exceeded")
            docker.inspect_exited(cid)
        azure, blockers = preview_azure(CutoverAzure(scope, principal, deadline), targets,
                                        {s["id"] for s in ledger["subjects"]})
        issues.extend(blockers)
        if docker.identity() != initial or docker.inventory() != inventory:
            issues.append("Docker inventory or engine changed during preview")
        db.rollback()
        if preview_host(pid, live, db_path, docker_path, deadline) != host:
            issues.append("incumbent identity or queue changed during preview")
        if db.execute("PRAGMA data_version").fetchone()[0] != version:
            issues.append("database changed during preview")
    return {"host": host, "target": target, "ledger": ledger,
            "docker": {"identity": initial, "inventoryDigest": preview_digest(sorted(inventory))},
            "azure": {**azure, "scope": scope, "principal": principal}}, issues


def preview_output(report, encode):
    payload = json.dumps(report, separators=(",", ":"))
    if encode:
        encoded = base64.b64encode(zlib.compress(payload.encode(), 9)).decode("ascii")
        if len(encoded) > 3500:
            # Keep compact operator diagnostics rather than issuing a digest for a
            # snapshot the operator cannot see. The full report remains stdout
            # JSON when collected outside this bounded transport.
            selection = report.get("selection") or {}
            reason = "snapshot exceeds Run Command transport limit"
            report = preview_report(None, [*report["blockers"], reason], None)
            report["diagnosticSummary"] = {
                "subjects": [
                    {k: pod[k] for k in ("id", "status", "target", "generation", "holds")}
                    for pod in (selection.get("ledger") or {}).get("subjects", [])
                ],
                "knownAzure": len((selection.get("azure") or {}).get("exact", [])),
            }
            encoded = base64.b64encode(zlib.compress(json.dumps(report).encode(), 9)).decode("ascii")
            if len(encoded) > 3500:
                report = preview_report(None, [reason], None)
                encoded = base64.b64encode(zlib.compress(json.dumps(report).encode())).decode("ascii")
        payload = "CUTOVER_PREVIEW_ZLIB_BASE64=" + encoded
    print(payload)
    return report["state"] != "blocked"


def cutover_preview(args):
    parser = argparse.ArgumentParser(prog="hosted-restart-safety.py cutover-preview")
    for name in ("main-pid", "live", "target", "azure-scope", "vm-principal"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--expect-digest")
    parser.add_argument("--encode-for-run-command", action="store_true")
    config = parser.parse_args(args)
    try:
        require(re.fullmatch(r"[1-9][0-9]{0,9}", config.main_pid) and CUTOVER_SHA.fullmatch(config.live)
                and CUTOVER_SHA.fullmatch(config.target) and config.live != config.target
                and SANDBOX_ID.fullmatch(config.vm_principal), "invalid cutover identity")
        require(config.expect_digest is None or DOCKER_ID.fullmatch(config.expect_digest),
                "invalid reviewed snapshot digest")
        scope = decode(config.azure_scope)
        require(isinstance(scope, list) and len(scope) == 4 and all(isinstance(s, str) for s in scope)
                and re.fullmatch(r"https://management\.[a-z0-9]{2,30}\.azuredevcompute\.io", scope[0])
                and SANDBOX_ID.fullmatch(scope[1])
                and all(re.fullmatch(r"[a-zA-Z0-9_-]{1,90}", field) for field in scope[2:]),
                "invalid cutover Azure scope")
        selection, issues = collect_cutover_preview(
            config.main_pid, config.live, config.target, scope, config.vm_principal,
            Path("/data/autopod/autopod.db"), Path("/var/run/docker.sock"))
        report = preview_report(selection, issues, config.expect_digest)
    except (Refusal, OSError, sqlite3.Error, ValueError, KeyError, TypeError, AttributeError,
            http.client.HTTPException, subprocess.SubprocessError) as error:
        # Never output network bodies, credentials or arbitrary exception messages.
        reason = str(error) if isinstance(error, Refusal) else type(error).__name__
        report = preview_report(None, [reason], config.expect_digest)
    return preview_output(report, config.encode_for_run_command)


def main():
    try:
        if sys.argv[1:2] == ["cutover-preview"]:
            sys.exit(0 if cutover_preview(sys.argv[2:]) else 1)
        elif sys.argv[1:] in (["api"], ["api", "legacy"], ["api", "ordinary"]):
            print(api_count(sys.argv[1:] == ["api", "ordinary"]))
        elif sys.argv[1:] == ["statuses"]:
            print(",".join(BLOCKING))
        elif sys.argv[1:] == ["drain"]:
            print(drain_expiry())
        else:
            args = sys.argv[1:]
            mode = args.pop() if len(args) == 8 else "legacy"
            force_idle = mode in ("force-legacy", "force-shadow")
            if force_idle:
                mode = mode.removeprefix("force-")
            if mode in ("shadow", "compare", "fresh"):
                try:
                    fresh_args = args[:6]
                    if mode != "fresh" and fresh_args[3].startswith("subjects:"):
                        fresh_args[3] = ""
                    result = fresh_count(*fresh_args)
                    print("Fresh restart comparison: clear", file=sys.stderr)
                except (Refusal, OSError, sqlite3.Error, ValueError, KeyError, TypeError,
                        http.client.HTTPException) as error:
                    if mode == "fresh":
                        raise
                    reason = str(error) if isinstance(error, Refusal) else type(error).__name__
                    outcome = "unavailable" if isinstance(error, ObserverUnavailable) else "blocked"
                    print(f"Fresh restart comparison: {outcome} ({reason})", file=sys.stderr)
                if mode == "compare":
                    print("RESTART_COMPARISON_ONLY=1")
                elif mode == "fresh":
                    print("RESTART_SAFETY=" + str(result))
                else:
                    print("RESTART_SAFETY=" + str(vm_count(*args, force_idle=force_idle)))
            else:
                require(mode == "legacy", "unknown restart evidence mode")
                print("RESTART_SAFETY=" + str(vm_count(*args, force_idle=force_idle)))
    except (Refusal, OSError, sqlite3.Error, ValueError, KeyError, TypeError, http.client.HTTPException) as error:
        # Only controlled refusal text is printed. SQLite, Docker and config may contain secrets.
        reason = str(error) if isinstance(error, Refusal) else type(error).__name__
        print("Restart safety unverified: " + reason, file=sys.stderr)
        if isinstance(error, DrainRefusal):
            print("DEPLOY_DRAIN_UNVERIFIED", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
