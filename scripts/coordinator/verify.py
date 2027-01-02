#!/usr/bin/env python3
"""Public cross-client coordination verification for SSH Tool.

Usage:
  python3 scripts/coordinator/verify.py --host <shared-ssh-alias> \\
      --peer <client-b-ssh-alias> --profile <profile-name> \\
      --peer-repo <absolute-directory> [--peer-node <absolute-path>] \\
      [--peer-profile <profile-name>] [--run]

Without --run the command validates its arguments and prints a dry-run plan
without performing any network or subprocess operation. With --run it starts
two coordinated holds on the shared host, verifies real leases, conflicts,
parallel reads, renewal, release, post-release single writes and cleanup.
Output contains only fixed role/check outcome records, never arguments,
identifiers, locations or raw errors.
"""

from __future__ import annotations

import concurrent.futures
import json
import os
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass

SSH_OPTIONS = [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=8",
]
HELPER_COMMAND = "ssh-tool-coordinator-helper"
WORKSPACE_PREFIX = "/tmp/ssh-tool-verify-"
WORKSPACE_PATTERN = re.compile(r"^/tmp/ssh-tool-verify-[0-9a-f]{32}$")
ROLE_LOCAL = "local"
ROLE_PEER = "peer"
ROLE_HOST = "host"
ROLE_ALL = "all"

SSH_TIMEOUT = 20.0
SETUP_TIMEOUT = 30.0
LEASES_TIMEOUT = 15.0
RELEASE_TIMEOUT = 15.0
RM_TIMEOUT = 20.0
MACHINE_TIMEOUT = 40.0
MACHINE_WAIT_TIMEOUT = 25.0
HOLD_ACQUIRE_WAIT = 12.0
SOURCE_WAIT = 10.0
RENEWAL_WAIT = 45.0
RENEWAL_POLL = 1.0
LEASE_SETTLE_WAIT = 10.0
LEASE_POLL = 0.25
SOURCE_POLL = 0.25
HOLD_SCRIPT_LIMIT = 115
HOLD_TASK_TIMEOUT_MS = 150000
CLI_SUBMIT_TIMEOUT_MS = 25000


class CheckFailure(Exception):
    """A single verification check did not hold."""


class TransportError(Exception):
    """A bounded subprocess or remote command operation failed."""


class ArgumentError(Exception):
    """Command-line arguments are not acceptable."""


@dataclass(frozen=True)
class Options:
    host: str
    peer: str
    profile: str
    peer_repo: str
    peer_node: str | None
    peer_profile: str
    run: bool


def emit(role: str, check: str, outcome: str) -> None:
    print(json.dumps({"role": role, "check": check, "outcome": outcome}, separators=(",", ":")), flush=True)


def _has_control(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def _valid_alias(value: object) -> bool:
    if not isinstance(value, str) or not value or len(value) > 255:
        return False
    if value.startswith("-") or any(ch.isspace() for ch in value):
        return False
    if _has_control(value):
        return False
    return re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._@:\[\]-]*", value) is not None


def _valid_profile(value: object) -> bool:
    if not isinstance(value, str) or not value or len(value) > 255:
        return False
    if value.startswith("-") or _has_control(value):
        return False
    return True


def _valid_remote_path(value: object) -> bool:
    if not isinstance(value, str) or not value or len(value) > 4096:
        return False
    if not value.startswith("/") or _has_control(value):
        return False
    if value.startswith("//"):
        return False
    if any(part == ".." for part in value.split("/")):
        return False
    return True


def _normalize_remote_path(value: str) -> str:
    normalized = posixpath.normpath(value)
    if not normalized.startswith("/") or normalized == "/":
        raise ArgumentError("invalid path")
    return normalized


USAGE = (
    "Usage: verify.py --host <shared-ssh-alias> --peer <client-b-ssh-alias> "
    "--profile <profile-name> --peer-repo <absolute-directory> "
    "[--peer-node <absolute-path>] [--peer-profile <profile-name>] [--run]"
)


