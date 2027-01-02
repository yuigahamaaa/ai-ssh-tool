#!/usr/bin/env python3
"""Offline tests for the coordinator deployment scripts.

The tests use a local fake ssh executable that runs remote commands against a
disposable HOME directory. No real SSH connection, network service, or shared
account is used. Fixture cleanup only uses verified control commands or
subprocess objects owned by the fixture; it never scans or signals host PIDs.
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import secrets
import shutil
import stat
import string
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DEPLOY = REPO / "scripts" / "coordinator" / "deploy.py"
HELPER_NAME = "ssh-tool-coordinator-helper"
CRON_LINE = '* * * * * "$HOME/.ssh-tool-coordinator/current/control" ensure >/dev/null 2>&1'
CRON_BEGIN = "# ssh-tool-coordinator: begin"
CRON_END = "# ssh-tool-coordinator: end"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def elf_header(machine: int, ei_class: int = 2, ei_data: int = 1) -> bytes:
    data = bytearray(64)
    data[0:4] = b"\x7fELF"
    data[4] = ei_class
    data[5] = ei_data
    data[6] = 1
    order = "little" if ei_data == 1 else "big"
    data[18:20] = machine.to_bytes(2, order)
    return bytes(data)


def tree_snapshot(root: Path) -> dict:
    snapshot = {}
    if not root.exists() and not root.is_symlink():
        return snapshot
    for path in sorted(root.rglob("*")):
        rel = str(path.relative_to(root))
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        mode = stat.S_IMODE(info.st_mode)
        if stat.S_ISLNK(info.st_mode):
            snapshot[rel] = ("link", os.readlink(path), mode)
        elif stat.S_ISDIR(info.st_mode):
            snapshot[rel] = ("dir", mode)
        elif stat.S_ISREG(info.st_mode):
            snapshot[rel] = ("file", mode, sha256_file(path), info.st_mtime_ns)
        else:
            snapshot[rel] = ("other", mode)
    return snapshot


def content_snapshot(root: Path) -> dict:
    snapshot = {}
    for rel, entry in tree_snapshot(root).items():
        if entry[0] == "file":
            snapshot[rel] = (entry[0], entry[1], entry[2])
        else:
            snapshot[rel] = entry
    return snapshot


def make_short_home() -> Path:
    base = Path(tempfile.gettempdir())
    limit = 107 if sys.platform.startswith("linux") else 103
    suffix = "/.ssh-tool-coordinator/run/.c-12345678"
    budget = limit - len(suffix)
    if len(str(base)) + 1 + 9 <= budget:
        path = Path(tempfile.mkdtemp(prefix="c", dir=str(base)))
        path.chmod(0o700)
        return path
    max_name = max(1, budget - len(str(base)) - 1)
    alphabet = string.ascii_lowercase + string.digits
    for _ in range(500):
        name = "".join(secrets.choice(alphabet) for _ in range(min(max_name, 8)))
        candidate = base / name
        try:
            os.mkdir(candidate, 0o700)
            candidate.chmod(0o700)
            return candidate
        except FileExistsError:
            continue
    raise RuntimeError("could not allocate a short temporary HOME")


class FakeRemote:
    """Disposable remote HOME plus a fake ssh executable."""

    def __init__(self, create_bin_dir: bool = False) -> None:
        self.home = make_short_home()
        self.bin_dir = self.home / ".local" / "bin"
        if create_bin_dir:
            self.bin_dir.mkdir(parents=True, mode=0o700)
        self.shim_dir = self.home / "shims"
        self.shim_dir.mkdir(mode=0o700)
        self.ssh_dir = self.home / "sshbin"
        self.ssh_dir.mkdir(mode=0o700)
        self.log = self.home / "ssh.log"
        self.cron_store = self.home / ".fake-crontab"
        self.foreign_processes = []
        self.cleanup_retained = False
        self.host_node = shutil.which("node")
        if self.host_node:
            node_link = self.shim_dir / "node"
            node_link.symlink_to(os.path.realpath(self.host_node))
        self._write_shims()
        self._write_fake_ssh()

    def _write_executable(self, path: Path, text: str) -> None:
        path.write_text(text, encoding="utf-8")
        path.chmod(0o700)

    def _write_shims(self) -> None:
        default_arch = platform.machine()
        self._write_executable(
            self.shim_dir / "uname",
            "#!/bin/sh\n"
            "case \"${1:-}\" in\n"
            "  -s) printf '%s\\n' \"${FAKE_TARGET_OS:-Linux}\" ;;\n"
            "  -m) if [ -n \"${FAKE_TARGET_ARCH:-}\" ]; then printf '%s\\n' \"$FAKE_TARGET_ARCH\"; "
            f"else printf '%s\\n' '{default_arch}'; fi ;;\n"
            "  *) exec /usr/bin/uname \"$@\" ;;\n"
            "esac\n",
        )
        self._write_executable(
            self.shim_dir / "id",
            "#!/bin/sh\n"
            "if [ \"${1:-}\" = \"-u\" ] && [ -n \"${FAKE_TARGET_UID:-}\" ]; then\n"
            "  printf '%s\\n' \"$FAKE_TARGET_UID\"\n"
            "  exit 0\n"
            "fi\n"
            "exec /usr/bin/id \"$@\"\n",
        )
        self._write_executable(
            self.shim_dir / "crontab",
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            "store=\"$HOME/.fake-crontab\"\n"
            "mode=\"${FAKE_CRONTAB_MODE:-}\"\n"
            "cmd=\"${1:-}\"\n"
            "case \"$cmd\" in\n"
            "  -l)\n"
            "    if [ \"$mode\" = deny ]; then printf 'permission denied\\n' >&2; exit 1; fi\n"
            "    if [ \"$mode\" = nonempty-fail ]; then "
            "printf '# existing unrelated\\n'; printf 'no crontab for user\\n' >&2; exit 1; fi\n"
            "    if [ -f \"$store\" ]; then cat \"$store\"; "
            "else printf 'no crontab for user\\n' >&2; exit 1; fi ;;\n"
            "  -)\n"
            "    if [ \"$mode\" = concurrent-write ]; then "
            "cat > \"$store\"; printf '# concurrent external edit\\n' >> \"$store\"; exit 0; fi\n"
            "    if [ \"$mode\" = concurrent-fail ]; then "
            "cat >/dev/null; printf '# concurrent external edit\\n' >> \"$store\"; "
            "printf 'write failed\\n' >&2; exit 1; fi\n"
            "    if [ \"${FAKE_CRONTAB_FAIL_WRITE:-0}\" = 1 ]; then "
            "printf 'write failed\\n' >&2; exit 1; fi\n"
            "    cat > \"$store\" ;;\n"
            "  -r)\n"
            "    printf 'refusing blanket removal\\n' >&2; exit 1 ;;\n"
            "  '')\n"
            "    printf 'usage\\n' >&2; exit 2 ;;\n"
            "  *)\n"
            "    if [ ! -f \"$cmd\" ]; then printf 'missing file\\n' >&2; exit 1; fi\n"
            "    if [ \"${FAKE_CRONTAB_FAIL_WRITE:-0}\" = 1 ]; then "
            "printf 'write failed\\n' >&2; exit 1; fi\n"
            "    cp \"$cmd\" \"$store\" ;;\n"
            "esac\n",
        )

    def _write_fake_ssh(self) -> None:
        script = f"""#!{sys.executable}
