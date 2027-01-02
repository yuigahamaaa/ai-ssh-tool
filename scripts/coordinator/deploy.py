#!/usr/bin/env python3
"""Preview and install the optional SSH Tool remote coordinator.

Preview is the default and performs no network access or remote writes. With
--apply, the coordinator files are uploaded over SSH, verified remotely by
SHA256, installed into ~/.ssh-tool-coordinator, health-checked in isolation,
enabled, and health-checked again. Failures roll back changes made by this
run when ownership is known; uncertain outcomes are reported as unknown.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import posixpath
import re
import secrets
import shlex
import shutil
import stat
import struct
import subprocess
import sys
from pathlib import Path

ROOT_DIRNAME = ".ssh-tool-coordinator"
HELPER_NAME = "ssh-tool-coordinator-helper"
CONTROL_NAME = "control"
PACKAGE_NAME = "package.json"
PACKAGE_BYTES = b'{"type":"module","private":true}'
HELPER_WRAPPER = b'#!/bin/sh\nexec "$HOME/.ssh-tool-coordinator/current/control" helper\n'
COORDINATOR_JS_FILES = (
    "client.js",
    "protocol.js",
    "remote-helper.js",
    "server-main.js",
    "server.js",
    "store.js",
    "workspace.js",
)
VERSION_TOKEN = "__COORDINATOR_VERSION__"
HELPER_TOKEN = "__HELPER_CONTENT__"

SSH_OPTIONS = (
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=3",
    "-o", "NumberOfPasswordPrompts=0",
)
SSH_OPTION_NAMES = (
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    "ConnectTimeout=10",
    "ServerAliveInterval=5",
    "ServerAliveCountMax=3",
    "NumberOfPasswordPrompts=0",
)

PROBE_TIMEOUT = 12
MKDIR_TIMEOUT = 15
SMALL_UPLOAD_TIMEOUT = 15
LARGE_UPLOAD_TIMEOUT = 300
FINALIZE_TIMEOUT = 20
CLEANUP_TIMEOUT = 12

ARCH_TO_ELF_MACHINE = {
    "x86_64": 62,
    "amd64": 62,
    "aarch64": 183,
    "arm64": 183,
}
ELF_MACHINE_TO_ARCH = {62: "x86_64", 183: "aarch64"}
BIN_DIR_COMPONENT_RE = re.compile(r"^[A-Za-z0-9._@+-]+$")
HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@:-]{0,253}$")

PROBE_KEYS = frozenset({
    "os", "arch", "uid", "home", "home_real", "home_writable", "sha_tool",
    "crontab_available", "bin_dir_exists", "bin_dir_kind", "bin_dir_writable",
    "bin_dir_inside_home", "bin_parent_inside_home", "bin_dir_real",
    "path_has_bin", "node_path", "node_real", "node_ok", "node_version",
    "helper_link_kind", "helper_link_raw", "helper_link_resolved",
    "helper_found", "helper_found_resolved", "root_exists", "root_kind",
    "root_owned", "root_empty", "top_conflict", "releases_conflict",
    "releases_kind", "current_kind", "current_target", "current_resolved",
    "release_kind", "release_owned", "socket_exists", "socket_conflict",
    "pid_file_exists",
})

REMOTE_ERROR_MESSAGES = {
    "INSTALL_BUSY": "another installation is active",
    "CONFLICT": "existing coordinator profile conflicts with this release",
    "VERIFY_FAILED": "remote SHA256 verification failed",
    "ISOLATED_HEALTH_FAILED": "isolated candidate health check failed",
    "ENSURE_FAILED": "coordinator could not be started",
    "HEALTH_FAILED": "coordinator health check failed",
    "STATUS_FAILED": "coordinator status check failed",
    "CRON_FAILED": "crontab update failed",
    "CRON_CONFLICT": "crontab changed concurrently and was preserved",
    "HELPER_UNAVAILABLE": "helper is unavailable on the non-interactive PATH",
    "INVALID_INPUT": "remote installer rejected its arguments",
}

SAFE_ARG_PREFIXES = ("--host ", "--bin-dir ", "--node-binary ")


class DeployError(Exception):
    def __init__(self, code: str, message: str, rollback: str = "not-needed"):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.rollback = rollback


class SSHTimeoutError(Exception):
    pass


class SSHFailureError(Exception):
    pass


class NodeBinary:
    def __init__(self, path: Path, sha256: str, size: int, arch: str, machine: int):
        self.path = path
        self.sha256 = sha256
        self.size = size
        self.arch = arch
        self.machine = machine


class Plan:
    def __init__(self) -> None:
        self.version = ""
        self.files = []
        self.uploads = []
        self.release_files = []
        self.install_script = b""
        self.cron = False


class SafeArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        if isinstance(message, str) and message.startswith(SAFE_ARG_PREFIXES):
            safe = message
        else:
            safe = "invalid arguments"
        sys.stderr.write(f"{self.prog}: error: {safe}\n")
        raise SystemExit(2)

    def fixed_error(self, message):
        sys.stderr.write(f"{self.prog}: error: {message}\n")
        raise SystemExit(2)


def repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def script_dir() -> Path:
    return Path(__file__).resolve().parent


def validate_host(value: str) -> str:
    if not HOST_RE.fullmatch(value):
        raise ValueError("--host must be a safe SSH alias without whitespace or shell metacharacters")
    return value


def validate_bin_dir(value: str) -> str:
    if not value or "\x00" in value or "\n" in value or "\r" in value:
        raise ValueError("--bin-dir must be a safe relative directory under HOME")
    if value.startswith("/") or value.startswith("~") or value.startswith("\\"):
        raise ValueError("--bin-dir must be relative to HOME, not absolute or tilde-prefixed")
    stripped = value.rstrip("/")
    if not stripped or stripped == "." or stripped == "..":
        raise ValueError("--bin-dir must name a directory below HOME")
    parts = stripped.split("/")
    for part in parts:
        if (
            part in ("", ".", "..")
            or part.startswith("-")
            or not BIN_DIR_COMPONENT_RE.fullmatch(part)
        ):
            raise ValueError("--bin-dir contains an unsafe path component")
    if len(stripped) > 200:
        raise ValueError("--bin-dir is too long")
    return "/".join(parts)


def validate_node_binary(value: str) -> NodeBinary:
    if not value or "\x00" in value or "\n" in value or "\r" in value:
        raise ValueError("--node-binary must be a path to a target Linux executable")
    path = Path(value)
    if not path.is_absolute():
        raise ValueError("--node-binary must be an absolute path")
    try:
        if not path.is_file():
            raise ValueError("--node-binary must be a regular file")
        st = path.stat()
    except OSError as exc:
        raise ValueError("--node-binary cannot be read") from exc
    if not stat.S_ISREG(st.st_mode):
        raise ValueError("--node-binary must be a regular file")
    if st.st_size <= 0:
        raise ValueError("--node-binary is empty")
    try:
        with path.open("rb") as handle:
            header = handle.read(64)
    except OSError as exc:
        raise ValueError("--node-binary cannot be read") from exc
    if len(header) < 20 or header[:4] != b"\x7fELF":
        raise ValueError("--node-binary must be a Linux ELF executable")
    ei_class = header[4]
    ei_data = header[5]
    if ei_class != 2 or ei_data != 1:
        raise ValueError("--node-binary must be a 64-bit little-endian Linux ELF executable")
    machine = struct.unpack("<H", header[18:20])[0]
    arch = ELF_MACHINE_TO_ARCH.get(machine)
    if arch is None:
        raise ValueError("--node-binary targets an unsupported Linux architecture")
    digest = hashlib.sha256()
    size = 0
    try:
        with path.open("rb") as handle:
            while True:
                chunk = handle.read(1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
                size += len(chunk)
    except OSError as exc:
        raise ValueError("--node-binary cannot be read") from exc
    return NodeBinary(path, digest.hexdigest(), size, arch, machine)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_template(name: str) -> bytes:
    path = script_dir() / name
    if not path.is_file():
        raise DeployError("LOCAL_TEMPLATE_MISSING", "coordinator deployment templates are unavailable")
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise DeployError("LOCAL_TEMPLATE_MISSING", "coordinator deployment templates are unavailable") from exc
    if not data.endswith(b"\n"):
        data += b"\n"
    return data


def load_plan(args: argparse.Namespace, node_binary: NodeBinary | None) -> Plan:
    plan = Plan()
    plan.cron = bool(args.cron)
    root = repo_root()
    dist = root / "dist" / "coordinator"
    if not dist.is_dir():
        raise DeployError("LOCAL_BUILD_MISSING", "coordinator build artifacts are unavailable; run npm run build")

    js_entries = []
    for name in COORDINATOR_JS_FILES:
        path = dist / name
        if not path.is_file():
            raise DeployError("LOCAL_BUILD_MISSING", "coordinator build artifacts are unavailable; run npm run build")
        try:
            data = path.read_bytes()
        except OSError as exc:
            raise DeployError("LOCAL_BUILD_MISSING", "coordinator build artifacts are unavailable; run npm run build") from exc
        if not data:
            raise DeployError("LOCAL_BUILD_MISSING", "coordinator build artifacts are incomplete; run npm run build")
        js_entries.append((name, data))

    control_template = read_template("control.sh")
    if VERSION_TOKEN.encode("utf-8") not in control_template:
        raise DeployError("LOCAL_TEMPLATE_INVALID", "coordinator control template is invalid")
    install_template = read_template("install.sh")
    if HELPER_TOKEN.encode("utf-8") not in install_template:
        raise DeployError("LOCAL_TEMPLATE_INVALID", "coordinator install template is invalid")

    version_inputs = []
    for name, data in js_entries:
        version_inputs.append((name, sha256_bytes(data), len(data)))
    version_inputs.append((PACKAGE_NAME, sha256_bytes(PACKAGE_BYTES), len(PACKAGE_BYTES)))
    version_inputs.append((CONTROL_NAME, sha256_bytes(control_template), len(control_template)))
    version_inputs.append((HELPER_NAME, sha256_bytes(HELPER_WRAPPER), len(HELPER_WRAPPER)))
    if node_binary is not None:
        version_inputs.append(("bin/node", node_binary.sha256, node_binary.size))
    version_inputs.sort(key=lambda item: item[0])
    digest = hashlib.sha256()
    digest.update(b"ssh-tool-coordinator-release-v1\n")
    for name, file_digest, size in version_inputs:
        digest.update(f"{name}\0{file_digest}\0{size}\n".encode("utf-8"))
    version = digest.hexdigest()[:12]
    plan.version = version

    rendered_control = control_template.replace(
        VERSION_TOKEN.encode("utf-8"), version.encode("utf-8")
    )
    if VERSION_TOKEN.encode("utf-8") in rendered_control:
        raise DeployError("LOCAL_TEMPLATE_INVALID", "coordinator control template is invalid")

    helper_quote = shlex.quote(HELPER_WRAPPER.decode("utf-8"))
    rendered_install = install_template.replace(
        HELPER_TOKEN.encode("utf-8"), helper_quote.encode("utf-8"), 1
    )
    if HELPER_TOKEN.encode("utf-8") in rendered_install:
        raise DeployError("LOCAL_TEMPLATE_INVALID", "coordinator install template is invalid")
    plan.install_script = rendered_install

    files = []
    for name, data in js_entries:
        files.append({
            "name": name,
            "data": data,
            "path": None,
            "sha256": sha256_bytes(data),
            "size": len(data),
            "mode": 0o600,
            "upload": True,
            "release": True,
        })
    files.append({
        "name": PACKAGE_NAME,
        "data": PACKAGE_BYTES,
        "path": None,
        "sha256": sha256_bytes(PACKAGE_BYTES),
        "size": len(PACKAGE_BYTES),
        "mode": 0o600,
        "upload": True,
        "release": True,
    })
    files.append({
        "name": CONTROL_NAME,
        "data": rendered_control,
        "path": None,
        "sha256": sha256_bytes(rendered_control),
        "size": len(rendered_control),
        "mode": 0o700,
        "upload": True,
        "release": True,
    })
    if node_binary is not None:
        files.append({
            "name": "bin/node",
            "data": None,
            "path": node_binary.path,
            "sha256": node_binary.sha256,
            "size": node_binary.size,
            "mode": 0o700,
            "upload": True,
            "release": True,
        })
    files.append({
        "name": HELPER_NAME,
        "data": HELPER_WRAPPER,
        "path": None,
        "sha256": sha256_bytes(HELPER_WRAPPER),
        "size": len(HELPER_WRAPPER),
        "mode": 0o700,
        "upload": False,
        "release": True,
    })
    files.sort(key=lambda item: item["name"])
    plan.files = files
    plan.uploads = [item["name"] for item in files if item["upload"]]
    plan.release_files = files
    return plan


def runtime_plan(node_binary: NodeBinary | None) -> dict:
    if node_binary is not None:
        return {
            "mode": "bundled",
            "sha256": node_binary.sha256,
            "size": node_binary.size,
            "arch": node_binary.arch,
        }
    return {
        "mode": "target-node",
        "requirement": "node:sqlite",
    }


def public_files(plan: Plan) -> list:
    return [
        {"name": item["name"], "sha256": item["sha256"], "size": item["size"]}
        for item in plan.files
    ]


def build_preview(args: argparse.Namespace, plan: Plan, node_binary: NodeBinary | None) -> dict:
    return {
        "apply": False,
        "cron": bool(args.cron),
        "cron_schedule": "* * * * *" if args.cron else None,
        "files": public_files(plan),
        "mode": "preview",
        "note": "No connection or remote writes were performed. Re-run with --apply to install.",
        "root": f"~/{ROOT_DIRNAME}",
        "runtime": runtime_plan(node_binary),
        "ssh_options": list(SSH_OPTION_NAMES),
        "status": "preview",
        "uploads": plan.uploads,
        "version": plan.version,
    }


def decode(data: bytes) -> str:
    if data is None:
        return ""
    return data.decode("utf-8", "replace")


def run_ssh(
    host: str,
    command: str,
    stdin_bytes: bytes | None = None,
    stdin_file=None,
    timeout: int = 60,
) -> subprocess.CompletedProcess:
    ssh = shutil.which("ssh")
    if not ssh:
        raise SSHFailureError()
    argv = [ssh]
    for index in range(0, len(SSH_OPTIONS), 2):
        argv.extend((SSH_OPTIONS[index], SSH_OPTIONS[index + 1]))
    argv.extend((host, command))
    kwargs = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "timeout": timeout,
        "check": False,
    }
    if stdin_file is not None:
        kwargs["stdin"] = stdin_file
    elif stdin_bytes is not None:
        kwargs["input"] = stdin_bytes
    else:
        kwargs["stdin"] = subprocess.DEVNULL
    try:
        return subprocess.run(argv, **kwargs)
    except subprocess.TimeoutExpired as exc:
        raise SSHTimeoutError() from exc
    except OSError as exc:
        raise SSHFailureError() from exc


def remote_bash(args: list) -> str:
    quoted = " ".join(shlex.quote(str(arg)) for arg in args)
    return f"bash -s -- {quoted}"


def parse_probe_output(text: str) -> dict:
    result = {}
    for line in text.splitlines():
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key in PROBE_KEYS:
            result[key] = value
    return result


def flag(info: dict, key: str) -> bool:
    return info.get(key) == "1"


def probe_remote(args: argparse.Namespace, plan: Plan) -> dict:
    command = remote_bash(["probe", plan.version, args.bin_dir])
    try:
        result = run_ssh(args.host, command, stdin_bytes=plan.install_script, timeout=PROBE_TIMEOUT)
    except SSHTimeoutError:
        raise DeployError("SSH_TIMEOUT", "remote preflight probe timed out", "not-needed")
    except SSHFailureError:
        raise DeployError("SSH_FAILED", "remote preflight probe could not be started", "not-needed")
    if result.returncode != 0:
        raise DeployError("PROBE_FAILED", "remote preflight probe failed", "not-needed")
    info = parse_probe_output(decode(result.stdout))
    if not info:
        raise DeployError("PROBE_FAILED", "remote preflight probe returned no usable data", "not-needed")
    return info


def validate_probe(
    info: dict,
    args: argparse.Namespace,
    plan: Plan,
    node_binary: NodeBinary | None,
) -> dict:
    if info.get("os", "") != "Linux":
        raise DeployError("PREFLIGHT_FAILED", "target account is not Linux", "not-needed")
    uid_text = info.get("uid", "")
    if not uid_text.isdigit():
        raise DeployError("PREFLIGHT_FAILED", "target user id is unavailable", "not-needed")
    if int(uid_text) == 0:
        raise DeployError("PREFLIGHT_FAILED", "refusing to install as root", "not-needed")
    home = info.get("home", "")
    if not home.startswith("/") or "\n" in home or "\r" in home or home == "/":
        raise DeployError("PREFLIGHT_FAILED", "target HOME is invalid", "not-needed")
    home_real = info.get("home_real") or home
    if not home_real.startswith("/"):
        raise DeployError("PREFLIGHT_FAILED", "target HOME cannot be resolved", "not-needed")

    if info.get("sha_tool", "") not in ("sha256sum", "shasum", "openssl"):
        raise DeployError("PREFLIGHT_FAILED", "target lacks a supported SHA256 tool", "not-needed")
    if args.cron and not flag(info, "crontab_available"):
        raise DeployError("PREFLIGHT_FAILED", "--cron requires a crontab command on target", "not-needed")

    if flag(info, "bin_dir_exists"):
        if info.get("bin_dir_kind") != "dir":
            raise DeployError("PREFLIGHT_FAILED", "--bin-dir must be a directory", "not-needed")
        if not flag(info, "bin_dir_inside_home"):
            raise DeployError("PREFLIGHT_FAILED", "--bin-dir must resolve inside target HOME", "not-needed")
        if not flag(info, "bin_dir_writable"):
            raise DeployError("PREFLIGHT_FAILED", "--bin-dir is not writable", "not-needed")
    else:
        if not flag(info, "bin_parent_inside_home"):
            raise DeployError("PREFLIGHT_FAILED", "--bin-dir parent resolves outside target HOME", "not-needed")
        if not flag(info, "home_writable"):
            raise DeployError("PREFLIGHT_FAILED", "--bin-dir cannot be created", "not-needed")
    if not flag(info, "path_has_bin"):
        raise DeployError(
            "PREFLIGHT_FAILED",
            "--bin-dir is not on the non-interactive PATH; choose a directory on PATH (shell files are not edited)",
            "not-needed",
        )

    runtime_mode = "bundled" if node_binary is not None else "target"
    node_path_arg = ""
    if node_binary is not None:
        target_arch = info.get("arch", "")
        expected_machine = ARCH_TO_ELF_MACHINE.get(target_arch)
        if expected_machine is None:
            raise DeployError("PREFLIGHT_FAILED", "unsupported target architecture", "not-needed")
        if node_binary.machine != expected_machine:
            raise DeployError("PREFLIGHT_FAILED", "node binary architecture does not match target", "not-needed")
    else:
        if not flag(info, "node_ok"):
            raise DeployError(
                "PREFLIGHT_FAILED",
                "target Node runtime with node:sqlite is unavailable; install compatible Node or pass --node-binary",
                "not-needed",
            )
        node_path_arg = info.get("node_real") or info.get("node_path") or ""
        if not node_path_arg.startswith("/"):
            raise DeployError("PREFLIGHT_FAILED", "unable to record target Node runtime", "not-needed")

    root_path = posixpath.join(home, ROOT_DIRNAME)
    root_real = posixpath.join(home_real, ROOT_DIRNAME)
    expected_release_real = posixpath.join(root_real, "releases", plan.version)
    expected_helper_real = posixpath.join(expected_release_real, HELPER_NAME)
    expected_link_path = posixpath.join(home, args.bin_dir, HELPER_NAME)

    root_exists = flag(info, "root_exists")
    root_kind = info.get("root_kind", "none")
    release_kind = info.get("release_kind", "none")

    current_kind = info.get("current_kind", "none")
    current_target = info.get("current_target", "")
    current_resolved = info.get("current_resolved", "")
    current_ok = False
    if current_kind == "symlink":
        allowed_targets = (
            f"releases/{plan.version}",
            posixpath.join(root_path, "releases", plan.version),
        )
        current_ok = current_resolved == expected_release_real or current_target in allowed_targets

    link_kind = info.get("helper_link_kind", "none")
    if link_kind != "none":
        if link_kind != "symlink":
            raise DeployError("CONFLICT", "foreign helper exists in target bin directory", "not-needed")
        if info.get("helper_link_resolved", "") != expected_helper_real:
            raise DeployError("CONFLICT", "helper link points to a foreign or conflicting helper", "not-needed")
        if not (root_exists and release_kind == "dir" and current_ok):
            raise DeployError("CONFLICT", "helper link does not belong to this coordinator version", "not-needed")

    found_helper = info.get("helper_found", "").strip()
    if found_helper:
        found_resolved = info.get("helper_found_resolved", "").strip()
        found_is_expected_path = (
            posixpath.normpath(found_helper) == posixpath.normpath(expected_link_path)
            and link_kind == "symlink"
            and current_ok
        )
        found_is_expected_target = (
            found_resolved == expected_helper_real
            and root_exists
            and release_kind == "dir"
            and current_ok
        )
        if not (found_is_expected_path or found_is_expected_target):
            raise DeployError("CONFLICT", "foreign ssh-tool-coordinator-helper is on target PATH", "not-needed")

    if not root_exists:
        state = "fresh"
        root_preexisted = 0
        root_was_empty = True
    else:
        if root_kind != "dir":
            raise DeployError("CONFLICT", "coordinator root is not a directory", "not-needed")
        if not flag(info, "root_owned"):
            raise DeployError("CONFLICT", "coordinator root is not owned by target user", "not-needed")
        if flag(info, "top_conflict"):
            raise DeployError("CONFLICT", "coordinator root contains conflicting entries", "not-needed")
        if flag(info, "releases_conflict"):
            raise DeployError("CONFLICT", "conflicting release directories exist", "not-needed")
        if flag(info, "socket_conflict"):
            raise DeployError("CONFLICT", "coordinator socket path is occupied", "not-needed")
        if flag(info, "root_empty"):
            state = "fresh"
            root_preexisted = 1
            root_was_empty = True
        else:
            release_ok = release_kind == "dir" and flag(info, "release_owned")
            if not (release_ok and current_ok):
                raise DeployError(
                    "CONFLICT",
                    "existing coordinator installation uses a different version or conflicting layout",
                    "not-needed",
                )
            state = "idempotent"
            root_preexisted = 1
            root_was_empty = False
    if state == "fresh" and flag(info, "socket_exists"):
        raise DeployError("CONFLICT", "active coordinator socket already exists", "not-needed")

    return {
        "home": home,
        "state": state,
        "root_preexisted": root_preexisted,
        "root_was_empty": root_was_empty,
        "runtime_mode": runtime_mode,
        "node_path": node_path_arg,
        "root_path": root_path,
    }


def upload_staging(
    args: argparse.Namespace,
    plan: Plan,
    staging: str,
    runtime_mode: str,
) -> None:
    mkdir_cmd = "umask 077; mkdir -p " + shlex.quote(staging)
    if runtime_mode == "bundled":
        mkdir_cmd += " " + shlex.quote(posixpath.join(staging, "bin"))
    try:
        result = run_ssh(args.host, mkdir_cmd, timeout=MKDIR_TIMEOUT)
    except SSHTimeoutError:
        raise
    except SSHFailureError:
        raise
    if result.returncode != 0:
        raise DeployError("UPLOAD_FAILED", "could not create staging directory")

    for item in plan.files:
        if not item["upload"]:
            continue
        remote_path = posixpath.join(staging, item["name"])
        upload_cmd = "umask 077; cat > " + shlex.quote(remote_path)
        upload_timeout = LARGE_UPLOAD_TIMEOUT if item["size"] > 5_000_000 else SMALL_UPLOAD_TIMEOUT
        try:
            if item["data"] is not None:
                result = run_ssh(args.host, upload_cmd, stdin_bytes=item["data"], timeout=upload_timeout)
            else:
                with item["path"].open("rb") as handle:
                    result = run_ssh(args.host, upload_cmd, stdin_file=handle, timeout=upload_timeout)
        except OSError as exc:
            raise DeployError("UPLOAD_FAILED", "could not read --node-binary") from exc
        if result.returncode != 0:
            raise DeployError("UPLOAD_FAILED", "coordinator upload failed")


def cleanup_remote(
    args: argparse.Namespace,
    plan: Plan,
    version: str,
    nonce: str,
    staging: str,
    root_created: bool,
) -> str:
    cleanup_args = [
        "cleanup",
        version,
        nonce,
        staging,
        "1" if root_created else "0",
    ]
    command = remote_bash(cleanup_args)
    try:
        result = run_ssh(
            args.host,
            command,
            stdin_bytes=plan.install_script,
            timeout=CLEANUP_TIMEOUT,
        )
    except (SSHTimeoutError, SSHFailureError):
        return "cleanup-failed"
    stdout = decode(result.stdout)
    for line in stdout.splitlines():
        if line.startswith("CLEANUP="):
            status = line.split("=", 1)[1].strip()
            if status in ("absent", "locked", "invalid", "failed", "staging-removed", "removed-empty-root", "nothing"):
                return status
    return "cleanup-failed"


def parse_install_stdout(text: str) -> dict:
    result = {}
    for line in text.splitlines():
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key in ("STATUS", "VERSION", "HEALTH", "CRON", "PID"):
            result[key] = value.strip()
    return result


def parse_remote_failure(text: str) -> tuple:
    rollback = None
    error_code = None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("ROLLBACK="):
            value = line.split("=", 1)[1].strip()
            if value in ("complete", "partial", "unknown"):
                rollback = value
        elif line.startswith("ERROR:"):
            rest = line[len("ERROR:"):].strip()
            code = rest.split(":", 1)[0].strip()
            if re.fullmatch(r"[A-Z0-9_]+", code):
                error_code = code
    return error_code, rollback


def apply_deployment(args: argparse.Namespace, plan: Plan, node_binary: NodeBinary | None) -> dict:
    info = probe_remote(args, plan)
    probe = validate_probe(info, args, plan, node_binary)

    version = plan.version
    runtime_mode = probe["runtime_mode"]
    root_path = probe["root_path"]
    state = probe["state"]
    root_created = probe["root_preexisted"] == 0
    nonce = secrets.token_hex(16)
    staging = ""
    if state == "fresh":
        staging = posixpath.join(root_path, f".staging-{version}-{nonce}")
        try:
            upload_staging(args, plan, staging, runtime_mode)
        except SSHTimeoutError:
            cleanup = cleanup_remote(args, plan, version, nonce, staging, root_created)
            raise DeployError(
                "SSH_TIMEOUT",
                f"coordinator upload timed out; staging cleanup status: {cleanup}",
                "unknown",
            )
        except SSHFailureError:
            cleanup = cleanup_remote(args, plan, version, nonce, staging, root_created)
            raise DeployError(
                "SSH_FAILED",
                f"coordinator upload failed; staging cleanup status: {cleanup}",
                "unknown",
            )
        except DeployError as exc:
            cleanup = cleanup_remote(args, plan, version, nonce, staging, root_created)
            rollback = "complete" if cleanup in (
                "absent", "nothing", "staging-removed", "removed-empty-root"
            ) else "unknown"
            raise DeployError(
                exc.code,
                f"{exc.message}; staging cleanup status: {cleanup}",
                rollback,
            ) from exc

    manifest_pairs = [
        f"{item['name']}={item['sha256']}"
        for item in plan.files
        if item["upload"]
    ]
    helper_sha = next(item["sha256"] for item in plan.files if item["name"] == HELPER_NAME)
    install_args = [
        "install",
        version,
        args.bin_dir,
        runtime_mode,
        probe["node_path"],
        "1" if args.cron else "0",
        nonce,
        staging,
        str(probe["root_preexisted"]),
        helper_sha,
    ] + manifest_pairs
    command = remote_bash(install_args)
    try:
        result = run_ssh(
            args.host,
            command,
            stdin_bytes=plan.install_script,
            timeout=FINALIZE_TIMEOUT,
        )
    except SSHTimeoutError:
        cleanup = cleanup_remote(args, plan, version, nonce, staging, root_created)
        raise DeployError(
            "SSH_TIMEOUT",
            f"remote installer timed out and outcome is unknown; staging cleanup status: {cleanup}",
            "unknown",
        )
    except SSHFailureError:
        cleanup = cleanup_remote(args, plan, version, nonce, staging, root_created)
        raise DeployError(
            "SSH_FAILED",
            f"remote installer failed and outcome is unknown; staging cleanup status: {cleanup}",
            "unknown",
        )

    stdout = decode(result.stdout)
    stderr = decode(result.stderr)
    if result.returncode == 0:
        parsed = parse_install_stdout(stdout)
        if (
            parsed.get("STATUS") not in ("installed", "idempotent")
            or parsed.get("VERSION") != version
            or parsed.get("HEALTH") != "ok"
        ):
            cleanup = cleanup_remote(args, plan, version, nonce, staging, root_created)
            raise DeployError(
                "REMOTE_RESPONSE_INVALID",
                f"remote installer returned an unusable result; outcome is unknown; staging cleanup status: {cleanup}",
                "unknown",
            )
        return {
            "apply": True,
            "cron": bool(args.cron),
            "cron_result": parsed.get("CRON", "none"),
            "files": public_files(plan),
            "health": "ok",
            "mode": "apply",
            "pid": parsed.get("PID", ""),
            "root": f"~/{ROOT_DIRNAME}",
            "runtime": runtime_plan(node_binary),
            "status": parsed.get("STATUS", "installed"),
            "uploads": plan.uploads,
            "version": version,
        }

    combined = stdout + "\n" + stderr
    error_code, rollback_marker = parse_remote_failure(combined)
    if rollback_marker is not None and error_code in REMOTE_ERROR_MESSAGES:
        raise DeployError(
            error_code,
            REMOTE_ERROR_MESSAGES[error_code],
            rollback_marker,
        )
    cleanup = cleanup_remote(args, plan, version, nonce, staging, root_created)
    raise DeployError(
        "REMOTE_FAILED",
        f"remote installer failed with an unknown outcome; staging cleanup status: {cleanup}",
        "unknown",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = SafeArgumentParser(
        description=(
            "Preview or install the optional SSH Tool coordinator for a non-root "
            "Linux SSH account. Preview is the default and makes no network connections."
        ),
        allow_abbrev=False,
    )
    parser.add_argument("--host", required=True, help="SSH alias of the target Linux account")
    parser.add_argument("--bin-dir", default=".local/bin", help="safe HOME-relative directory on non-interactive PATH")
    parser.add_argument("--node-binary", default=None, help="local target-Linux Node executable to upload")
    parser.add_argument("--cron", action="store_true", help="install or deduplicate the per-minute user crontab watchdog")
    parser.add_argument("--apply", action="store_true", help="perform the installation (default is preview only)")
    return parser


def main(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        args.host = validate_host(args.host)
        args.bin_dir = validate_bin_dir(args.bin_dir)
        node_binary = validate_node_binary(args.node_binary) if args.node_binary else None
    except ValueError as exc:
        parser.fixed_error(str(exc))

    try:
        plan = load_plan(args, node_binary)
        if not args.apply:
            preview = build_preview(args, plan, node_binary)
            sys.stdout.write(json.dumps(preview, indent=2, sort_keys=True) + "\n")
            return 0
        result = apply_deployment(args, plan, node_binary)
        sys.stdout.write(json.dumps(result, indent=2, sort_keys=True) + "\n")
        return 0
    except DeployError as exc:
        sys.stderr.write(f"ERROR: {exc.code}: {exc.message}; rollback={exc.rollback}\n")
        return 1
    except KeyboardInterrupt:
        sys.stderr.write("ERROR: INTERRUPTED: operation interrupted; rollback=unknown\n")
        return 130
    except Exception:
        sys.stderr.write("ERROR: INTERNAL_ERROR: unexpected local failure; rollback=unknown\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