def parse_args(argv: list[str]) -> Options | None:
    if any(arg in ("-h", "--help") for arg in argv):
        if len(argv) == 1:
            return None
        raise ArgumentError("invalid arguments")
    values: dict[str, str] = {}
    seen: set[str] = set()
    run = False
    value_flags = {"--host", "--peer", "--profile", "--peer-repo", "--peer-node", "--peer-profile"}
    index = 0
    while index < len(argv):
        token = argv[index]
        if token == "--run":
            if token in seen:
                raise ArgumentError("duplicate argument")
            seen.add(token)
            run = True
            index += 1
            continue
        if "=" in token and token.startswith("--"):
            flag, inline = token.split("=", 1)
            if flag not in value_flags:
                raise ArgumentError("unknown argument")
            if flag in seen:
                raise ArgumentError("duplicate argument")
            value = inline
            seen.add(flag)
            index += 1
        elif token in value_flags:
            if token in seen:
                raise ArgumentError("duplicate argument")
            if index + 1 >= len(argv):
                raise ArgumentError("missing value")
            flag = token
            value = argv[index + 1]
            if value.startswith("--") or value == "":
                raise ArgumentError("missing value")
            seen.add(flag)
            index += 2
        else:
            raise ArgumentError("unknown argument")
        values[flag] = value
    for required in ("--host", "--peer", "--profile", "--peer-repo"):
        if required not in values:
            raise ArgumentError("missing argument")
    host = values["--host"]
    peer = values["--peer"]
    profile = values["--profile"]
    peer_repo = values["--peer-repo"]
    peer_node = values.get("--peer-node")
    peer_profile = values.get("--peer-profile", profile)
    if not _valid_alias(host) or not _valid_alias(peer):
        raise ArgumentError("invalid alias")
    if host == peer:
        raise ArgumentError("aliases must differ")
    if not _valid_profile(profile) or not _valid_profile(peer_profile):
        raise ArgumentError("invalid profile")
    if not _valid_remote_path(peer_repo):
        raise ArgumentError("invalid peer repository")
    peer_repo = _normalize_remote_path(peer_repo)
    if peer_node is not None:
        if not _valid_remote_path(peer_node):
            raise ArgumentError("invalid node path")
        peer_node = _normalize_remote_path(peer_node)
    return Options(
        host=host,
        peer=peer,
        profile=profile,
        peer_repo=peer_repo,
        peer_node=peer_node,
        peer_profile=peer_profile,
        run=run,
    )


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_str(value: object) -> bool:
    return isinstance(value, str) and value != ""


def require(condition: bool) -> None:
    if not condition:
        raise CheckFailure()


def _key(mapping: object, key: str) -> object:
    require(isinstance(mapping, dict))
    require(key in mapping)
    return mapping[key]


def _str_field(mapping: object, key: str) -> str:
    value = _key(mapping, key)
    require(_is_str(value))
    return value


def _bool_field(mapping: object, key: str, expected: bool | None = None) -> bool:
    value = _key(mapping, key)
    require(isinstance(value, bool))
    if expected is not None:
        require(value is expected)
    return value


def _optional_false_field(mapping: object, key: str) -> None:
    if not isinstance(mapping, dict) or key not in mapping:
        return
    value = mapping[key]
    if value is None:
        return
    require(isinstance(value, bool))
    require(value is False)


def _int_field(mapping: object, key: str, expected: int | None = None) -> int:
    value = _key(mapping, key)
    require(_is_int(value))
    if expected is not None:
        require(value == expected)
    return value


def _str_list_field(mapping: object, key: str) -> list[str]:
    value = _key(mapping, key)
    require(isinstance(value, list))
    for item in value:
        require(_is_str(item))
    return value


def _machine_ok(result: object) -> bool:
    return isinstance(result, dict) and result.get("ok") is True


def _require_machine_ok(result: object) -> None:
    require(_machine_ok(result))


def setup_script(root: str) -> str:
    quoted_root = shlex.quote(root)
    return (
        "set -eu\n"
        "umask 077\n"
        f"mkdir {quoted_root}\n"
        f"chmod 700 {quoted_root}\n"
        f"cd {quoted_root}\n"
        "mkdir -p local/child peer/child\n"
        "cat > local/hold.sh <<'HOLD_END'\n"
        "set -eu\n"
        'echo "$SSH_CONNECTION" | cut -d \' \' -f 1 > source\n'
        "n=0\n"
        f'while [ ! -e release ] && [ "$n" -lt {HOLD_SCRIPT_LIMIT} ]; do sleep 1; n=$((n+1)); done\n'
        "test -e release\n"
        "echo HOLD_FINISHED\n"
        "HOLD_END\n"
        "cat > local/child/write.sh <<'WRITE_END'\n"
        "set -eu\n"
        'echo "$SSH_CONNECTION" | cut -d \' \' -f 1 >> count\n'
        "echo WROTE_ONCE\n"
        "WRITE_END\n"
        "cp local/hold.sh peer/hold.sh\n"
        "cp local/child/write.sh peer/child/write.sh\n"
    )