import json
import os
import shlex
import subprocess
import sys
import time

args = sys.argv[1:]
options = {{}}
while args:
    item = args[0]
    if item == "-o":
        if len(args) < 3:
            sys.stderr.write("fake ssh: missing option value\\n")
            sys.exit(255)
        key, value = args[1].split("=", 1)
        options.setdefault(key, []).append(value)
        args = args[2:]
    elif item.startswith("-"):
        args = args[1:]
    else:
        break
host = args[0] if args else ""
command = " ".join(args[1:]) if len(args) > 1 else ""

log_path = os.environ.get("FAKE_SSH_LOG")
if log_path:
    with open(log_path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps({{"host": host, "command": command, "options": options}}, sort_keys=True) + "\\n")

banner = os.environ.get("FAKE_SSH_BANNER", "")
if banner:
    sys.stdout.write(banner + "\\n")
    sys.stdout.flush()
    sys.stderr.write(banner + "\\n")
    sys.stderr.flush()

violations = []
if options.get("StrictHostKeyChecking") != ["yes"]:
    violations.append("StrictHostKeyChecking")
if options.get("BatchMode") != ["yes"]:
    violations.append("BatchMode")
allowed = os.environ.get("FAKE_SSH_ALLOWED_HOST")
if allowed and host != allowed:
    violations.append("host")
if "StrictHostKeyChecking=no" in " ".join(sys.argv[1:]):
    violations.append("strict-host-key-off")
if violations:
    sys.stderr.write("fake ssh refused unsafe invocation: " + ",".join(violations) + "\\n")
    sys.exit(255)

home = os.environ["FAKE_SSH_HOME"]
remote_path = os.environ.get("FAKE_SSH_REMOTE_PATH", "/usr/bin:/bin")
env = os.environ.copy()
env["HOME"] = home
env["FAKE_TARGET_OS"] = env.get("FAKE_TARGET_OS", "Linux")
env["PATH"] = os.path.join(home, ".local", "bin") + os.pathsep + os.path.join(home, "shims") + os.pathsep + remote_path

hang_on = os.environ.get("FAKE_SSH_HANG_ON", "")
if hang_on and hang_on in command:
    time.sleep(60)
    sys.exit(124)

fail_on = os.environ.get("FAKE_SSH_FAIL_ON", "")
if fail_on and fail_on in command:
    sys.stderr.write("fake ssh injected failure\\n")
    sys.exit(25)

race_on = os.environ.get("FAKE_SSH_RACE_ON", "")
if race_on and race_on in command:
    root = os.path.join(home, ".ssh-tool-coordinator")
    os.makedirs(root, exist_ok=True)
    race_mode = os.environ.get("FAKE_SSH_RACE_MODE", "artifacts")
    os.makedirs(os.path.join(root, "data"), exist_ok=True)
    with open(os.path.join(root, "data", "state.db"), "wb") as handle:
        handle.write(b"concurrent-state")
    with open(os.path.join(root, "concurrent.txt"), "w", encoding="utf-8") as handle:
        handle.write("concurrent\\n")
    current = os.path.join(root, "current")
    if not os.path.lexists(current):
        os.symlink("releases/concurrent-other", current)
    if race_mode == "lock":
        with open(os.path.join(root, "install.lock"), "w", encoding="utf-8") as handle:
            handle.write("held-by-concurrent-install\\n")
    sys.stderr.write("fake ssh injected unknown failure\\n")
    sys.exit(25)

corrupt = os.environ.get("FAKE_SSH_CORRUPT", "")
if corrupt and "cat > " in command:
    tail = command.split("cat > ", 1)[1].strip()
    try:
        parts = shlex.split(tail)
    except ValueError:
        parts = [tail]
    target = parts[0] if parts else ""
    if os.path.basename(target) == corrupt:
        data = sys.stdin.buffer.read() + b"tampered"
        proc = subprocess.run(
            ["/bin/bash", "-c", command],
            input=data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            cwd=home,
        )
        sys.stdout.buffer.write(proc.stdout)
        sys.stderr.buffer.write(proc.stderr)
        sys.exit(proc.returncode)

