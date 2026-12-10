#!/usr/bin/env python3
"""Drive the real built aw Ink TUI in an isolated POSIX pseudo-terminal."""

from __future__ import annotations

import argparse
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

ANSI = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[()][0-2A-Z]|[=>])")
SGR = re.compile(rb"\x1b\[([0-9;]*)m")
EXIT_PASS = 0
EXIT_FAIL = 1
EXIT_USAGE = 2
EXIT_BLOCKED = 3


class VerificationFailure(RuntimeError):
    pass


class EnvironmentBlocked(RuntimeError):
    pass


def strip_ansi(data: bytes) -> str:
    return ANSI.sub(b"", data).decode("utf-8", errors="replace")


def contains_color_sgr(output: bytes) -> bool:
    for match in SGR.finditer(output):
        params = [int(v) if v else 0 for v in match.group(1).split(b";")]
        if any(
            30 <= v <= 37 or 40 <= v <= 47 or 90 <= v <= 97 or 100 <= v <= 107 or v in (38, 48, 58)
            for v in params
        ):
            return True
    return False


def set_winsize(fd: int, cols: int, rows: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def build_isolated_env(sandbox_root: Path, include_full_path: bool = False) -> dict[str, str]:
    node = shutil.which("node")
    if not node:
        raise EnvironmentBlocked("node executable is unavailable in PATH")
    sandbox_home = str(sandbox_root / "home")
    sandbox_tmp = str(sandbox_root / "tmp")
    env = {
        "PATH": os.environ.get("PATH", "") if include_full_path else os.pathsep.join(
            (str(Path(node).parent), "/usr/bin", "/bin", "/usr/sbin", "/sbin")
        ),
        "HOME": sandbox_home,
        "USERPROFILE": sandbox_home,
        "AW_HOME": str(sandbox_root / "aw"),
        "CODEX_HOME": str(sandbox_root / "codex"),
        "CLAUDE_CONFIG_DIR": str(sandbox_root / "claude"),
        "GROK_HOME": str(sandbox_root / "grok"),
        "COPILOT_HOME": str(sandbox_root / "copilot"),
        "PI_CODING_AGENT_DIR": str(sandbox_root / "pi"),
        "OPENCODE_CONFIG_DIR": str(sandbox_root / "opencode"),
        "XDG_CONFIG_HOME": str(sandbox_root / "xdg-config"),
        "XDG_DATA_HOME": str(sandbox_root / "xdg-data"),
        "XDG_CACHE_HOME": str(sandbox_root / "xdg-cache"),
        "XDG_STATE_HOME": str(sandbox_root / "xdg-state"),
        "TMPDIR": sandbox_tmp,
        "TEMP": sandbox_tmp,
        "TMP": sandbox_tmp,
        "GIT_CONFIG_GLOBAL": str(sandbox_root / "gitconfig"),
        "GIT_CONFIG_SYSTEM": os.devnull,
        "NPM_CONFIG_USERCONFIG": str(sandbox_root / "npmrc"),
        "NO_COLOR": "1",
        "FORCE_COLOR": "0",
        "CI": "",
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "COPILOT_OFFLINE": "true",
        "COPILOT_AUTO_UPDATE": "false",
        "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
        "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    }
    for key in (
        "HOME", "AW_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR",
        "GROK_HOME", "COPILOT_HOME", "PI_CODING_AGENT_DIR", "OPENCODE_CONFIG_DIR",
        "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
        "TMPDIR",
    ):
        Path(env[key]).mkdir(parents=True, exist_ok=True)
    return env


def run_cli_setup(node: str, cli_entry: Path, args: list[str], cwd: Path, env: dict[str, str]) -> dict[str, object]:
    proc = subprocess.run(
        [node, str(cli_entry), *args],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        raise VerificationFailure(
            f"CLI setup failed ({proc.returncode}) for {args!r}: stdout={proc.stdout[-400:]!r} stderr={proc.stderr[-400:]!r}"
        )
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise VerificationFailure(f"CLI setup emitted non-JSON stdout for {args!r}: {proc.stdout[:300]!r}") from exc


class RealCliPtySession:
    def __init__(
        self,
        cli_entry: Path,
        repo_root: Path,
        sandbox_root: Path,
        launch_cwd: Path,
        env: dict[str, str],
        cols: int,
        rows: int,
        timeout: float,
    ) -> None:
        self.cli_entry = cli_entry
        self.repo_root = repo_root
        self.sandbox_root = sandbox_root
        self.launch_cwd = launch_cwd
        self.env = env
        self.cols = cols
        self.rows = rows
        self.timeout = timeout
        self.started = time.monotonic()
        self.output = bytearray()
        self.stages: list[tuple[str, int]] = []

        if launch_cwd.resolve().is_relative_to(repo_root.resolve()):
            raise VerificationFailure(f"isolated TUI cwd {launch_cwd} must be outside repo checkout {repo_root}")

        node = shutil.which("node")
        if not node:
            raise EnvironmentBlocked("node executable is unavailable")

        sandbox_exec = shutil.which("sandbox-exec")
        self.network_denied = False
        if sandbox_exec:
            command = [sandbox_exec, "-p", "(version 1) (allow default) (deny network*)", node, str(cli_entry)]
            self.network_denied = True
        else:
            command = [node, str(cli_entry)]
        self.command = command

        self.master_fd, slave_fd = pty.openpty()
        set_winsize(slave_fd, cols, rows)
        self.process = subprocess.Popen(
            command,
            cwd=launch_cwd,
            env=env,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            start_new_session=True,
            close_fds=True,
        )
        os.close(slave_fd)
        os.set_blocking(self.master_fd, False)

    def remaining(self) -> float:
        rem = self.timeout - (time.monotonic() - self.started)
        if rem <= 0:
            raise VerificationFailure(f"PTY session timed out after {self.timeout:.1f}s")
        return rem

    def drain(self, wait: float = 0.05) -> None:
        ready, _, _ = select.select([self.master_fd], [], [], min(wait, self.remaining()))
        if not ready:
            return
        while True:
            try:
                chunk = os.read(self.master_fd, 65536)
            except BlockingIOError:
                break
            except OSError as err:
                if err.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            self.output.extend(chunk)

    def wait_text(self, marker: str, offset: int = 0) -> None:
        encoded = marker.encode("utf-8")
        while True:
            try:
                self.drain(0.08)
            except VerificationFailure as err:
                tail = strip_ansi(bytes(self.output[-1800:]))
                raise VerificationFailure(f"{err}; waiting for {marker!r}; tail={tail!r}") from err
            if encoded in ANSI.sub(b"", bytes(self.output[offset:])):
                return
            if self.process.poll() is not None:
                tail = strip_ansi(bytes(self.output[-1800:]))
                raise VerificationFailure(
                    f"TUI process exited {self.process.returncode} before {marker!r}; tail={tail!r}"
                )

    def send(self, data: bytes, settle: float = 0.15) -> None:
        os.write(self.master_fd, data)
        time.sleep(settle)
        self.drain(0.05)

    def mark_stage(self, label: str) -> None:
        self.stages.append((label, len(self.output)))

    def exit_naturally(self) -> int:
        exit_offset = len(self.output)
        self.send(b"q", settle=0.2)
        self.wait_text("退出控制台？", offset=exit_offset)
        self.mark_stage("exit-confirmation")
        self.send(b"\x1b[B", settle=0.4)
        self.send(b"\r", settle=0.2)
        while self.process.poll() is None:
            self.drain(0.1)
        self.process.wait(timeout=1.0)
        self.drain(0.05)
        self.mark_stage("natural-exit")
        if self.process.returncode != 0:
            tail = strip_ansi(bytes(self.output[-1500:]))
            raise VerificationFailure(f"TUI exited with code {self.process.returncode} (expected 0); tail={tail!r}")
        return self.process.returncode

    def save_evidence(self, evidence_dir: Path | None, stem: str) -> dict[str, str]:
        if not evidence_dir:
            return {}
        evidence_dir.mkdir(parents=True, exist_ok=True)
        raw = bytes(self.output)
        plain = strip_ansi(raw)
        ansi_path = evidence_dir / f"{stem}.ansi"
        txt_path = evidence_dir / f"{stem}.txt"
        stages_path = evidence_dir / f"{stem}.stages.txt"
        ansi_path.write_bytes(raw)
        txt_path.write_text(plain, encoding="utf-8")
        parts: list[str] = []
        start = 0
        for label, end in self.stages:
            segment = strip_ansi(raw[start:end])
            parts.append(f"## {label}\n{segment}")
            start = end
        stages_path.write_text("\n\n".join(parts), encoding="utf-8")
        return {
            "ansi": str(ansi_path),
            "txt": str(txt_path),
            "stages": str(stages_path),
        }

    def close(self) -> None:
        if self.process.poll() is None:
            try:
                os.killpg(self.process.pid, signal.SIGTERM)
                self.process.wait(timeout=1.0)
            except (ProcessLookupError, subprocess.TimeoutExpired):
                try:
                    os.killpg(self.process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                self.process.wait(timeout=1.0)
        os.close(self.master_fd)


def run_onboarding_nonrepo(
    cli_entry: Path,
    repo_root: Path,
    cols: int,
    rows: int,
    timeout: float,
    evidence_dir: Path | None,
    keep_sandbox: bool,
) -> dict[str, object]:
    sandbox_root = Path(tempfile.mkdtemp(prefix="aw-verify-tui-nonrepo-")).resolve()
    sentinel = sandbox_root / ".aw-verify-sandbox.json"
    sentinel.write_text(json.dumps({"scenario": "onboarding-nonrepo", "pid": os.getpid()}), encoding="utf-8")
    session: RealCliPtySession | None = None
    stem = f"onboarding-nonrepo-{cols}x{rows}"
    try:
        env = build_isolated_env(sandbox_root)
        cwd = sandbox_root / "non-repo"
        cwd.mkdir()
        session = RealCliPtySession(cli_entry, repo_root, sandbox_root, cwd, env, cols, rows, timeout)

        # Wait for first-run onboarding overlay in empty AW_HOME
        session.wait_text("欢迎使用 AW")
        session.wait_text("稍后再说")
        session.mark_stage("onboarding")

        # Dismiss onboarding via Down -> 稍后再说 -> Enter
        home_offset = len(session.output)
        session.send(b"\x1b[B", settle=0.25)
        session.send(b"\r", settle=0.25)
        session.wait_text("管理  Agent Workflows 插件", offset=home_offset)
        session.wait_text("项目插件", offset=home_offset)
        session.wait_text("q 退出", offset=home_offset)
        session.mark_stage("home-after-onboarding")

        # Enter 项目插件 card (second card on home); in non-repo cwd it opens personal inventory directly
        proj_offset = len(session.output)
        session.send(b"\x1b[B", settle=0.25)
        session.send(b"\r", settle=0.3)
        session.wait_text("个人清单", offset=proj_offset)
        session.wait_text("清单尚未添加插件。", offset=proj_offset)
        proj_screen = strip_ansi(bytes(session.output[proj_offset:]))
        if "当前项目清单" in proj_screen:
            raise VerificationFailure("non-repo cwd unexpectedly opened project inventory")
        session.mark_stage("nonrepo-personal-inventory")

        # Race-free deterministic focus traversal to 切换清单范围 (wait for each focus marker before next Down)
        for next_focus in ("› Agent 管理", "› 添加插件需求", "› 切换清单范围"):
            step_offset = len(session.output)
            session.send(b"\x1b[B", settle=0.15)
            session.wait_text(next_focus, offset=step_offset)

        scope_offset = len(session.output)
        session.send(b"\r", settle=0.2)
        session.wait_text("选择清单范围", offset=scope_offset)
        session.wait_text("当前没有项目；个人清单仍可使用。", offset=scope_offset)
        scope_screen = strip_ansi(bytes(session.output[scope_offset:]))
        if "当前项目 ·" in scope_screen or "随仓库共享的插件需求" in scope_screen:
            raise VerificationFailure("non-repo scope choice unexpectedly offered project inventory")
        if "跨项目使用的插件需求" not in scope_screen:
            raise VerificationFailure("non-repo scope choice did not offer personal inventory")
        session.mark_stage("nonrepo-scope-choice")

        return_offset = len(session.output)
        session.send(b"\r", settle=0.2)
        session.wait_text("个人清单", offset=return_offset)
        session.wait_text("清单尚未添加插件。", offset=return_offset)
        session.mark_stage("return-personal-inventory")

        # Exit naturally via q -> confirmation
        exit_code = session.exit_naturally()
        if contains_color_sgr(bytes(session.output)):
            raise VerificationFailure("PTY output emitted color SGR while NO_COLOR=1")

        artifacts = session.save_evidence(evidence_dir, stem)
        return {
            "scenario": "onboarding-nonrepo",
            "size": f"{cols}x{rows}",
            "status": "pass",
            "entry": str(cli_entry),
            "networkDenied": session.network_denied,
            "exitCode": exit_code,
            "ptyBytes": len(session.output),
            "colorSgrObserved": False,
            "artifacts": artifacts,
        }
    except Exception:
        if session is not None:
            session.save_evidence(evidence_dir, f"{stem}-failed")
        raise
    finally:
        if session is not None:
            session.close()
        if not keep_sandbox and sentinel.is_file():
            shutil.rmtree(sandbox_root, ignore_errors=True)


def run_configured_browse(
    cli_entry: Path,
    repo_root: Path,
    cols: int,
    rows: int,
    timeout: float,
    evidence_dir: Path | None,
    keep_sandbox: bool,
) -> dict[str, object]:
    sandbox_root = Path(tempfile.mkdtemp(prefix="aw-verify-tui-browse-")).resolve()
    sentinel = sandbox_root / ".aw-verify-sandbox.json"
    sentinel.write_text(json.dumps({"scenario": "configured-browse", "pid": os.getpid()}), encoding="utf-8")
    session: RealCliPtySession | None = None
    stem = f"configured-browse-{cols}x{rows}"
    try:
        node = shutil.which("node")
        if not node:
            raise EnvironmentBlocked("node executable is unavailable")
        setup_env = build_isolated_env(sandbox_root, include_full_path=True)
        setup_env["CI"] = "1"
        ws = sandbox_root / "workspace"
        proj = sandbox_root / "project"
        ws.mkdir()
        proj.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=proj, env=setup_env, check=True)

        # Build a real local catalog & configure generic target via real built CLI
        run_cli_setup(node, cli_entry, [
            "dev", "catalog", "create", "--workspace-root", str(ws),
            "--owner-name", "Verify TUI", "--display-name", "Verify TUI Catalog", "--json",
        ], ws, setup_env)
        run_cli_setup(node, cli_entry, [
            "dev", "plugin", "create", "tui-probe-plugin", "--workspace-root", str(ws),
            "--description", "Real TUI browse probe plugin",
            "--display-name", "TUI Probe Plugin",
            "--skill-name", "tui-probe-skill",
            "--skill-description", "Real TUI probe skill",
            "--json",
        ], ws, setup_env)
        plugin_dir = ws / "plugins" / "tui-probe-plugin"
        manifest_path = plugin_dir / ".agents-plugin" / "plugin.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["platforms"] = sorted(set(manifest.get("platforms", []) + ["generic"]))
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        skill_path = plugin_dir / "skills" / "tui-probe-skill" / "SKILL.md"
        skill_path.write_text(skill_path.read_text(encoding="utf-8").replace("TODO", "Concrete step"), encoding="utf-8")
        readme_path = plugin_dir / "README.md"
        if readme_path.is_file():
            readme_path.write_text(readme_path.read_text(encoding="utf-8").replace("TODO", "Probe readme"), encoding="utf-8")

        cb = run_cli_setup(node, cli_entry, ["dev", "catalog", "build", "--workspace-root", str(ws), "--json"], ws, setup_env)
        snap_dir = cb["data"]["outputRoot"]
        run_cli_setup(node, cli_entry, ["source", "add", "verify-tui", "--path", snap_dir, "--no-auto-check", "--json"], proj, setup_env)
        run_cli_setup(node, cli_entry, ["source", "sync", "verify-tui", "--json"], proj, setup_env)
        run_cli_setup(node, cli_entry, ["target", "set", "generic", "--json"], proj, setup_env)

        # Now launch real built Ink TUI inside the configured project repo
        tui_env = build_isolated_env(sandbox_root, include_full_path=False)
        session = RealCliPtySession(cli_entry, repo_root, sandbox_root, proj, tui_env, cols, rows, timeout)

        # With target configured, Home should load directly without onboarding overlay
        session.wait_text("管理  Agent Workflows 插件")
        session.wait_text("Generic")
        session.wait_text("q 退出")
        if "欢迎使用 AW" in strip_ansi(bytes(session.output)):
            raise VerificationFailure("unexpected first-run onboarding overlay when target is already configured")
        session.mark_stage("configured-home")

        # Open 插件 list (first card) and verify real synced plugin renders
        list_offset = len(session.output)
        session.send(b"\r", settle=0.25)
        session.wait_text("TUI Probe Plugin", offset=list_offset)
        session.wait_text("Enter 查看", offset=list_offset)
        session.mark_stage("plugin-list")

        # Search filter via '/' using deterministic UI readiness markers (no blind sleep race)
        search_open_offset = len(session.output)
        session.send(b"/", settle=0.15)
        session.wait_text("输入搜索内容", offset=search_open_offset)
        search_type_offset = len(session.output)
        session.send(b"Probe", settle=0.15)
        session.wait_text("Probe", offset=search_type_offset)
        search_close_offset = len(session.output)
        session.send(b"\x1b", settle=0.15)
        session.wait_text("Enter 查看", offset=search_close_offset)
        session.wait_text("TUI Probe Plugin", offset=search_close_offset)
        session.mark_stage("plugin-search")

        detail_offset = len(session.output)
        session.send(b"\r", settle=0.3)
        session.wait_text("Real TUI browse probe plugin", offset=detail_offset)
        session.mark_stage("plugin-detail")

        # Exit naturally via q -> confirmation
        exit_code = session.exit_naturally()
        if contains_color_sgr(bytes(session.output)):
            raise VerificationFailure("PTY output emitted color SGR while NO_COLOR=1")

        artifacts = session.save_evidence(evidence_dir, stem)
        return {
            "scenario": "configured-browse",
            "size": f"{cols}x{rows}",
            "status": "pass",
            "entry": str(cli_entry),
            "networkDenied": session.network_denied,
            "exitCode": exit_code,
            "ptyBytes": len(session.output),
            "colorSgrObserved": False,
            "artifacts": artifacts,
        }
    except Exception:
        if session is not None:
            session.save_evidence(evidence_dir, f"{stem}-failed")
        raise
    finally:
        if session is not None:
            session.close()
        if not keep_sandbox and sentinel.is_file():
            shutil.rmtree(sandbox_root, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify the real built aw Ink TUI in isolated POSIX PTY sessions.",
    )
    parser.add_argument("--cli-entry", required=True, help="Path to built packages/cli/dist/index.js")
    parser.add_argument("--repo-root", required=True, help="Path to agent-workflows repository root")
    parser.add_argument(
        "--scenario",
        choices=("all", "onboarding-nonrepo", "configured-browse"),
        default="all",
        help="Scenario to run (default: all)",
    )
    parser.add_argument("--timeout", type=float, default=20.0, help="Per-session timeout seconds (default: 20)")
    parser.add_argument("--evidence-dir", default=None, help="Directory to persist .ansi/.txt/.stages.txt artifacts")
    parser.add_argument("--keep-sandbox", action="store_true", help="Retain temp sandbox directories for debugging")
    args = parser.parse_args()

    if os.name != "posix":
        print(json.dumps({"status": "blocked", "reason": "POSIX PTY required (unsupported on non-POSIX OS)"}))
        return EXIT_BLOCKED

    cli_entry = Path(args.cli_entry).resolve()
    repo_root = Path(args.repo_root).resolve()
    if not cli_entry.is_file():
        print(json.dumps({"status": "blocked", "reason": f"CLI entry missing: {cli_entry}"}))
        return EXIT_BLOCKED

    evidence_dir = Path(args.evidence_dir).resolve() if args.evidence_dir else None
    sessions: list[dict[str, object]] = []
    if args.scenario in ("all", "onboarding-nonrepo"):
        sessions.append(run_onboarding_nonrepo(cli_entry, repo_root, 80, 24, args.timeout, evidence_dir, args.keep_sandbox))
        sessions.append(run_onboarding_nonrepo(cli_entry, repo_root, 60, 18, args.timeout, evidence_dir, args.keep_sandbox))
    if args.scenario in ("all", "configured-browse"):
        sessions.append(run_configured_browse(cli_entry, repo_root, 80, 24, args.timeout, evidence_dir, args.keep_sandbox))

    report = {
        "schemaVersion": 1,
        "kind": "aw-verify-real-tui-pty",
        "status": "pass",
        "sessions": sessions,
    }
    if evidence_dir:
        evidence_dir.mkdir(parents=True, exist_ok=True)
        (evidence_dir / "tui-pty-report.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8",
        )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return EXIT_PASS


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except EnvironmentBlocked as err:
        print(f"tui-pty-verify blocked: {err}", file=sys.stderr)
        raise SystemExit(EXIT_BLOCKED)
    except VerificationFailure as err:
        print(f"tui-pty-verify failed: {err}", file=sys.stderr)
        raise SystemExit(EXIT_FAIL)