class LiveSession:
    def __init__(self, options: Options, repo_root: str | None = None) -> None:
        self.options = options
        self.repo_root = repo_root or os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        self.root = f"{WORKSPACE_PREFIX}{uuid.uuid4().hex}"
        self.dirs = {
            ROLE_LOCAL: posixpath.join(self.root, ROLE_LOCAL),
            ROLE_PEER: posixpath.join(self.root, ROLE_PEER),
        }
        self.profiles = {
            ROLE_LOCAL: options.profile,
            ROLE_PEER: options.peer_profile,
        }
        self.holds: dict[str, dict[str, object]] = {}
        self.started_tasks: dict[str, str] = {}
        self.holds_confirmed_released: set[str] = set()
        self._infos: dict[str, dict] = {}
        self.unresolved_ops: set[str] = set()
        self.workspace_state = "never_created"
        self.root_format_valid = (
            WORKSPACE_PATTERN.fullmatch(self.root) is not None
            and self.root.startswith(WORKSPACE_PREFIX)
        )
        self.setup_started = False
        self.setup_attempted = False
        self.setup_complete = False
        self.cleanup_complete = False
        self.release_attempts: list[str] = []
        self.rm_attempted = False
        self.rm_executed = False
        self._renewal_observed = False

    # --- Transport seams -------------------------------------------------
    def ssh(self, alias: str, command: str, stdin_text: str | None = None, timeout: float = SSH_TIMEOUT) -> str:
        argv = ["ssh", *SSH_OPTIONS, alias, command]
        try:
            completed = subprocess.run(
                argv,
                input=stdin_text,
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except Exception as error:
            raise TransportError("transport") from error
        if completed.returncode != 0:
            raise TransportError("transport")
        return completed.stdout

    def _peer_machine_command(self, op: str, dir_path: str | None, ref: str | None) -> str:
        node = self.options.peer_node or "node"
        script = posixpath.join(self.options.peer_repo, "scripts/coordinator/machine.mjs")
        argv = [node, script, op, "--profile", self.profiles[ROLE_PEER]]
        if dir_path is not None:
            argv.extend(["--dir", dir_path])
        if ref is not None:
            argv.extend(["--ref", ref])
        command = shlex.join(argv)
        if self.options.peer_node:
            node_parent = posixpath.dirname(self.options.peer_node)
            return (
                f"export PATH={shlex.quote(node_parent)}:\"$PATH\"; "
                f"exec {command}"
            )
        return f"exec {command}"

    def machine(self, role: str, op: str, *, dir: str | None = None, ref: str | None = None) -> dict:
        if role == ROLE_LOCAL:
            node = shutil.which("node")
            if not node:
                raise TransportError("runtime")
            script = os.path.join(self.repo_root, "scripts/coordinator/machine.mjs")
            argv = [node, script, op, "--profile", self.profiles[ROLE_LOCAL]]
            if dir is not None:
                argv.extend(["--dir", dir])
            if ref is not None:
                argv.extend(["--ref", ref])
            timeout = MACHINE_WAIT_TIMEOUT if op == "wait" else MACHINE_TIMEOUT
            try:
                completed = subprocess.run(
                    argv,
                    capture_output=True,
                    text=True,
                    timeout=timeout,
                    check=False,
                    env=dict(os.environ),
                )
            except Exception as error:
                raise TransportError("transport") from error
            if completed.returncode != 0:
                raise TransportError("transport")
            stdout = completed.stdout
        else:
            command = self._peer_machine_command(op, dir, ref)
            timeout = MACHINE_WAIT_TIMEOUT if op == "wait" else MACHINE_TIMEOUT
            stdout = self.ssh(self.options.peer, command, timeout=timeout)
        try:
            parsed = json.loads(stdout.strip())
        except Exception as error:
            raise TransportError("protocol") from error
        if not isinstance(parsed, dict):
            raise TransportError("protocol")
        return parsed

    # --- Remote helpers --------------------------------------------------
    def _touch_release(self, role: str, timeout: float = RELEASE_TIMEOUT) -> None:
        require(self.workspace_state == "owned")
        require(self.setup_complete)
        require(self.root_format_valid)
        require(self._root_is_owned())
        path = posixpath.join(self.dirs[role], "release")
        self.ssh(self.options.host, f"touch {shlex.quote(path)}", timeout=timeout)

    def fetch_leases(self) -> list[dict[str, object]]:
        payload = json.dumps(
            {"action": "listActive", "workspace": self.root, "protocolVersion": 1},
            separators=(",", ":"),
        ) + "\n"
        output = self.ssh(
            self.options.host,
            HELPER_COMMAND,
            stdin_text=payload,
            timeout=LEASES_TIMEOUT,
        )
        try:
            response = json.loads(output.strip())
        except Exception as error:
            raise CheckFailure() from error
        require(isinstance(response, dict))
        require(response.get("ok") is True)
        data = response.get("data")
        require(isinstance(data, dict))
        conflicts = data.get("conflicts")
        require(isinstance(conflicts, list))
        total = data.get("totalConflicts")
        require(_is_int(total))
        require(total == len(conflicts))
        if "conflictsOmitted" in data:
            omitted = data.get("conflictsOmitted")
            require(_is_int(omitted))
            require(omitted == 0)
        for conflict in conflicts:
            require(isinstance(conflict, dict))
            require(_is_str(conflict.get("taskId")))
            require(_is_str(conflict.get("workspace")))
            expires = conflict.get("expiresAt")
            require(_is_int(expires))
            require(expires > 0)
        return conflicts

    def _find_conflict(self, conflicts: list[dict[str, object]], workspace: str) -> dict[str, object]:
        matches = [conflict for conflict in conflicts if conflict.get("workspace") == workspace]
        require(len(matches) == 1)
        return matches[0]

    def _wait_source(self, role: str) -> str:
        path = posixpath.join(self.dirs[role], "source")
        deadline = time.monotonic() + SOURCE_WAIT
        while True:
            try:
                raw = self.ssh(self.options.host, f"cat {shlex.quote(path)}", timeout=SSH_TIMEOUT)
                token = raw[:-1] if raw.endswith("\n") else raw
                if (
                    token
                    and not any(ch.isspace() for ch in token)
                    and all(32 <= ord(ch) < 127 for ch in token)
                ):
                    return token
            except Exception:
                pass
            if time.monotonic() >= deadline:
                raise CheckFailure()
            time.sleep(SOURCE_POLL)

    def _check_side_effect_absence(self, child_dir: str) -> None:
        count_path = posixpath.join(child_dir, "count")
        upload_path = posixpath.join(child_dir, "upload.txt")
        command = (
            f"test ! -e {shlex.quote(count_path)} && "
            f"test ! -e {shlex.quote(upload_path)} && echo clean"
        )
        output = self.ssh(self.options.host, command, timeout=SSH_TIMEOUT)
        require(output.strip() == "clean")

    def _poll_leases(self, desired) -> list[dict[str, object]]:
        deadline = time.monotonic() + LEASE_SETTLE_WAIT
        while True:
            conflicts = self.fetch_leases()
            if desired(conflicts):
                return conflicts
            if time.monotonic() >= deadline:
                raise CheckFailure()
            time.sleep(LEASE_POLL)

    # --- Check recording -------------------------------------------------
    def step(self, role: str, check: str, function) -> None:
        try:
            function()
        except KeyboardInterrupt:
            emit(role, check, "fail")
            raise
        except Exception as error:
            emit(role, check, "fail")
            raise CheckFailure() from error
        emit(role, check, "ok")

    # --- Individual checks ----------------------------------------------
    def _check_runtime(self, role: str) -> None:
        result = self.machine(role, "info")
        _require_machine_ok(result)
        _str_field(result, "host")
        _str_field(result, "instance")
        _str_field(result, "version")
        _str_field(result, "commit")
        self._infos[role] = result

    def _check_identity(self) -> None:
        local = self._infos[ROLE_LOCAL]
        peer = self._infos[ROLE_PEER]
        require(_str_field(local, "instance") != _str_field(peer, "instance"))
        require(_str_field(local, "host") != _str_field(peer, "host"))

    def _setup_workspace(self) -> None:
        require(self.root_format_valid)
        require(self._root_is_owned())
        self.setup_attempted = True
        self.setup_started = True
        self.workspace_state = "unknown"
        completed = False
        try:
            self.ssh(
                self.options.host,
                "bash -se",
                stdin_text=setup_script(self.root),
                timeout=SETUP_TIMEOUT,
            )
            completed = True
        finally:
            if completed and self.root_format_valid and self._root_is_owned():
                self.setup_complete = True
                self.workspace_state = "owned"

    def _start_hold(self, role: str) -> None:
        operation = f"hold:{role}"
        self.unresolved_ops.add(operation)
        try:
            result = self.machine(role, "hold", dir=self.dirs[role])
        except BaseException:
            raise
        _require_machine_ok(result)
        task_id = _str_field(result, "taskId")
        self.started_tasks[role] = task_id
        require(_str_field(result, "action") == "run_now")
        deadline = time.monotonic() + HOLD_ACQUIRE_WAIT
        lease_id = ""
        while True:
            status = self.machine(role, "status", ref=task_id)
            _require_machine_ok(status)
            require(_str_field(status, "taskId") == task_id)
            require(_bool_field(status, "found") is True)
            task_status = _str_field(status, "status")
            _optional_false_field(status, "coordinationForceUsed")
            _optional_false_field(status, "coordinationUnavailable")
            if task_status == "queued":
                pass
            elif task_status == "running":
                state = status.get("coordinationState")
                available = status.get("coordinationAvailable")
                if state is not None and not isinstance(state, str):
                    raise CheckFailure()
                if available is not None and not isinstance(available, bool):
                    raise CheckFailure()
                if state == "acquired" and available is True:
                    lease_value = status.get("leaseId")
                    require(_is_str(lease_value))
                    lease_id = lease_value
                    break
                if state == "acquired" and available is False:
                    raise CheckFailure()
                if state not in (None, "pending", "acquired"):
                    raise CheckFailure()
            else:
                raise CheckFailure()
            if time.monotonic() >= deadline:
                raise CheckFailure()
            time.sleep(LEASE_POLL)
        conflicts = self.fetch_leases()
        if role == ROLE_LOCAL:
            require(len(conflicts) == 1)
        else:
            require(len(conflicts) == 2)
        conflict = self._find_conflict(conflicts, self.dirs[role])
        require(_str_field(conflict, "taskId") == lease_id)
        expires = _int_field(conflict, "expiresAt")
        if role == ROLE_PEER:
            local_conflict = self._find_conflict(conflicts, self.dirs[ROLE_LOCAL])
            require(_str_field(local_conflict, "taskId") == self.holds[ROLE_LOCAL]["leaseId"])
            require(local_conflict.get("taskId") != lease_id)
        source = self._wait_source(role)
        self.holds[role] = {
            "taskId": task_id,
            "leaseId": lease_id,
            "initialExpires": expires,
            "source": source,
        }

    def _verify_running_lease(self, role: str) -> None:
        info = self.holds[role]
        status = self.machine(role, "status", ref=str(info["taskId"]))
        _require_machine_ok(status)
        require(_str_field(status, "taskId") == info["taskId"])
        require(_bool_field(status, "found") is True)
        require(_str_field(status, "status") == "running")
        _optional_false_field(status, "coordinationForceUsed")
        _optional_false_field(status, "coordinationUnavailable")
        _bool_field(status, "coordinationAvailable", True)
        require(_str_field(status, "coordinationState") == "acquired")
        require(_str_field(status, "leaseId") == info["leaseId"])

    def _check_two_leases(self) -> None:
        conflicts = self.fetch_leases()
        require(len(conflicts) == 2)
        local_conflict = self._find_conflict(conflicts, self.dirs[ROLE_LOCAL])
        peer_conflict = self._find_conflict(conflicts, self.dirs[ROLE_PEER])
        require(_str_field(local_conflict, "taskId") == self.holds[ROLE_LOCAL]["leaseId"])
        require(_str_field(peer_conflict, "taskId") == self.holds[ROLE_PEER]["leaseId"])
        require(local_conflict["taskId"] != peer_conflict["taskId"])
        require(self.holds[ROLE_LOCAL]["source"] != self.holds[ROLE_PEER]["source"])
        self._verify_running_lease(ROLE_LOCAL)
        self._verify_running_lease(ROLE_PEER)

    def _check_read_response(self, result: object) -> None:
        _require_machine_ok(result)
        require(_str_field(result, "marker") == "READ_OK")
        require(_str_field(result, "action") == "run_now")
        require(_str_field(result, "status") == "completed")
        require(_str_field(result, "resultStatus") == "completed")
        require(_int_field(result, "exitCode") == 0)

    def _check_parallel_reads(self) -> None:
        child_local = posixpath.join(self.dirs[ROLE_LOCAL], "child")
        child_peer = posixpath.join(self.dirs[ROLE_PEER], "child")
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            future_local = pool.submit(self.machine, ROLE_LOCAL, "read", dir=child_peer)
            future_peer = pool.submit(self.machine, ROLE_PEER, "read", dir=child_local)
            result_local = future_local.result()
            result_peer = future_peer.result()
        self._check_read_response(result_local)
        self._check_read_response(result_peer)
        self._verify_running_lease(ROLE_LOCAL)
        self._verify_running_lease(ROLE_PEER)

    def _observe_renewal(self) -> None:
        initial = {
            ROLE_LOCAL: int(self.holds[ROLE_LOCAL]["initialExpires"]),
            ROLE_PEER: int(self.holds[ROLE_PEER]["initialExpires"]),
        }
        deadline = time.monotonic() + RENEWAL_WAIT
        renewed: set[str] = set()
        while True:
            conflicts = self.fetch_leases()
            require(len(conflicts) == 2)
            for role in (ROLE_LOCAL, ROLE_PEER):
                conflict = self._find_conflict(conflicts, self.dirs[role])
                require(_str_field(conflict, "taskId") == self.holds[role]["leaseId"])
                expires = _int_field(conflict, "expiresAt")
                require(expires >= initial[role])
                if expires > initial[role]:
                    renewed.add(role)
            if renewed == {ROLE_LOCAL, ROLE_PEER}:
                self._renewal_observed = True
                return
            if time.monotonic() >= deadline:
                raise CheckFailure()
            time.sleep(RENEWAL_POLL)

    def _check_renewal_role(self, role: str) -> None:
        if not self._renewal_observed:
            self._observe_renewal()
        self._verify_running_lease(role)

    def _verify_wait_completion(self, role: str) -> None:
        info = self.holds[role]
        result = self.machine(role, "wait", ref=str(info["taskId"]))
        _require_machine_ok(result)
        require(_str_field(result, "taskId") == info["taskId"])
        require(_bool_field(result, "found") is True)
        require(_str_field(result, "status") == "completed")
        require(_int_field(result, "exitCode") == 0)
        _bool_field(result, "coordinationForceUsed", False)
        _bool_field(result, "coordinationUnavailable", False)
        _bool_field(result, "coordinationAvailable", True)
        require(_str_field(result, "coordinationState") in ("acquired", "released"))
        require(_str_field(result, "leaseId") == info["leaseId"])
        self.holds_confirmed_released.add(role)
        self.unresolved_ops.discard(f"hold:{role}")

    def _release_hold(self, role: str) -> None:
        self._touch_release(role)
        self._verify_wait_completion(role)
        if role == ROLE_LOCAL:
            expected_peer = self.holds[ROLE_PEER]

            def desired(conflicts: list[dict[str, object]]) -> bool:
                if len(conflicts) != 1:
                    return False
                conflict = conflicts[0]
                return (
                    conflict.get("workspace") == self.dirs[ROLE_PEER]
                    and conflict.get("taskId") == expected_peer["leaseId"]
                )
        else:
            def desired(conflicts: list[dict[str, object]]) -> bool:
                return len(conflicts) == 0
        self._poll_leases(desired)

    def _verify_attempt_response(self, result: object, expected_lease: str) -> None:
        _require_machine_ok(result)
        require(_str_field(result, "readMarker") == "READ_OK")
        require(_str_field(result, "readAction") == "run_now")
        require(_str_field(result, "readStatus") == "completed")
        require(_str_field(result, "readResultStatus") == "completed")
        require(_int_field(result, "readExitCode") == 0)
        require(_str_field(result, "commandAction") == "needs_confirmation")
        command_ids = _str_list_field(result, "commandLeaseIds")
        require(expected_lease in command_ids)
        _bool_field(result, "commandForceUsed", False)
        _bool_field(result, "commandAvailable", True)
        _bool_field(result, "commandUnavailable", False)
        require(_bool_field(result, "commandFound") is True)
        require(_str_field(result, "commandConflictState") == "needs_confirmation")
        _str_field(result, "commandTaskId")
        require(_str_field(result, "uploadAction") == "needs_confirmation")
        upload_ids = _str_list_field(result, "uploadLeaseIds")
        require(expected_lease in upload_ids)
        _bool_field(result, "uploadForceUsed", False)
        _bool_field(result, "uploadAvailable", True)
        _bool_field(result, "uploadUnavailable", False)

    def _blocked_attempt(self, writer: str, holder: str) -> None:
        expected_lease = str(self.holds[holder]["leaseId"])
        child_dir = posixpath.join(self.dirs[holder], "child")
        operation = f"attempt:{writer}:{holder}"
        self.unresolved_ops.add(operation)
        result = self.machine(writer, "attempt", dir=child_dir, ref=expected_lease)
        # An ambiguous reply must stop the run before the opposite client writes.
        require(self._attempt_resolved(result))
        self.unresolved_ops.discard(operation)
        self._verify_attempt_response(result, expected_lease)
        self._check_side_effect_absence(child_dir)
        holder_task_id = str(self.holds[holder]["taskId"])
        foreign = self.machine(writer, "status", ref=holder_task_id)
        _require_machine_ok(foreign)
        require(_bool_field(foreign, "found") is False)
        self._poll_leases(
            lambda conflicts: len(conflicts) == 1
            and conflicts[0].get("workspace") == self.dirs[holder]
            and conflicts[0].get("taskId") == expected_lease
        )

    def _attempt_resolved(self, result: object) -> bool:
        if not isinstance(result, dict) or result.get("ok") is not True:
            return False
        command_action = result.get("commandAction")
        upload_action = result.get("uploadAction")
        if upload_action != "needs_confirmation":
            return False
        if result.get("commandWaitTimedOut") is True:
            return False
        if result.get("uploadWaitTimedOut") is True:
            return False
        if command_action != "needs_confirmation":
            command_status = result.get("commandStatus")
            if command_action != "run_now" or command_status not in ("completed", "failed", "cancelled"):
                return False
        return True

    def _verify_write_response(self, result: object) -> None:
        require(self._write_resolved(result))
        _require_machine_ok(result)
        require(_str_field(result, "action") == "run_now")
        require(_str_field(result, "status") == "completed")
        require(_str_field(result, "resultStatus") == "completed")
        require(_int_field(result, "exitCode") == 0)
        require(_str_field(result, "marker") == "WROTE_ONCE")
        _str_field(result, "taskId")
        _bool_field(result, "coordinationAvailable", True)
        _bool_field(result, "coordinationUnavailable", False)
        _bool_field(result, "coordinationForceUsed", False)
        require(_str_field(result, "coordinationState") in ("acquired", "released"))

    def _write_resolved(self, result: object) -> bool:
        if not isinstance(result, dict) or result.get("ok") is not True:
            return False
        if result.get("waitTimedOut") is True:
            return False
        if result.get("action") != "run_now":
            return False
        if result.get("status") not in ("completed", "failed", "cancelled"):
            return False
        result_status = result.get("resultStatus")
        if result_status is not None and result_status not in ("completed", "failed", "cancelled"):
            return False
        return True

    def _check_cross_writes(self) -> None:
        child_local = posixpath.join(self.dirs[ROLE_LOCAL], "child")
        child_peer = posixpath.join(self.dirs[ROLE_PEER], "child")
        operations = {ROLE_LOCAL: "write:local", ROLE_PEER: "write:peer"}
        for operation in operations.values():
            self.unresolved_ops.add(operation)
        futures = {}
        results: dict[str, object] = {}
        first_error: BaseException | None = None
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                futures[ROLE_LOCAL] = pool.submit(self.machine, ROLE_LOCAL, "write", dir=child_peer)
                futures[ROLE_PEER] = pool.submit(self.machine, ROLE_PEER, "write", dir=child_local)
                for role in (ROLE_LOCAL, ROLE_PEER):
                    try:
                        result = futures[role].result()
                        results[role] = result
                        if self._write_resolved(result):
                            self.unresolved_ops.discard(operations[role])
                    except BaseException as error:
                        if first_error is None:
                            first_error = error
        finally:
            for role, result in results.items():
                if self._write_resolved(result):
                    self.unresolved_ops.discard(operations[role])
        if first_error is not None:
            raise first_error
        result_local = results.get(ROLE_LOCAL)
        result_peer = results.get(ROLE_PEER)
        self._verify_write_response(result_local)
        self._verify_write_response(result_peer)
        local_child_count = self.ssh(
            self.options.host,
            f"cat {shlex.quote(posixpath.join(child_local, 'count'))}",
            timeout=SSH_TIMEOUT,
        )
        peer_child_count = self.ssh(
            self.options.host,
            f"cat {shlex.quote(posixpath.join(child_peer, 'count'))}",
            timeout=SSH_TIMEOUT,
        )
        require(local_child_count == f"{self.holds[ROLE_PEER]['source']}\n")
        require(peer_child_count == f"{self.holds[ROLE_LOCAL]['source']}\n")
        upload_local = posixpath.join(child_local, "upload.txt")
        upload_peer = posixpath.join(child_peer, "upload.txt")
        command = (
            f"test ! -e {shlex.quote(upload_local)} && "
            f"test ! -e {shlex.quote(upload_peer)} && echo clean"
        )
        require(self.ssh(self.options.host, command, timeout=SSH_TIMEOUT).strip() == "clean")

    def _check_zero_leases(self) -> None:
        self._poll_leases(lambda conflicts: len(conflicts) == 0)

    def run_checks(self) -> None:
        self.step(ROLE_LOCAL, "runtime", lambda: self._check_runtime(ROLE_LOCAL))
        self.step(ROLE_PEER, "runtime", lambda: self._check_runtime(ROLE_PEER))
        self.step(ROLE_HOST, "identity", self._check_identity)
        self.step(ROLE_HOST, "setup", self._setup_workspace)
        self.step(ROLE_LOCAL, "lease", lambda: self._start_hold(ROLE_LOCAL))
        self.step(ROLE_PEER, "blocked", lambda: self._blocked_attempt(ROLE_PEER, ROLE_LOCAL))
        self.step(ROLE_PEER, "lease", lambda: self._start_hold(ROLE_PEER))
        self.step(ROLE_HOST, "disjoint_leases", self._check_two_leases)
        self.step(ROLE_HOST, "parallel_read", self._check_parallel_reads)
        self.step(ROLE_LOCAL, "renewal", lambda: self._check_renewal_role(ROLE_LOCAL))
        self.step(ROLE_PEER, "renewal", lambda: self._check_renewal_role(ROLE_PEER))
        self.step(ROLE_LOCAL, "release", lambda: self._release_hold(ROLE_LOCAL))
        self.step(ROLE_LOCAL, "blocked", lambda: self._blocked_attempt(ROLE_LOCAL, ROLE_PEER))
        self.step(ROLE_PEER, "release", lambda: self._release_hold(ROLE_PEER))
        self.step(ROLE_HOST, "cross_write", self._check_cross_writes)
        self.step(ROLE_HOST, "lease_zero", self._check_zero_leases)

    # --- Cleanup ---------------------------------------------------------
    def _root_is_owned(self) -> bool:
        return WORKSPACE_PATTERN.fullmatch(self.root) is not None and self.root.startswith(WORKSPACE_PREFIX)

    def cleanup(self) -> bool:
        if self.workspace_state == "never_created":
            if self.started_tasks or self.unresolved_ops:
                self.cleanup_complete = False
                return False
            self.cleanup_complete = True
            return True
        if self.workspace_state != "owned" or not self.setup_complete or not self.root_format_valid or not self._root_is_owned():
            self.cleanup_complete = False
            return False
        release_ok = True
        for role in (ROLE_LOCAL, ROLE_PEER):
            self.release_attempts.append(role)
            try:
                self._touch_release(role)
            except Exception:
                release_ok = False
        holds_ok = True
        for role, task_id in self.started_tasks.items():
            if role in self.holds_confirmed_released:
                continue
            try:
                result = self.machine(role, "wait", ref=task_id)
                _require_machine_ok(result)
                require(_str_field(result, "taskId") == task_id)
                require(_bool_field(result, "found") is True)
                require(_str_field(result, "status") == "completed")
                require(_int_field(result, "exitCode") == 0)
                _bool_field(result, "coordinationForceUsed", False)
                self.holds_confirmed_released.add(role)
                self.unresolved_ops.discard(f"hold:{role}")
            except Exception:
                holds_ok = False
        leases_before_ok = False
        leases_before_zero = False
        try:
            conflicts = self.fetch_leases()
            leases_before_ok = True
            leases_before_zero = len(conflicts) == 0
        except Exception:
            leases_before_ok = False
        can_remove = (
            self.setup_complete
            and release_ok
            and holds_ok
            and leases_before_ok
            and leases_before_zero
            and not self.unresolved_ops
            and self._root_is_owned()
            and self.holds_confirmed_released == set(self.started_tasks.keys())
        )
        removed = False
        if can_remove:
            self.rm_attempted = True
            try:
                quoted_root = shlex.quote(self.root)
                self.ssh(
                    self.options.host,
                    f"rm -rf -- {quoted_root} && test ! -e {quoted_root}",
                    timeout=RM_TIMEOUT,
                )
                removed = True
                self.rm_executed = True
            except Exception:
                removed = False
        final_zero = False
        final_query_ok = False
        if removed:
            try:
                conflicts = self.fetch_leases()
                final_query_ok = True
                final_zero = len(conflicts) == 0
            except Exception:
                final_query_ok = False
        self.cleanup_complete = bool(
            removed
            and final_query_ok
            and final_zero
            and release_ok
            and holds_ok
            and not self.unresolved_ops
        )
        return self.cleanup_complete


def run_live_session(session: LiveSession) -> int:
    main_ok = True
    cleanup_ok = False
    try:
        try:
            session.run_checks()
        except CheckFailure:
            main_ok = False
        except KeyboardInterrupt:
            main_ok = False
            emit(ROLE_ALL, "execution", "fail")
        except Exception:
            main_ok = False
            emit(ROLE_ALL, "execution", "fail")
    finally:
        try:
            cleanup_ok = bool(session.cleanup()) and bool(session.cleanup_complete)
        except KeyboardInterrupt:
            cleanup_ok = False
        except Exception:
            cleanup_ok = False
        emit(ROLE_HOST, "cleanup", "ok" if cleanup_ok else "fail")
    if main_ok and cleanup_ok:
        emit(ROLE_ALL, "overall", "PASS")
        return 0
    emit(ROLE_ALL, "overall", "FAIL")
    return 1


def main(argv: list[str] | None = None) -> int:
    if argv is None:
        argv = sys.argv[1:]
    try:
        options = parse_args(argv)
    except ArgumentError:
        emit(ROLE_LOCAL, "arguments", "fail")
        emit(ROLE_ALL, "overall", "FAIL")
        return 2
    if options is None:
        print(USAGE)
        return 0
    if not options.run:
        emit(ROLE_LOCAL, "arguments", "ok")
        emit(ROLE_HOST, "live_checks", "not_run")
        emit(ROLE_PEER, "live_checks", "not_run")
        emit(ROLE_ALL, "dry_run", "ok")
        return 0
    try:
        session = LiveSession(options)
    except Exception:
        emit(ROLE_ALL, "execution", "fail")
        emit(ROLE_ALL, "overall", "FAIL")
        return 1
    try:
        return run_live_session(session)
    except KeyboardInterrupt:
        emit(ROLE_ALL, "execution", "fail")
        emit(ROLE_ALL, "overall", "FAIL")
        return 1


if __name__ == "__main__":
    sys.exit(main())