os.chdir(home)
os.execve("/bin/bash", ["bash", "-c", command], env)
"""
        self._write_executable(self.ssh_dir / "ssh", script)

    def deploy_env(self, extra=None) -> dict:
        env = os.environ.copy()
        env["PATH"] = str(self.ssh_dir) + os.pathsep + env.get("PATH", "/usr/bin:/bin")
        env["FAKE_SSH_HOME"] = str(self.home)
        env["FAKE_SSH_LOG"] = str(self.log)
        env["FAKE_SSH_ALLOWED_HOST"] = "shared-host"
        env["FAKE_SSH_REMOTE_PATH"] = os.environ.get("PATH", "/usr/bin:/bin")
        env.setdefault("FAKE_TARGET_OS", "Linux")
        if extra:
            env.update(extra)
        return env

    def remote_env(self, extra=None) -> dict:
        env = os.environ.copy()
        env["HOME"] = str(self.home)
        remote_path = os.environ.get("PATH", "/usr/bin:/bin")
        env["PATH"] = os.pathsep.join([
            str(self.home / ".local" / "bin"),
            str(self.shim_dir),
            remote_path,
        ])
        if extra:
            env.update(extra)
        return env

    def run_deploy(self, args, extra_env=None, timeout=90):
        return subprocess.run(
            [sys.executable, "-B", str(DEPLOY), *args],
            cwd=str(REPO),
            env=self.deploy_env(extra_env),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
        )

    def run_control(self, args, extra_env=None, timeout=30):
        control = self.home / ".ssh-tool-coordinator" / "current" / "control"
        return subprocess.run(
            [str(control), *args],
            cwd=str(self.home),
            env=self.remote_env(extra_env),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
        )

    def set_cron(self, text: str) -> None:
        self.cron_store.write_text(text, encoding="utf-8")

    def cron_text(self) -> str:
        if not self.cron_store.exists():
            return ""
        return self.cron_store.read_text(encoding="utf-8")

    def log_entries(self) -> list:
        if not self.log.exists():
            return []
        entries = []
        for line in self.log.read_text(encoding="utf-8").splitlines():
            if line.strip():
                entries.append(json.loads(line))
        return entries

    def cleanup(self) -> None:
        for proc in self.foreign_processes:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
        self.foreign_processes = []
        root = self.home / ".ssh-tool-coordinator"
        control = root / "current" / "control"
        safe_to_remove = True
        if control.exists():
            result = self.run_control(["disable"])
            if result.returncode != 0:
                safe_to_remove = False
        elif root.exists():
            for marker in (
                root / "run" / "main.sock",
                root / "run" / "priv.sock",
                root / "run" / "service.pid",
                root / "install.lock",
            ):
                if marker.exists() or marker.is_symlink():
                    safe_to_remove = False
                    break
        if safe_to_remove:
            shutil.rmtree(self.home, ignore_errors=True)
        else:
            self.cleanup_retained = True
            sys.stderr.write(
                "warning: fixture cleanup retained files because service ownership could not be verified\n"
            )


class DeployTests(unittest.TestCase):
    def test_preview_no_network_no_writes_and_redaction(self) -> None:
        remote = FakeRemote()
        try:
            before = tree_snapshot(remote.home)
            result = remote.run_deploy(["--host", "shared-host", "--bin-dir", ".local/bin", "--cron"])
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual(data["mode"], "preview")
            self.assertEqual(data["status"], "preview")
            self.assertFalse(data["apply"])
            self.assertTrue(data["cron"])
            self.assertEqual(data["cron_schedule"], "* * * * *")
            self.assertRegex(data["version"], r"^[0-9a-f]{12}$")
            self.assertEqual(data["runtime"]["mode"], "target-node")
            self.assertIn("BatchMode=yes", data["ssh_options"])
            self.assertIn("StrictHostKeyChecking=yes", data["ssh_options"])
            for omitted in ("host", "bin_dir", "helper_path"):
                self.assertNotIn(omitted, data)
            self.assertNotIn("shared-host", result.stdout)
            self.assertNotIn(".local/bin", result.stdout)
            names = {item["name"] for item in data["files"]}
            for required in (
                "client.js",
                "protocol.js",
                "remote-helper.js",
                "server-main.js",
                "server.js",
                "store.js",
                "workspace.js",
                "package.json",
                "control",
                HELPER_NAME,
            ):
                self.assertIn(required, names)
            self.assertEqual(
                set(data["uploads"]),
                {
                    "client.js",
                    "protocol.js",
                    "remote-helper.js",
                    "server-main.js",
                    "server.js",
                    "store.js",
                    "workspace.js",
                    "package.json",
                    "control",
                },
            )
            self.assertNotIn(HELPER_NAME, data["uploads"])
            self.assertFalse(remote.log.exists())
            self.assertEqual(tree_snapshot(remote.home), before)

            node_path = remote.home / "node-elf"
            node_path.write_bytes(elf_header(183))
            node_path.chmod(0o755)
            before = tree_snapshot(remote.home)
            result = remote.run_deploy(["--host=shared-host", "--node-binary", str(node_path)])
            self.assertEqual(result.returncode, 0, result.stderr)
            bundled = json.loads(result.stdout)
            self.assertEqual(bundled["runtime"]["mode"], "bundled")
            self.assertEqual(bundled["runtime"]["arch"], "aarch64")
            self.assertIn("bin/node", bundled["uploads"])
            self.assertIn(HELPER_NAME, {item["name"] for item in bundled["files"]})
            self.assertNotIn(HELPER_NAME, bundled["uploads"])
            self.assertNotIn(str(node_path), result.stdout)
            self.assertFalse(remote.log.exists())
            self.assertEqual(tree_snapshot(remote.home), before)
        finally:
            remote.cleanup()

    def test_argument_validation_abbreviation_and_redaction(self) -> None:
        remote = FakeRemote()
        try:
            text_file = remote.home / "not-elf"
            text_file.write_text("plain text\n", encoding="utf-8")
            macho_file = remote.home / "macho"
            macho_file.write_bytes(b"\xcf\xfa\xed\xfe" + b"\x00" * 60)
            elf32_file = remote.home / "elf32"
            elf32_file.write_bytes(elf_header(183, ei_class=1))
            elf_wrong_machine = remote.home / "elf-machine"
            elf_wrong_machine.write_bytes(elf_header(3))
            directory = remote.home / "a-directory"
            directory.mkdir(mode=0o700)
            cases = [
                ([], None),
                (["--host=shared-host", "--unknown-option"], "--unknown-option"),
                (["--host=shared-host", "--app"], "--app"),
                (["--app"], "--app"),
                (["--host=-oProxyCommand=hidden-value"], "hidden-value"),
                (["--host", "bad host"], "bad host"),
                (["--host=host;hidden-value"], "hidden-value"),
                (["--host=shared-host", "--bin-dir=/absolute/hidden-bin"], "hidden-bin"),
                (["--host=shared-host", "--bin-dir=../hidden-escape"], "hidden-escape"),
                (["--host=shared-host", "--bin-dir=."], None),
                (["--host=shared-host", "--bin-dir=bad hidden"], "bad hidden"),
                (["--host=shared-host", "--bin-dir=a//b"], None),
                (["--host=shared-host", "--bin-dir=a/../bin"], None),
                (["--host=shared-host", "--bin-dir=a/-bin"], None),
                (["--host=shared-host", "--bin-dir=~/.local/bin"], None),
                (["--host=shared-host", "--bin-dir="], None),
                (["--host=shared-host", "--node-binary=relative/hidden-node"], "hidden-node"),
                (["--host=shared-host", "--node-binary", str(remote.home / "hidden-missing-node")], "hidden-missing-node"),
                (["--host=shared-host", "--node-binary", str(directory)], "a-directory"),
                (["--host=shared-host", "--node-binary", str(text_file)], "not-elf"),
                (["--host=shared-host", "--node-binary", str(macho_file)], "macho"),
                (["--host=shared-host", "--node-binary", str(elf32_file)], "elf32"),
                (["--host=shared-host", "--node-binary", str(elf_wrong_machine)], "elf-machine"),
            ]
            for args, forbidden in cases:
                result = remote.run_deploy(args)
                self.assertNotEqual(result.returncode, 0, f"unexpected success for {args!r}")
                self.assertNotIn("Traceback", result.stderr)
                output = result.stdout + result.stderr
                if forbidden:
                    self.assertNotIn(forbidden, output, f"raw value leaked for {args!r}")
                self.assertNotIn(str(remote.home), output)
            self.assertFalse(remote.log.exists())
        finally:
            remote.cleanup()

    def test_custom_bin_dir_matches_preview_and_remote_install(self) -> None:
        remote = FakeRemote()
        try:
            relative = "tools@local/node++/v..next"
            target = remote.home / relative
            target.mkdir(parents=True)
            args = ["--host", "shared-host", "--bin-dir", relative]
            preview = remote.run_deploy(args)
            self.assertEqual(preview.returncode, 0, preview.stderr)
            self.assertFalse(remote.log.exists())
            result = remote.run_deploy(
                [*args, "--apply"],
                extra_env={"FAKE_SSH_REMOTE_PATH": str(target) + os.pathsep + os.environ["PATH"]},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue((target / HELPER_NAME).is_symlink())
            self.assertNotIn(relative, preview.stdout + result.stdout)
        finally:
            remote.cleanup()

    def test_fresh_install_permissions_privacy_and_idempotent(self) -> None:
        remote = FakeRemote()
        try:
            remote.set_cron('MAILTO=""\n15 2 * * * /bin/echo keep-one\n')
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"]
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual(data["mode"], "apply")
            self.assertEqual(data["status"], "installed")
            self.assertEqual(data["health"], "ok")
            self.assertEqual(data["cron_result"], "updated")
            self.assertNotIn("host", data)
            self.assertNotIn("bin_dir", data)
            self.assertNotIn("helper_path", data)
            self.assertNotIn("shared-host", result.stdout)
            self.assertNotIn(".local/bin", result.stdout)
            self.assertNotIn(str(remote.home), result.stdout + result.stderr)
            version = data["version"]
            self.assertRegex(version, r"^[0-9a-f]{12}$")
            root = remote.home / ".ssh-tool-coordinator"

            self.assertTrue(root.is_dir())
            self.assertEqual(stat.S_IMODE(root.stat().st_mode), 0o700)
            entries = remote.log_entries()
            self.assertGreater(len(entries), 0)
            self.assertFalse(root.joinpath("install.lock").exists())
            uploads = []
            for entry in entries:
                self.assertEqual(entry["options"].get("BatchMode"), ["yes"])
                self.assertEqual(entry["options"].get("StrictHostKeyChecking"), ["yes"])
                if "cat > " in entry["command"]:
                    uploads.append(entry["command"])
            self.assertEqual(len(uploads), 9)
            for command in uploads:
                self.assertNotIn("observer-main", command)
                self.assertNotIn(HELPER_NAME, command)

            release = root / "releases" / version
            self.assertTrue(release.is_dir())
            self.assertEqual(stat.S_IMODE(release.stat().st_mode), 0o700)
            self.assertTrue((root / "current").is_symlink())
            self.assertEqual(os.path.realpath(root / "current"), os.path.realpath(release))
            expected_names = {
                "client.js",
                "protocol.js",
                "remote-helper.js",
                "server-main.js",
                "server.js",
                "store.js",
                "workspace.js",
                "package.json",
                "control",
                HELPER_NAME,
            }
            self.assertEqual({path.name for path in release.iterdir()}, expected_names)
            for name in (
                "client.js",
                "protocol.js",
                "remote-helper.js",
                "server-main.js",
                "server.js",
                "store.js",
                "workspace.js",
            ):
                self.assertEqual(sha256_file(release / name), sha256_file(REPO / "dist" / "coordinator" / name))
                self.assertEqual(stat.S_IMODE((release / name).stat().st_mode), 0o600)
            self.assertEqual(
                json.loads((release / "package.json").read_text(encoding="utf-8")),
                {"type": "module", "private": True},
            )
            self.assertEqual(stat.S_IMODE((release / "package.json").stat().st_mode), 0o600)
            control_text = (release / "control").read_text(encoding="utf-8")
            self.assertIn(f'COORDINATOR_VERSION="{version}"', control_text)
            self.assertEqual(stat.S_IMODE((release / "control").stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE((release / HELPER_NAME).stat().st_mode), 0o700)
            self.assertIn("control", (release / HELPER_NAME).read_text(encoding="utf-8"))
            self.assertNotIn("observer", {path.name for path in release.iterdir()})

            self.assertTrue((root / "run").is_dir())
            self.assertEqual(stat.S_IMODE((root / "run").stat().st_mode), 0o700)
            self.assertTrue((root / "data").is_dir())
            self.assertEqual(stat.S_IMODE((root / "data").stat().st_mode), 0o700)
            self.assertTrue((root / "data" / "state.db").is_file())
            self.assertEqual(stat.S_IMODE((root / "data" / "state.db").stat().st_mode), 0o600)
            self.assertTrue((root / "enabled").is_file())
            self.assertEqual(stat.S_IMODE((root / "enabled").stat().st_mode), 0o600)
            self.assertTrue((root / "run" / "main.sock").exists())

            link = remote.home / ".local" / "bin" / HELPER_NAME
            self.assertTrue(link.is_symlink())
            self.assertEqual(os.path.realpath(link), os.path.realpath(release / HELPER_NAME))
            self.assertEqual(stat.S_IMODE(remote.bin_dir.stat().st_mode), 0o700)

            status = remote.run_control(["status"])
            self.assertEqual(status.returncode, 0, status.stderr)
            match = re.fullmatch(r"healthy pid=(\d+) version=([0-9a-f]+)\n", status.stdout)
            self.assertIsNotNone(match, status.stdout)
            pid = int(match.group(1))
            self.assertEqual(match.group(2), version)
            health = remote.run_control(["health"])
            self.assertEqual(health.returncode, 0, health.stderr)
            health_data = json.loads(health.stdout)
            self.assertTrue(health_data["ok"])
            self.assertEqual(health_data["data"]["version"], version)

            helper_lookup = subprocess.run(
                ["/bin/bash", "-c", f"command -v {HELPER_NAME}"],
                cwd=str(remote.home),
                env=remote.remote_env(),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=10,
            )
            self.assertEqual(helper_lookup.returncode, 0, helper_lookup.stderr)
            self.assertEqual(helper_lookup.stdout.strip(), str(link))
            helper_health = subprocess.run(
                [str(link)],
                input='{"action":"health","protocolVersion":1}\n',
                cwd=str(remote.home),
                env=remote.remote_env(),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=10,
            )
            self.assertEqual(helper_health.returncode, 0, helper_health.stderr)
            helper_data = json.loads(helper_health.stdout)
            self.assertTrue(helper_data["ok"])
            self.assertEqual(helper_data["data"]["version"], version)

            cron_lines = remote.cron_text().splitlines()
            self.assertEqual(cron_lines[0], 'MAILTO=""')
            self.assertEqual(cron_lines[1], "15 2 * * * /bin/echo keep-one")
            self.assertEqual(cron_lines.count(CRON_BEGIN), 1)
            self.assertEqual(cron_lines.count(CRON_END), 1)
            self.assertEqual(cron_lines.count(CRON_LINE), 1)
            self.assertEqual(cron_lines[-3:], [CRON_BEGIN, CRON_LINE, CRON_END])

            release_before = tree_snapshot(root / "releases")
            cron_before = remote.cron_text()
            link_before = os.readlink(link)
            log_before = len(remote.log_entries())

            second = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"]
            )
            self.assertEqual(second.returncode, 0, second.stderr)
            second_data = json.loads(second.stdout)
            self.assertEqual(second_data["status"], "idempotent")
            self.assertEqual(second_data["health"], "ok")
            self.assertEqual(second_data["version"], version)
            self.assertEqual(int(second_data["pid"]), pid)
            self.assertEqual(tree_snapshot(root / "releases"), release_before)
            self.assertEqual(remote.cron_text(), cron_before)
            self.assertEqual(os.readlink(link), link_before)
            new_entries = remote.log_entries()[log_before:]
            self.assertFalse(any("cat > " in entry["command"] for entry in new_entries))

            third = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"]
            )
            self.assertEqual(third.returncode, 0, third.stderr)
            self.assertEqual(remote.cron_text(), cron_before)

            lock = root / "install.lock"
            lock.write_text("held-by-test\n", encoding="utf-8")
            release_before_busy = tree_snapshot(root / "releases")
            top_before_busy = sorted(path.name for path in root.iterdir())
            busy = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"]
            )
            self.assertNotEqual(busy.returncode, 0)
            self.assertIn("INSTALL_BUSY", busy.stderr)
            self.assertEqual(lock.read_text(encoding="utf-8"), "held-by-test\n")
            self.assertEqual(sorted(path.name for path in root.iterdir()), top_before_busy)
            self.assertEqual(tree_snapshot(root / "releases"), release_before_busy)
            self.assertNotIn(str(remote.home), busy.stderr)
        finally:
            remote.cleanup()

    def test_cron_deduplicates_and_preserves_entries(self) -> None:
        remote = FakeRemote()
        try:
            seeded = "\n".join([
                'MAILTO=""',
                "# user comment",
                "15 2 * * * /bin/echo keep-one",
                "",
                CRON_BEGIN,
                "* * * * * /bin/echo old-one",
                CRON_END,
                "30 4 * * * /bin/echo keep-two",
                CRON_BEGIN,
                "* * * * * /bin/echo old-two",
                CRON_END,
            ]) + "\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"]
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual(data["cron_result"], "updated")
            expected = "\n".join([
                'MAILTO=""',
                "# user comment",
                "15 2 * * * /bin/echo keep-one",
                "",
                "30 4 * * * /bin/echo keep-two",
                CRON_BEGIN,
                CRON_LINE,
                CRON_END,
            ]) + "\n"
            self.assertEqual(remote.cron_text(), expected)
            second = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"]
            )
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(json.loads(second.stdout)["cron_result"], "unchanged")
            self.assertEqual(remote.cron_text(), expected)
            third = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"]
            )
            self.assertEqual(third.returncode, 0, third.stderr)
            self.assertEqual(remote.cron_text(), expected)

            empty_remote = FakeRemote()
            try:
                self.assertEqual(empty_remote.cron_text(), "")
                fresh = empty_remote.run_deploy(
                    ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"]
                )
                self.assertEqual(fresh.returncode, 0, fresh.stderr)
                self.assertEqual(
                    empty_remote.cron_text(),
                    "\n".join([CRON_BEGIN, CRON_LINE, CRON_END]) + "\n",
                )
            finally:
                empty_remote.cleanup()
        finally:
            remote.cleanup()

    def test_cron_rejections_and_concurrent_edit(self) -> None:
        remote = FakeRemote()
        try:
            seeded = "0 1 * * * /bin/echo keep\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_CRONTAB_MODE": "deny"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CRON_FAILED", result.stderr)
            self.assertIn("rollback=complete", result.stderr)
            self.assertNotIn("permission denied", result.stderr.lower())
            self.assertEqual(remote.cron_text(), seeded)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            seeded = "0 1 * * * /bin/echo keep\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_CRONTAB_MODE": "nonempty-fail"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CRON_FAILED", result.stderr)
            self.assertIn("rollback=complete", result.stderr)
            self.assertNotIn("existing unrelated", result.stderr)
            self.assertEqual(remote.cron_text(), seeded)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            seeded = "0 1 * * * /bin/echo keep\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_CRONTAB_MODE": "concurrent-write"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CRON_CONFLICT", result.stderr)
            self.assertIn("rollback=partial", result.stderr)
            self.assertIn("# concurrent external edit", remote.cron_text())
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            seeded = "0 1 * * * /bin/echo keep\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_CRONTAB_MODE": "concurrent-fail"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CRON_CONFLICT", result.stderr)
            self.assertIn("rollback=partial", result.stderr)
            self.assertIn("# concurrent external edit", remote.cron_text())
            self.assertIn(seeded.strip(), remote.cron_text())
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
        finally:
            remote.cleanup()

    def test_conflicts_refuse_takeover(self) -> None:
        remote = FakeRemote()
        try:
            root = remote.home / ".ssh-tool-coordinator"
            (root / "releases" / "prior").mkdir(parents=True, mode=0o700)
            (root / "releases" / "prior" / "server-main.js").write_text("old\n", encoding="utf-8")
            (root / "current").symlink_to("releases/prior")
            before = tree_snapshot(root)
            result = remote.run_deploy(["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CONFLICT", result.stderr)
            self.assertEqual(tree_snapshot(root), before)
            self.assertFalse((remote.home / ".local" / "bin" / HELPER_NAME).exists())
            self.assertFalse(any("cat > " in entry["command"] for entry in remote.log_entries()))
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            root = remote.home / ".ssh-tool-coordinator"
            root.mkdir(mode=0o700)
            (root / "foreign.txt").write_text("keep\n", encoding="utf-8")
            before = tree_snapshot(root)
            result = remote.run_deploy(["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CONFLICT", result.stderr)
            self.assertEqual(tree_snapshot(root), before)
        finally:
            remote.cleanup()

        remote = FakeRemote(create_bin_dir=True)
        try:
            foreign = remote.bin_dir / HELPER_NAME
            foreign.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
            before = content_snapshot(remote.bin_dir)
            result = remote.run_deploy(["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CONFLICT", result.stderr)
            self.assertEqual(content_snapshot(remote.bin_dir), before)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            real = remote.home / "real-root"
            real.mkdir(mode=0o700)
            (real / "marker").write_text("keep\n", encoding="utf-8")
            (remote.home / ".ssh-tool-coordinator").symlink_to(real)
            before = tree_snapshot(real)
            result = remote.run_deploy(["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CONFLICT", result.stderr)
            self.assertEqual(tree_snapshot(real), before)
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            preview = remote.run_deploy(["--host", "shared-host", "--bin-dir", ".local/bin"])
            version = json.loads(preview.stdout)["version"]
            root = remote.home / ".ssh-tool-coordinator"
            release = root / "releases" / version
            release.mkdir(parents=True, mode=0o700)
            (release / "client.js").write_text("wrong content\n", encoding="utf-8")
            (root / "current").symlink_to(f"releases/{version}")
            before = content_snapshot(root)
            result = remote.run_deploy(["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("VERIFY_FAILED", result.stderr)
            self.assertEqual(content_snapshot(root), before)
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            (remote.home / "offpath" / "bin").mkdir(parents=True, mode=0o700)
            result = remote.run_deploy(["--host", "shared-host", "--bin-dir", "offpath/bin", "--apply"])
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("PREFLIGHT_FAILED", result.stderr)
            self.assertIn("PATH", result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
            self.assertFalse(any("cat > " in entry["command"] for entry in remote.log_entries()))
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"],
                extra_env={"FAKE_TARGET_OS": "Darwin"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("PREFLIGHT_FAILED", result.stderr)
            self.assertIn("Linux", result.stderr)
            self.assertNotIn("Darwin", result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"],
                extra_env={"FAKE_TARGET_UID": "0"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("PREFLIGHT_FAILED", result.stderr)
            self.assertIn("root", result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
        finally:
            remote.cleanup()

    def test_fake_banner_not_exposed(self) -> None:
        remote = FakeRemote()
        try:
            banner = "BANNER_SECRET_TEXT"
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"],
                extra_env={"FAKE_SSH_BANNER": banner},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn(banner, result.stdout + result.stderr)
            self.assertEqual(json.loads(result.stdout)["status"], "installed")
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            banner = "BANNER_SECRET_FAILURE"
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"],
                extra_env={
                    "FAKE_SSH_BANNER": banner,
                    "FAKE_SSH_FAIL_ON": " -- probe ",
                },
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("PROBE_FAILED", result.stderr)
            self.assertIn("rollback=not-needed", result.stderr)
            self.assertNotIn(banner, result.stdout + result.stderr)
            self.assertNotIn("fake ssh", result.stdout + result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
        finally:
            remote.cleanup()

    def test_timeout_bounded_and_safe(self) -> None:
        remote = FakeRemote()
        try:
            started = time.monotonic()
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"],
                extra_env={"FAKE_SSH_HANG_ON": " -- probe "},
                timeout=30,
            )
            elapsed = time.monotonic() - started
            self.assertNotEqual(result.returncode, 0)
            self.assertLess(elapsed, 20)
            self.assertIn("SSH_TIMEOUT", result.stderr)
            self.assertIn("rollback=not-needed", result.stderr)
            self.assertNotIn(str(remote.home), result.stdout + result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
        finally:
            remote.cleanup()

    def test_rollback_on_verification_and_cron_failure(self) -> None:
        remote = FakeRemote()
        try:
            seeded = "0 1 * * * /bin/echo keep\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_SSH_CORRUPT": "client.js"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("VERIFY_FAILED", result.stderr)
            self.assertIn("SHA256", result.stderr)
            self.assertIn("rollback=complete", result.stderr)
            self.assertNotIn(str(remote.home), result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
            self.assertFalse((remote.home / ".local" / "bin" / HELPER_NAME).exists())
            self.assertEqual(remote.cron_text(), seeded)
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            seeded = CRON_BEGIN + "\n* * * * * /bin/echo old\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"]
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CRON_FAILED", result.stderr)
            self.assertIn("rollback=complete", result.stderr)
            self.assertNotIn("malformed", result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
            self.assertFalse((remote.home / ".local" / "bin" / HELPER_NAME).exists())
            self.assertEqual(remote.cron_text(), seeded)
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            root = remote.home / ".ssh-tool-coordinator"
            root.mkdir(mode=0o700)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_SSH_CORRUPT": "client.js"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertTrue(root.is_dir())
            self.assertEqual([path.name for path in root.iterdir()], [])
            self.assertFalse((remote.home / ".local" / "bin" / HELPER_NAME).exists())
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            seeded = "0 1 * * * /bin/echo keep\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_SSH_FAIL_ON": " -- install "},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("REMOTE_FAILED", result.stderr)
            self.assertIn("rollback=unknown", result.stderr)
            self.assertNotIn("rollback=complete", result.stderr)
            self.assertNotIn("fake ssh", result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
            self.assertFalse((remote.home / ".local" / "bin" / HELPER_NAME).exists())
            self.assertEqual(remote.cron_text(), seeded)
        finally:
            remote.cleanup()

    @unittest.skipUnless(sys.platform.startswith("linux"), "bundled ELF execution test requires Linux")
    def test_bundled_node_health_failure_rolls_back(self) -> None:
        remote = FakeRemote()
        try:
            true_path = Path("/bin/true")
            elf = true_path.read_bytes()[:20]
            if elf[:4] != b"\x7fELF":
                self.skipTest("/bin/true is not ELF")
            machine = int.from_bytes(elf[18:20], "little")
            if machine != {"x86_64": 62, "amd64": 62, "aarch64": 183, "arm64": 183}.get(platform.machine()):
                self.skipTest("architecture mismatch")
            remote.set_cron("0 1 * * * /bin/echo keep\n")
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply", "--node-binary", str(true_path)]
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("ISOLATED_HEALTH_FAILED", result.stderr)
            self.assertIn("rollback=complete", result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
            self.assertFalse((remote.home / ".local" / "bin" / HELPER_NAME).exists())
            self.assertEqual(remote.cron_text(), "0 1 * * * /bin/echo keep\n")
            entries = remote.log_entries()
            self.assertTrue(any("cat > " in entry["command"] and "bin/node" in entry["command"] for entry in entries))
        finally:
            remote.cleanup()

    def test_external_cleanup_preserves_current_install_and_race(self) -> None:
        remote = FakeRemote()
        try:
            seeded = 'MAILTO=""\n15 2 * * * /bin/echo keep-one\n'
            remote.set_cron(seeded)
            first = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"]
            )
            self.assertEqual(first.returncode, 0, first.stderr)
            root = remote.home / ".ssh-tool-coordinator"
            sentinel = root / "data" / "preserve.txt"
            sentinel.write_text("keep-me\n", encoding="utf-8")
            release_before = tree_snapshot(root / "releases")
            cron_before = remote.cron_text()
            link = remote.home / ".local" / "bin" / HELPER_NAME
            link_before = os.readlink(link)
            db_before = sha256_file(root / "data" / "state.db")

            failed = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_SSH_FAIL_ON": " -- install "},
            )
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn("rollback=unknown", failed.stderr)
            self.assertNotIn("rollback=complete", failed.stderr)
            self.assertNotIn(str(remote.home), failed.stderr)
            self.assertTrue(root.is_dir())
            self.assertEqual(tree_snapshot(root / "releases"), release_before)
            self.assertEqual(remote.cron_text(), cron_before)
            self.assertEqual(os.readlink(link), link_before)
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep-me\n")
            self.assertEqual(sha256_file(root / "data" / "state.db"), db_before)
            status = remote.run_control(["status"])
            self.assertEqual(status.returncode, 0, status.stderr)
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"],
                extra_env={
                    "FAKE_SSH_RACE_ON": " -- install ",
                    "FAKE_SSH_RACE_MODE": "artifacts",
                },
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("rollback=unknown", result.stderr)
            self.assertNotIn("rollback=complete", result.stderr)
            root = remote.home / ".ssh-tool-coordinator"
            self.assertTrue(root.is_dir())
            self.assertEqual((root / "data" / "state.db").read_bytes(), b"concurrent-state")
            self.assertEqual((root / "concurrent.txt").read_text(encoding="utf-8"), "concurrent\n")
            self.assertTrue((root / "current").is_symlink())
            self.assertFalse((remote.home / ".local" / "bin" / HELPER_NAME).exists())
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"],
                extra_env={
                    "FAKE_SSH_RACE_ON": " -- install ",
                    "FAKE_SSH_RACE_MODE": "lock",
                },
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("rollback=unknown", result.stderr)
            root = remote.home / ".ssh-tool-coordinator"
            self.assertTrue((root / "install.lock").is_file())
            self.assertTrue((root / "current").is_symlink())
            self.assertEqual((root / "data" / "state.db").read_bytes(), b"concurrent-state")
            self.assertEqual((root / "concurrent.txt").read_text(encoding="utf-8"), "concurrent\n")
        finally:
            lock = remote.home / ".ssh-tool-coordinator" / "install.lock"
            if lock.exists() or lock.is_symlink():
                lock.unlink()
            remote.cleanup()

    def test_upload_failure_cleanup_and_cron_write_failure(self) -> None:
        remote = FakeRemote()
        try:
            seeded = "0 1 * * * /bin/echo keep\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_SSH_FAIL_ON": "cat > "},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("UPLOAD_FAILED", result.stderr)
            self.assertIn("rollback=complete", result.stderr)
            self.assertNotIn(str(remote.home), result.stderr)
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
            self.assertFalse((remote.home / ".local" / "bin" / HELPER_NAME).exists())
            self.assertEqual(remote.cron_text(), seeded)
        finally:
            remote.cleanup()

        remote = FakeRemote()
        try:
            seeded = "0 1 * * * /bin/echo keep\n"
            remote.set_cron(seeded)
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"],
                extra_env={"FAKE_CRONTAB_FAIL_WRITE": "1"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CRON_FAILED", result.stderr)
            self.assertIn("rollback=complete", result.stderr)
            self.assertNotIn("write failed", result.stderr.lower())
            self.assertFalse((remote.home / ".ssh-tool-coordinator").exists())
            self.assertFalse((remote.home / ".local" / "bin" / HELPER_NAME).exists())
            self.assertEqual(remote.cron_text(), seeded)
        finally:
            remote.cleanup()

    def test_disable_preserves_database_and_verified_ownership(self) -> None:
        remote = FakeRemote()
        try:
            remote.set_cron('MAILTO=""\n15 2 * * * /bin/echo keep-one\n')
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--cron", "--apply"]
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            version = data["version"]
            pid = int(data["pid"])
            root = remote.home / ".ssh-tool-coordinator"
            database = root / "data" / "state.db"
            sentinel = root / "data" / "preserve.txt"
            sentinel.write_text("keep-me\n", encoding="utf-8")
            self.assertTrue(database.is_file())
            cron_before = remote.cron_text()

            disabled = remote.run_control(["disable"])
            self.assertEqual(disabled.returncode, 0, disabled.stderr)
            self.assertIn("disabled", disabled.stdout)
            self.assertIn("data=preserved", disabled.stdout)
            self.assertFalse((root / "enabled").exists())
            self.assertFalse((root / "run" / "service.pid").exists())
            self.assertTrue(database.is_file())
            self.assertTrue(sentinel.is_file())
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep-me\n")
            self.assertEqual(remote.cron_text(), cron_before)
            self.assertTrue((remote.home / ".local" / "bin" / HELPER_NAME).is_symlink())
            status = remote.run_control(["status"])
            self.assertNotEqual(status.returncode, 0)

            ensured = remote.run_control(["ensure"])
            self.assertEqual(ensured.returncode, 0, ensured.stderr)
            self.assertFalse((root / "run" / "service.pid").exists())
            self.assertNotEqual(remote.run_control(["status"]).returncode, 0)

            (root / "enabled").write_text("", encoding="utf-8")
            (root / "enabled").chmod(0o600)
            restarted = remote.run_control(["ensure"])
            self.assertEqual(restarted.returncode, 0, restarted.stderr)
            restarted_status = remote.run_control(["status"])
            self.assertEqual(restarted_status.returncode, 0, restarted_status.stderr)
            self.assertIn(f"version={version}", restarted_status.stdout)
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep-me\n")
            self.assertEqual(remote.cron_text(), cron_before)

            pid_after_restart = int(re.search(r"pid=(\d+)", restarted_status.stdout).group(1))
            self.assertGreater(pid_after_restart, 1)
            stopped = remote.run_control(["stop"])
            self.assertEqual(stopped.returncode, 0, stopped.stderr)
            self.assertNotEqual(remote.run_control(["status"]).returncode, 0)

            foreign = subprocess.Popen(["sleep", "30"])
            remote.foreign_processes.append(foreign)
            (root / "run" / "service.pid").write_text(f"{foreign.pid}\n", encoding="utf-8")
            refused_stop = remote.run_control(["stop"])
            self.assertNotEqual(refused_stop.returncode, 0)
            self.assertIn("No verified process", refused_stop.stderr)
            self.assertIsNone(foreign.poll())

            refused_disable = remote.run_control(["disable"])
            self.assertNotEqual(refused_disable.returncode, 0)
            self.assertIn("not verified", refused_disable.stderr)
            self.assertNotIn(str(remote.home), refused_disable.stderr)
            self.assertFalse((root / "enabled").exists())
            self.assertIsNone(foreign.poll())
            self.assertTrue(database.is_file())
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep-me\n")
        finally:
            remote.cleanup()

    def test_disable_missing_pid_with_live_socket_fails(self) -> None:
        remote = FakeRemote()
        try:
            result = remote.run_deploy(
                ["--host", "shared-host", "--bin-dir", ".local/bin", "--apply"]
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            root = remote.home / ".ssh-tool-coordinator"
            pid_file = root / "run" / "service.pid"
            saved_pid = pid_file.read_text(encoding="utf-8")
            database = root / "data" / "state.db"
            sentinel = root / "data" / "preserve.txt"
            sentinel.write_text("keep-me\n", encoding="utf-8")
            pid_file.unlink()
            try:
                disabled = remote.run_control(["disable"])
                self.assertNotEqual(disabled.returncode, 0)
                self.assertIn("process ownership is not verified", disabled.stderr)
                self.assertNotIn(str(remote.home), disabled.stderr)
                self.assertFalse((root / "enabled").exists())
                self.assertTrue((root / "run" / "main.sock").exists())
                self.assertTrue(database.is_file())
                self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep-me\n")
                health = remote.run_control(["health"])
                self.assertEqual(health.returncode, 0, health.stderr)
            finally:
                pid_file.write_text(saved_pid, encoding="utf-8")
                pid_file.chmod(0o600)
            stopped = remote.run_control(["disable"])
            self.assertEqual(stopped.returncode, 0, stopped.stderr)
            self.assertTrue(database.is_file())
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep-me\n")
        finally:
            remote.cleanup()


if __name__ == "__main__":
    unittest.main()
