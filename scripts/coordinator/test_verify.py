#!/usr/bin/env python3
"""Offline self-tests for the public coordination verification script."""

from __future__ import annotations

import ast
import contextlib
import io
import json
import os
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import verify  # noqa: E402

SECRET = "TOP-SECRET-TOKEN-42 secret-location-path"


class FakeCluster(verify.LiveSession):
    """In-process offline model of two clients and a shared coordinator host."""

    def __init__(self, options, **flags):
        super().__init__(options)
        self.root_created = False
        self.root_removed = False
        self.released: set[str] = set()
        self.holds_info: dict[str, dict] = {}
        self.role_tasks: dict[str, dict[str, dict]] = {"local": {}, "peer": {}}
        self.active_leases: dict[str, dict] = {}
        self.files: dict[str, str] = {}
        self.ssh_calls: list[tuple[str, str]] = []
        self.machine_calls: list[tuple[str, str]] = []
        self.release_touches: list[str] = []
        self.rm_calls: list[str] = []
        self.heartbeat_ticks = 0
        self.expiry_base = 1_000_000
        self.status_sequences: dict[str, list[dict]] = {}
        self.instances = {"local": "instance-local", "peer": "instance-peer"}
        self.hostnames = {"local": "host-local", "peer": "host-peer"}
        self.sources = {"local": "192.0.2.10", "peer": "192.0.2.20"}
        self.flags = {
            "same_instance": False,
            "same_hostname": False,
            "same_source": False,
            "fail_setup": False,
            "fail_release_ssh": False,
            "no_renewal": False,
            "status_force": set(),
            "status_unavailable": set(),
            "hold_action": None,
            "hold_status": {},
            "missing_status": set(),
            "missing_info": None,
            "missing_wait": None,
            "missing_attempt": None,
            "wrong_lease": False,
            "attempt_force": False,
            "attempt_unavailable": False,
            "attempt_upload_succeeds": False,
            "write_force": False,
            "write_unavailable": False,
            "write_status": None,
            "wait_stuck": set(),
            "fail_write": False,
            "fail_attempt": False,
            "fail_hold": False,
            "hold_status_stuck_pending": set(),
            "hold_status_sequence": {},
        }
        self.flags.update(flags)
        for role, sequence in self.flags["hold_status_sequence"].items():
            self.status_sequences[role] = [dict(entry) for entry in sequence]

    def _task_payload(self, role: str, task_id: str, task: dict) -> dict:
        completed = task.get("status") == "completed"
        force = role in self.flags["status_force"]
        unavailable = role in self.flags["status_unavailable"]
        payload = {
            "ok": True,
            "found": True,
            "taskId": task_id,
            "status": task.get("status"),
            "coordinationState": "unavailable" if unavailable else ("released" if completed else "acquired"),
            "coordinationAvailable": False if unavailable else True,
            "coordinationUnavailable": unavailable,
            "coordinationForceUsed": force,
            "leaseId": task.get("leaseId"),
            "exitCode": 0 if completed else None,
        }
        key = self.flags["missing_status"]
        if role in key:
            payload.pop("leaseId", None)
        return payload

    def ssh(self, alias, command, stdin_text=None, timeout=verify.SSH_TIMEOUT):
        self.ssh_calls.append((alias, command))
        if command == "bash -se":
            if self.flags["fail_setup"]:
                raise RuntimeError(SECRET)
            self.root_created = True
            return ""
        if command == verify.HELPER_COMMAND:
            request = json.loads(stdin_text or "{}")
            if request.get("action") != "listActive":
                raise RuntimeError(SECRET)
            self.heartbeat_ticks += 1
            conflicts = []
            for role, lease in self.active_leases.items():
                expires = lease["expiresAt"]
                if not self.flags["no_renewal"]:
                    expires = self.expiry_base + self.heartbeat_ticks * 30000
                    lease["expiresAt"] = max(expires, lease["createdExpires"])
                conflicts.append({
                    "taskId": lease["taskId"],
                    "workspace": lease["workspace"],
                    "kind": "write",
                    "source": "ssh-tool",
                    "expiresAt": lease["expiresAt"],
                })
            response = {
                "ok": True,
                "data": {
                    "conflicts": conflicts,
                    "totalConflicts": len(conflicts),
                    "conflictsOmitted": 0,
                    "totalObserved": 0,
                    "observedOmitted": 0,
                },
            }
            return json.dumps(response) + "\n"
        tokens = shlex.split(command)
        if tokens and tokens[0] == "cat" and len(tokens) >= 2:
            path = tokens[1]
            if path.endswith("/source"):
                role = path.split("/")[-2]
                if role in self.holds_info:
                    return self.sources[role] + "\n"
                raise RuntimeError(SECRET)
            if path.endswith("/count"):
                if path in self.files:
                    return self.files[path]
                raise RuntimeError(SECRET)
            raise RuntimeError(SECRET)
        if tokens and tokens[0] == "test":
            paths = []
            for index, token in enumerate(tokens):
                if token == "-e" and index + 1 < len(tokens):
                    paths.append(tokens[index + 1])
            if any(path in self.files for path in paths):
                raise RuntimeError(SECRET)
            return "clean\n"
        if tokens and tokens[0] == "touch":
            path = tokens[1]
            role = path.split("/")[-2]
            if self.flags["fail_release_ssh"]:
                raise RuntimeError(SECRET)
            self.release_touches.append(role)
            self.released.add(role)
            if role in self.holds_info:
                info = self.holds_info[role]
                task = self.role_tasks[role][info["taskId"]]
                task["status"] = "completed"
            self.active_leases.pop(role, None)
            return ""
        if tokens and tokens[0] == "rm" and len(tokens) >= 4:
            self.rm_calls.append(command)
            self.root_removed = True
            return ""
        raise RuntimeError(SECRET)

    def machine(self, role, op, *, dir=None, ref=None):
        self.machine_calls.append((role, op))
        if op == "info":
            if self.flags["missing_info"]:
                payload = {"ok": True, "host": "h", "instance": "i", "version": "v", "commit": "c"}
                payload.pop(self.flags["missing_info"], None)
                return payload
            instance = self.instances[role]
            hostname = self.hostnames[role]
            if self.flags["same_instance"]:
                instance = "shared-instance"
            if self.flags["same_hostname"]:
                hostname = "shared-host"
            return {"ok": True, "host": hostname, "instance": instance, "version": "2.0.0", "commit": "public"}
        if op == "hold":
            if self.flags["fail_hold"]:
                raise RuntimeError(SECRET)
            task_id = f"task-{role}"
            lease_id = f"lease-{role}"
            self.holds_info[role] = {"taskId": task_id, "leaseId": lease_id, "dir": dir}
            self.role_tasks[role][task_id] = {"status": "running", "leaseId": lease_id}
            if not self.flags["no_renewal"]:
                expires = self.expiry_base + self.heartbeat_ticks * 30000
            else:
                expires = self.expiry_base
            self.active_leases[role] = {
                "taskId": lease_id,
                "workspace": dir,
                "expiresAt": expires,
                "createdExpires": expires,
            }
            source = self.sources[role]
            if self.flags["same_source"]:
                source = "192.0.2.10"
            self.sources[role] = source
            action = self.flags["hold_action"] or "run_now"
            return {"ok": True, "taskId": task_id, "action": action}
        if op == "status":
            task = self.role_tasks[role].get(ref)
            if task is None:
                return {
                    "ok": True, "found": False, "taskId": ref, "status": None,
                    "coordinationState": None, "coordinationAvailable": None,
                    "coordinationUnavailable": False, "coordinationForceUsed": False,
                    "leaseId": None, "exitCode": None,
                }
            if role in self.flags["hold_status"]:
                payload = self._task_payload(role, ref, task)
                payload["status"] = self.flags["hold_status"][role]
                payload["exitCode"] = None
                return payload
            payload = self._task_payload(role, ref, task)
            sequence = self.status_sequences.get(role)
            if sequence and task.get("status") == "running":
                override = sequence.pop(0)
                for key in override.get("_omit", []):
                    payload.pop(key, None)
                for key, value in override.items():
                    if key != "_omit":
                        payload[key] = value
                return payload
            if task.get("status") == "running" and role in self.flags["hold_status_stuck_pending"]:
                payload["coordinationState"] = "pending"
                payload["coordinationAvailable"] = None
                payload["leaseId"] = None
                return payload
            if role in self.flags["wait_stuck"]:
                payload["status"] = "running"
                payload["exitCode"] = None
                payload["coordinationState"] = "acquired"
            return payload
        if op == "wait":
            task = self.role_tasks[role].get(ref)
            if task is None:
                return {
                    "ok": True, "found": False, "taskId": ref, "status": None,
                    "coordinationState": None, "coordinationAvailable": None,
                    "coordinationUnavailable": False, "coordinationForceUsed": False,
                    "leaseId": None, "exitCode": None,
                }
            payload = self._task_payload(role, ref, task)
            if role in self.flags["wait_stuck"]:
                payload["status"] = "running"
                payload["exitCode"] = None
                payload["coordinationState"] = "acquired"
            if self.flags["missing_wait"]:
                payload.pop(self.flags["missing_wait"], None)
            return payload
        if op == "read":
            return {
                "ok": True, "marker": "READ_OK", "action": "run_now",
                "status": "completed", "resultStatus": "completed", "exitCode": 0,
            }
        if op == "attempt":
            if self.flags["fail_attempt"]:
                raise RuntimeError(SECRET)
            holder = "local" if "/local/" in (dir or "") else "peer"
            lease = self.active_leases.get(holder, {})
            expected = lease.get("taskId", "lease-missing")
            if self.flags["wrong_lease"]:
                expected = "lease-other"
            command_available = not self.flags["attempt_unavailable"]
            payload = {
                "ok": True,
                "readMarker": "READ_OK",
                "readAction": "run_now",
                "readStatus": "completed",
                "readResultStatus": "completed",
                "readExitCode": 0,
                "commandAction": "needs_confirmation",
                "commandTaskId": f"attempt-{role}",
                "commandLeaseIds": [expected],
                "commandForceUsed": self.flags["attempt_force"],
                "commandAvailable": command_available,
                "commandUnavailable": self.flags["attempt_unavailable"],
                "commandFound": True,
                "commandConflictState": "needs_confirmation" if command_available else "unavailable",
                "uploadAction": "uploaded" if self.flags["attempt_upload_succeeds"] else "needs_confirmation",
                "uploadLeaseIds": [expected],
                "uploadForceUsed": False,
                "uploadAvailable": command_available,
                "uploadUnavailable": self.flags["attempt_unavailable"],
            }
            if self.flags["attempt_upload_succeeds"]:
                self.files[posixpath.join(dir, "upload.txt")] = "uploaded\n"
            if self.flags["attempt_unavailable"]:
                payload["commandAction"] = "run_now"
                payload["uploadAction"] = "uploaded"
                self.files[posixpath.join(dir, "count")] = self.sources[role] + "\n"
                self.files[posixpath.join(dir, "upload.txt")] = "uploaded\n"
            if self.flags["missing_attempt"]:
                payload.pop(self.flags["missing_attempt"], None)
            return payload
        if op == "write":
            if self.flags["fail_write"]:
                raise RuntimeError(SECRET)
            path = posixpath.join(dir, "count")
            self.files[path] = self.files.get(path, "") + self.sources[role] + "\n"
            status = self.flags["write_status"] or "completed"
            available = not self.flags["write_unavailable"]
            return {
                "ok": True,
                "action": "run_now" if status == "completed" else "queued",
                "status": status,
                "resultStatus": status,
                "exitCode": 0 if status == "completed" else None,
                "marker": "WROTE_ONCE" if status == "completed" else None,
                "taskId": f"write-{role}",
                "coordinationAvailable": available,
                "coordinationUnavailable": self.flags["write_unavailable"],
                "coordinationForceUsed": self.flags["write_force"],
                "coordinationState": "released" if available else "unavailable",
            }
        raise RuntimeError(SECRET)


class VerificationTests(unittest.TestCase):
    def valid_args(self, *extra):
        return [
            "--host", "shared-alias",
            "--peer", "peer-alias",
            "--profile", "primary",
            "--peer-repo", "/srv/peer repo",
            *extra,
        ]

    def make_options(self, *extra):
        options = verify.parse_args(self.valid_args(*extra))
        if options is None:
            self.fail("valid arguments returned None")
        return options

    def run_cluster(self, cluster, timeout_scale=True):
        patches = {
            "RENEWAL_WAIT": 0.25,
            "RENEWAL_POLL": 0.01,
            "LEASE_SETTLE_WAIT": 0.35,
            "LEASE_POLL": 0.01,
            "SOURCE_POLL": 0.01,
            "HOLD_ACQUIRE_WAIT": 0.35,
            "SOURCE_WAIT": 0.35,
        }
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            if timeout_scale:
                with mock.patch.multiple(verify, **patches):
                    code = verify.run_live_session(cluster)
            else:
                code = verify.run_live_session(cluster)
        text = output.getvalue()
        lines = [line for line in text.splitlines() if line.strip()]
        records = []
        for line in lines:
            record = json.loads(line)
            self.assertEqual(set(record), {"role", "check", "outcome"})
            records.append(record)
        return code, text, records

    def assert_safe_output(self, text):
        self.assertNotIn(SECRET, text)
        self.assertNotIn("secret-location-path", text)
        self.assertNotIn(verify.WORKSPACE_PREFIX, text)
        self.assertNotIn("lease-", text)
        self.assertNotIn("task-", text)
        self.assertNotIn("Traceback", text)

    def test_argument_rejection_and_redaction(self):
        secret = "SECRET-ARGUMENT-VALUE"
        cases = [
            [],
            ["--host", secret],
            ["--host", "a", "--peer", "b", "--profile", "p"],
            ["--host", "a", "--peer", "a", "--profile", "p", "--peer-repo", "/srv/repo"],
            ["--host", "a", "--peer", "b", "--profile", "p", "--peer-repo", "relative/" + secret],
            ["--host", "a", "--peer", "b", "--profile", "p", "--peer-repo", "/srv/repo", "--unknown"],
            ["--host", "a", "--host", "c", "--peer", "b", "--profile", "p", "--peer-repo", "/srv/repo"],
            ["--host", "-oProxyCommand=" + secret, "--peer", "b", "--profile", "p", "--peer-repo", "/srv/repo"],
            ["--host", "a", "--peer", "b", "--profile", "p", "--peer-repo", "/srv/repo", "--peer-node", "relative/node"],
            ["--host", "a", "--peer", "b", "--profile", "p", "--peer-repo", "/srv/../etc"],
        ]
        for argv in cases:
            with self.subTest(argv=argv):
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    code = verify.main(argv)
                text = output.getvalue()
                self.assertEqual(code, 2)
                self.assertNotIn(secret, text)
                self.assertNotIn("Traceback", text)
                self.assertNotIn("PASS", text)
                for line in text.splitlines():
                    record = json.loads(line)
                    self.assertEqual(set(record), {"role", "check", "outcome"})

    def test_help_and_dry_run_has_no_side_effects(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = verify.main(["--help"])
        self.assertEqual(code, 0)
        self.assertIn("Usage:", output.getvalue())
        parsed = verify.parse_args(self.valid_args("--run", "--peer-node", "/opt/node/bin/node", "--peer-profile", "secondary"))
        self.assertEqual(parsed.peer_node, "/opt/node/bin/node")
        self.assertEqual(parsed.peer_profile, "secondary")
        self.assertTrue(parsed.run)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = verify.main(self.valid_args())
        text = output.getvalue()
        self.assertEqual(code, 0)
        self.assertNotIn("PASS", text)
        self.assertNotIn("shared-alias", text)
        self.assertNotIn("/srv/peer repo", text)
        for line in text.splitlines():
            record = json.loads(line)
            self.assertEqual(set(record), {"role", "check", "outcome"})

    def test_dry_run_subprocess_has_zero_network_or_subprocess_calls(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fake_bin = Path(temp_dir) / "bin"
            fake_bin.mkdir()
            log_path = Path(temp_dir) / "calls.log"
            for name in ("ssh", "node", "python3"):
                script = fake_bin / name
                script.write_text(f"#!/bin/sh\necho {name} >> {shlex.quote(str(log_path))}\nexit 1\n")
                script.chmod(0o755)
            env = dict(os.environ)
            env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"
            completed = subprocess.run(
                [sys.executable, str(HERE / "verify.py"), *self.valid_args()],
                capture_output=True,
                text=True,
                env=env,
                timeout=20,
                check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
            self.assertNotIn("PASS", completed.stdout)
            self.assertFalse(log_path.exists() and log_path.read_text().strip())

    def test_live_subprocess_failure_redacts_and_cleans_up_safely(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            fake_bin = root / "bin"
            fake_bin.mkdir()
            calls = root / "calls.log"
            rm_marker = root / "rm.log"
            fake_node = fake_bin / "node"
            fake_node.write_text(
                "#!/bin/sh\n"
                "printf '%s\\n' '{\"ok\":true,\"host\":\"host-local\",\"instance\":\"inst-local\",\"version\":\"v\",\"commit\":\"c\"}'\n"
            )
            fake_node.chmod(0o755)
            fake_ssh = fake_bin / "ssh"
            fake_ssh.write_text(
                f"#!{sys.executable}\n"
                "import json, sys\n"
                f"calls = {str(calls)!r}\n"
                f"rm_marker = {str(rm_marker)!r}\n"
                "args = sys.argv[1:]\n"
                "command = args[-1] if args else ''\n"
                "with open(calls, 'a') as handle:\n"
                "    handle.write(command + '\\n')\n"
                "if command == 'bash -se':\n"
                "    sys.stderr.write('raw-secret stderr\\n')\n"
                "    sys.exit(1)\n"
                "if 'machine.mjs' in command and ' info ' in f' {command} ':\n"
                "    sys.stdout.write(json.dumps({'ok': True, 'host': 'host-peer', 'instance': 'inst-peer', 'version': 'v', 'commit': 'c'}) + '\\n')\n"
                "    sys.exit(0)\n"
                "if command == 'ssh-tool-coordinator-helper':\n"
                "    sys.stdin.read()\n"
                "    sys.stdout.write(json.dumps({'ok': True, 'data': {'conflicts': [], 'totalConflicts': 0, 'conflictsOmitted': 0}}) + '\\n')\n"
                "    sys.exit(0)\n"
                "if command.startswith('touch '):\n"
                "    sys.exit(0)\n"
                "if command.startswith('rm '):\n"
                "    open(rm_marker, 'a').write(command + '\\n')\n"
                "    sys.exit(0)\n"
                "sys.exit(1)\n"
            )
            fake_ssh.chmod(0o755)
            env = dict(os.environ)
            env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"
            completed = subprocess.run(
                [sys.executable, str(HERE / "verify.py"), *self.valid_args("--run")],
                capture_output=True,
                text=True,
                env=env,
                timeout=20,
                check=False,
            )
            self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
            self.assertNotIn("PASS", completed.stdout)
            self.assertNotIn("raw-secret", completed.stdout + completed.stderr)
            self.assertNotIn("stderr", completed.stderr)
            self.assertFalse(rm_marker.exists())
            log = calls.read_text() if calls.exists() else ""
            self.assertIn("machine.mjs", log)
            self.assertNotIn("touch ", log)
            self.assertNotIn("rm -rf", log)

    def test_success_live_flow(self):
        options = self.make_options("--peer-node", "/opt/node/bin/node", "--peer-profile", "peer-profile")
        cluster = FakeCluster(options)
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 0, text)
        self.assert_safe_output(text)
        self.assertTrue(records[-1]["outcome"] == "PASS")
        self.assertEqual(records[-1]["check"], "overall")
        self.assertEqual([r["check"] for r in records if r["outcome"] == "fail"], [])
        self.assertTrue(cluster.root_created)
        self.assertTrue(cluster.root_removed)
        self.assertEqual(len(cluster.rm_calls), 1)
        self.assertEqual(cluster.release_touches.count("local") >= 2, True)
        self.assertEqual(cluster.release_touches.count("peer") >= 2, True)
        writes = [entry for entry in cluster.machine_calls if entry[1] == "write"]
        self.assertEqual(len(writes), 2)
        self.assertEqual(sorted(role for role, _ in writes), ["local", "peer"])
        self.assertEqual(cluster.files[posixpath.join(cluster.dirs["local"], "child", "count")], cluster.sources["peer"] + "\n")
        self.assertEqual(cluster.files[posixpath.join(cluster.dirs["peer"], "child", "count")], cluster.sources["local"] + "\n")

    def test_failure_redaction_and_cleanup_removes_known_workspace(self):
        options = self.make_options()
        cluster = FakeCluster(options, write_force=True)
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 1)
        self.assert_safe_output(text)
        self.assertNotIn("PASS", text)
        self.assertEqual(records[-1]["outcome"], "FAIL")
        self.assertTrue(cluster.root_removed)
        self.assertEqual(len(cluster.rm_calls), 1)
        self.assertIn("local", cluster.release_touches)
        self.assertIn("peer", cluster.release_touches)
        writes = [entry for entry in cluster.machine_calls if entry[1] == "write"]
        self.assertEqual(len(writes), 2)

    def test_invalid_blocked_lease_and_missing_assertions_fail(self):
        for flags in (
            {"wrong_lease": True},
            {"attempt_force": True},
            {"attempt_unavailable": True},
            {"attempt_upload_succeeds": True},
            {"missing_attempt": "uploadLeaseIds"},
            {"missing_attempt": "commandConflictState"},
        ):
            with self.subTest(flags=flags):
                cluster = FakeCluster(self.make_options(), **flags)
                code, text, records = self.run_cluster(cluster)
                self.assertEqual(code, 1)
                self.assert_safe_output(text)
                self.assertNotIn("PASS", text)
                self.assertEqual(records[-1]["outcome"], "FAIL")

    def test_identity_downgrade_force_and_timeout_failures(self):
        cases = [
            {"same_instance": True},
            {"same_hostname": True},
            {"same_source": True},
            {"status_force": {"local"}},
            {"status_unavailable": {"peer"}},
            {"hold_action": "queued"},
            {"hold_status": {"local": "timeout"}},
            {"missing_status": {"local"}},
            {"missing_info": "instance"},
            {"write_unavailable": True},
            {"write_status": "timeout"},
            {"write_force": True},
            {"no_renewal": True},
        ]
        for flags in cases:
            with self.subTest(flags=flags):
                cluster = FakeCluster(self.make_options(), **flags)
                code, text, records = self.run_cluster(cluster)
                self.assertEqual(code, 1)
                self.assert_safe_output(text)
                self.assertNotIn("PASS", text)
                self.assertEqual(records[-1]["outcome"], "FAIL")
                self.assertFalse(cluster.root_removed and not cluster.rm_calls)

    def test_running_null_and_pending_polls_until_acquired(self):
        options = self.make_options()
        cluster = FakeCluster(
            options,
            hold_status_sequence={
                "local": [
                    {
                        "coordinationState": None,
                        "coordinationAvailable": None,
                        "leaseId": None,
                        "_omit": [
                            "coordinationForceUsed",
                            "coordinationUnavailable",
                        ],
                    },
                    {
                        "_omit": [
                            "coordinationState",
                            "coordinationAvailable",
                            "coordinationForceUsed",
                            "coordinationUnavailable",
                            "leaseId",
                        ],
                    },
                    {
                        "coordinationState": "pending",
                        "coordinationAvailable": None,
                        "leaseId": None,
                    },
                    {
                        "coordinationState": "pending",
                        "coordinationAvailable": False,
                        "leaseId": None,
                    },
                ],
            },
        )
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 0, text)
        self.assert_safe_output(text)
        self.assertEqual(records[-1]["outcome"], "PASS")
        self.assertTrue(cluster.root_removed)
        self.assertEqual(cluster.machine_calls.count(("local", "status")) >= 5, True)

    def test_running_pending_never_acquired_does_not_pass(self):
        cluster = FakeCluster(
            self.make_options(),
            hold_status_stuck_pending={"local"},
        )
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 1)
        self.assert_safe_output(text)
        self.assertNotIn("PASS", text)
        self.assertEqual(records[-1]["outcome"], "FAIL")
        self.assertTrue(cluster.release_touches)

    def test_running_acquired_requires_available_and_no_flags(self):
        for sequence in (
            [{"coordinationState": "acquired", "coordinationAvailable": False, "leaseId": "lease-local"}],
            [{"coordinationState": "pending", "coordinationAvailable": None, "leaseId": None, "coordinationForceUsed": True}],
            [{"coordinationState": "pending", "coordinationAvailable": None, "leaseId": None, "coordinationUnavailable": True}],
            [{"coordinationState": "unavailable", "coordinationAvailable": False, "leaseId": None}],
        ):
            with self.subTest(sequence=sequence):
                cluster = FakeCluster(
                    self.make_options(),
                    hold_status_sequence={"local": sequence},
                )
                code, text, records = self.run_cluster(cluster)
                self.assertEqual(code, 1)
                self.assert_safe_output(text)
                self.assertNotIn("PASS", text)
                self.assertEqual(records[-1]["outcome"], "FAIL")

    def test_ambiguous_replies_stop_before_further_checks_and_keep_workspace(self):
        for op, override in (
            ("attempt", {"commandWaitTimedOut": True}),
            ("attempt", {"uploadWaitTimedOut": True}),
            ("attempt", {"uploadAction": "unknown"}),
            ("write", {"waitTimedOut": True}),
        ):
            with self.subTest(op=op, override=override):
                cluster = FakeCluster(self.make_options())
                original = cluster.machine

                def reply(role, operation, **kwargs):
                    payload = original(role, operation, **kwargs)
                    if operation == op:
                        payload.update(override)
                    return payload

                with mock.patch.object(cluster, "machine", side_effect=reply):
                    code, text, records = self.run_cluster(cluster)
                self.assertEqual(code, 1, text)
                self.assertEqual(records[-1]["outcome"], "FAIL")
                self.assertEqual(cluster.rm_calls, [])
                self.assertFalse(cluster.root_removed)
                self.assertNotIn("lease_zero", [record["check"] for record in records])
                if op == "attempt":
                    calls = [action for _, action in cluster.machine_calls]
                    self.assertEqual(calls.count("attempt"), 1)
                    self.assertNotIn("write", calls)

    def test_unresolved_mutations_prevent_recursive_removal_with_zero_leases(self):
        for flags, op_name, expected_calls in (
            ({"fail_hold": True}, "hold", 1),
            ({"fail_attempt": True}, "attempt", 1),
            ({"fail_write": True}, "write", 2),
        ):
            with self.subTest(flags=flags):
                cluster = FakeCluster(self.make_options(), **flags)
                code, text, records = self.run_cluster(cluster)
                self.assertEqual(code, 1)
                self.assert_safe_output(text)
                self.assertNotIn("PASS", text)
                self.assertEqual(records[-1]["outcome"], "FAIL")
                self.assertFalse(cluster.root_removed)
                self.assertEqual(cluster.rm_calls, [])
                calls = [entry for entry in cluster.machine_calls if entry[1] == op_name]
                self.assertEqual(len(calls), expected_calls)
                self.assertIn("local", cluster.release_touches)
                self.assertIn("peer", cluster.release_touches)
                cleanup = [r for r in records if r["check"] == "cleanup"]
                self.assertEqual(cleanup[0]["outcome"], "fail")

    def test_keyboard_interrupt_after_hold_await_and_fails(self):
        class InterruptAfterHold(FakeCluster):
            def __init__(self, options):
                super().__init__(options)
                self.interrupted = False

            def machine(self, role, op, *, dir=None, ref=None):
                if op == "status" and self.interrupted:
                    raise KeyboardInterrupt()
                result = super().machine(role, op, dir=dir, ref=ref)
                if op == "hold" and not self.interrupted:
                    self.interrupted = True
                return result

        cluster = InterruptAfterHold(self.make_options())
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 1)
        self.assert_safe_output(text)
        self.assertNotIn("PASS", text)
        self.assertEqual(records[-1]["outcome"], "FAIL")
        self.assertTrue(cluster.root_removed)
        self.assertIn("local", cluster.release_touches)
        self.assertIn("peer", cluster.release_touches)
        self.assertEqual(cluster.machine_calls.count(("local", "wait")), 1)
        self.assertEqual(cluster.machine_calls.count(("local", "hold")), 1)
        cleanup = [r for r in records if r["check"] == "cleanup"]
        self.assertEqual(cleanup[0]["outcome"], "ok")

    def test_keyboard_interrupt_during_attempt_blocks_removal(self):
        class InterruptDuringAttempt(FakeCluster):
            def machine(self, role, op, *, dir=None, ref=None):
                if op == "attempt":
                    raise KeyboardInterrupt()
                return super().machine(role, op, dir=dir, ref=ref)

        cluster = InterruptDuringAttempt(self.make_options())
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 1)
        self.assert_safe_output(text)
        self.assertNotIn("PASS", text)
        self.assertEqual(records[-1]["outcome"], "FAIL")
        self.assertFalse(cluster.root_removed)
        self.assertEqual(cluster.rm_calls, [])
        self.assertIn("local", cluster.release_touches)
        self.assertIn("peer", cluster.release_touches)
        cleanup = [r for r in records if r["check"] == "cleanup"]
        self.assertEqual(cleanup[0]["outcome"], "fail")

    def test_never_created_workspace_is_distinct_from_unknown_ownership(self):
        cluster = FakeCluster(self.make_options(), same_instance=True)
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 1)
        self.assert_safe_output(text)
        self.assertNotIn("PASS", text)
        self.assertEqual(cluster.release_touches, [])
        self.assertEqual(cluster.rm_calls, [])
        cleanup = [r for r in records if r["check"] == "cleanup"]
        self.assertEqual(cleanup[0]["outcome"], "ok")
        self.assertEqual(records[-1]["outcome"], "FAIL")

    def test_unknown_work_blocks_recursive_deletion_and_no_redispatch(self):
        cluster = FakeCluster(self.make_options(), wait_stuck={"local"})
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 1)
        self.assert_safe_output(text)
        self.assertNotIn("PASS", text)
        self.assertFalse(cluster.root_removed)
        self.assertEqual(cluster.rm_calls, [])
        writes = [entry for entry in cluster.machine_calls if entry[1] == "write"]
        self.assertEqual(writes, [])
        cleanup = [r for r in records if r["check"] == "cleanup"]
        self.assertEqual(len(cleanup), 1)
        self.assertEqual(cleanup[0]["outcome"], "fail")
        self.assertIn("local", cluster.release_touches)
        self.assertIn("peer", cluster.release_touches)

    def test_release_failure_does_not_remove_or_leak(self):
        cluster = FakeCluster(self.make_options(), fail_release_ssh=True)
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 1)
        self.assert_safe_output(text)
        self.assertNotIn("PASS", text)
        self.assertEqual(cluster.rm_calls, [])
        self.assertEqual(records[-1]["outcome"], "FAIL")

    def test_setup_failure_does_not_remove_or_leak(self):
        cluster = FakeCluster(self.make_options(), fail_setup=True)
        code, text, records = self.run_cluster(cluster)
        self.assertEqual(code, 1)
        self.assert_safe_output(text)
        self.assertNotIn("PASS", text)
        self.assertEqual(cluster.rm_calls, [])
        self.assertEqual(cluster.release_touches, [])
        self.assertEqual(records[-1]["outcome"], "FAIL")
        cleanup = [r for r in records if r["check"] == "cleanup"]
        self.assertEqual(cleanup[0]["outcome"], "fail")

    def test_strict_ssh_options_and_peer_transport_contract(self):
        options = verify.parse_args([
            "--host", "shared-alias",
            "--peer", "peer-alias",
            "--profile", "primary",
            "--peer-repo", "/srv/peer repo;touch-hack",
            "--peer-node", "/opt/node path/bin/node",
            "--peer-profile", "peer-profile",
        ])
        session = verify.LiveSession(options)
        self.assertRegex(session.root, verify.WORKSPACE_PATTERN)
        with mock.patch.object(verify.subprocess, "run") as run_mock:
            completed = subprocess.CompletedProcess([], 0, stdout="result\n", stderr="")
            run_mock.return_value = completed
            self.assertEqual(session.ssh("shared-alias", "echo safe"), "result\n")
            argv = run_mock.call_args.args[0]
            self.assertEqual(argv[:7], [
                "ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8",
            ])
            self.assertEqual(argv[7:], ["shared-alias", "echo safe"])
            kwargs = run_mock.call_args.kwargs
            self.assertTrue(kwargs["capture_output"])
            self.assertTrue(kwargs["text"])
            self.assertIsNotNone(kwargs["timeout"])
        with mock.patch.object(verify.subprocess, "run") as run_mock:
            completed = subprocess.CompletedProcess([], 1, stdout="", stderr="raw secret error")
            run_mock.return_value = completed
            with self.assertRaises(verify.TransportError):
                session.ssh("shared-alias", "false")

    def test_peer_machine_command_override_and_path_propagation(self):
        options = verify.parse_args([
            "--host", "shared-alias",
            "--peer", "peer-alias",
            "--profile", "primary",
            "--peer-repo", "/srv/peer repo",
            "--peer-node", "/opt/node/bin/node",
            "--peer-profile", "peer-profile",
        ])
        session = verify.LiveSession(options)
        captured = {}

        def fake_ssh(alias, command, stdin_text=None, timeout=verify.SSH_TIMEOUT):
            captured.update(alias=alias, command=command, stdin_text=stdin_text, timeout=timeout)
            return json.dumps({"ok": True, "host": "h", "instance": "i", "version": "v", "commit": "c"})

        with mock.patch.object(verify.os, "environ", dict(os.environ, PATH="/opt/a-only-path:/usr/bin")):
            with mock.patch.object(session, "ssh", side_effect=fake_ssh):
                result = session.machine("peer", "info")
        self.assertTrue(result["ok"])
        self.assertEqual(captured["alias"], "peer-alias")
        command = captured["command"]
        self.assertNotIn("/opt/a-only-path", command)
        self.assertIn(
            f"export PATH={shlex.quote('/opt/node/bin')}:\"$PATH\"; exec ",
            command,
        )
        self.assertIn(shlex.quote("/opt/node/bin/node"), command)
        self.assertIn(shlex.quote("/srv/peer repo/scripts/coordinator/machine.mjs"), command)
        self.assertIn("--profile peer-profile", command)
        self.assertIn("--profile", command)
        without_override = verify.parse_args([
            "--host", "shared-alias",
            "--peer", "peer-alias",
            "--profile", "primary",
            "--peer-repo", "/srv/peer repo",
        ])
        no_override_session = verify.LiveSession(without_override)
        with mock.patch.object(verify.os, "environ", dict(os.environ, PATH="/opt/a-only-path:/usr/bin")):
            command_without = no_override_session._peer_machine_command("info", None, None)
        self.assertNotIn("/opt/a-only-path", command_without)
        self.assertNotIn("export PATH", command_without)
        self.assertTrue(command_without.startswith("exec node "))

    def test_local_machine_invocation_and_repo_relative_script(self):
        options = verify.parse_args([
            "--host", "shared-alias",
            "--peer", "peer-alias",
            "--profile", "primary",
            "--peer-repo", "/srv/peer repo",
        ])
        session = verify.LiveSession(options)
        payload = json.dumps({"ok": True, "host": "h", "instance": "i", "version": "v", "commit": "c"})
        with mock.patch.object(verify.shutil, "which", return_value="/usr/local/bin/node"):
            with mock.patch.object(verify.subprocess, "run") as run_mock:
                run_mock.return_value = subprocess.CompletedProcess([], 0, stdout=payload, stderr="")
                result = session.machine("local", "info")
                self.assertTrue(result["ok"])
                argv = run_mock.call_args.args[0]
                self.assertEqual(argv[0], "/usr/local/bin/node")
                expected_script = os.path.join(session.repo_root, "scripts/coordinator/machine.mjs")
                self.assertEqual(argv[1], expected_script)
                self.assertEqual(argv[2:], ["info", "--profile", "primary"])
                self.assertIn("PATH", run_mock.call_args.kwargs["env"])

    def test_setup_script_is_private_quoted_and_random(self):
        options = self.make_options()
        first = verify.LiveSession(options)
        second = verify.LiveSession(options)
        self.assertRegex(first.root, verify.WORKSPACE_PATTERN)
        self.assertNotEqual(first.root, second.root)
        self.assertTrue(first.root_format_valid)
        self.assertEqual(first.workspace_state, "never_created")
        script = verify.setup_script(first.root)
        self.assertIn("umask 077", script)
        self.assertIn("chmod 700", script)
        self.assertIn(shlex.quote(first.root), script)
        self.assertIn("local/hold.sh", script)
        self.assertIn("peer/child/write.sh", script)
        self.assertNotIn("secret-location-path", script)

    def test_machine_rejects_unowned_or_mismatched_dirs_before_daemon(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node is not available")
        valid_root = "/tmp/ssh-tool-verify-" + "a" * 32
        cases = [
            ("hold", "/tmp/arbitrary"),
            ("hold", valid_root),
            ("hold", valid_root + "/local/child"),
            ("hold", valid_root + "/other"),
            ("hold", valid_root + "/local/../local"),
            ("read", valid_root + "/local"),
            ("read", "/tmp/arbitrary/child"),
            ("attempt", valid_root + "/peer"),
            ("attempt", valid_root + "/local/child/extra"),
            ("attempt", "/tmp/arbitrary/child"),
            ("write", valid_root + "/peer"),
            ("write", valid_root + "/other/child"),
            ("write", "/tmp/arbitrary/child"),
        ]
        for op, bad_dir in cases:
            with self.subTest(op=op, directory=bad_dir):
                completed = subprocess.run(
                    [node, str(HERE / "machine.mjs"), op, "--profile", "p", "--dir", bad_dir],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertNotEqual(completed.returncode, 0)
                self.assertNotIn(bad_dir, completed.stdout + completed.stderr)
                self.assertNotIn("Traceback", completed.stderr)
                record = json.loads(completed.stdout.strip().splitlines()[-1])
                self.assertEqual(record, {"ok": False, "error": "operation_failed"})

    def test_static_public_constraints(self):
        source = (HERE / "verify.py").read_text()
        self.assertNotIn("assert", source.lower())
        tree = ast.parse(source)
        self.assertEqual([node for node in ast.walk(tree) if isinstance(node, ast.Assert)], [])
        machine = (HERE / "machine.mjs").read_text()
        self.assertIn('from "../../dist/daemon-client.js"', machine)
        self.assertIn('from "@modelcontextprotocol/sdk/client/index.js"', machine)
        self.assertIn('from "@modelcontextprotocol/sdk/client/stdio.js"', machine)
        self.assertIn("process.execPath", machine)
        self.assertIn("dist/cli/ssh-exec.js", machine)
        self.assertIn("process.env.PATH", machine)
        self.assertIn("validateOperationArguments(op, profile, dir, ref)", machine)
        self.assertLess(
            machine.index("validateOperationArguments(op, profile, dir, ref)"),
            machine.index("new DaemonClient()"),
        )
        self.assertNotIn('os.environ.get("PATH"', source)
        self.assertNotIn("os.environ['PATH']", source)
        self.assertIn('resolve(dirname(scriptPath), "../..")', machine)
        self.assertNotIn("homedir", machine)
        self.assertNotIn("homedir", source)
        self.assertNotIn("\\x00", machine + source)
        node = shutil.which("node")
        if node:
            completed = subprocess.run([node, "--check", str(HERE / "machine.mjs")], capture_output=True, text=True, check=False)
            self.assertEqual(completed.returncode, 0, completed.stderr)


if __name__ == "__main__":
    unittest.main()
