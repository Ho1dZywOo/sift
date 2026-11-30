"""父进程死亡守卫(npm 启动器形态):启用条件、误设不生效、真 SIGKILL 启动器后子进程自行退出。"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

from sift import parent_watch

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="守卫仅 POSIX(Windows 的 getppid 不随父死亡变化)")


@pytest.fixture(autouse=True)
def _clean_env_and_stop(monkeypatch):
    monkeypatch.delenv(parent_watch.WATCH_ENV, raising=False)
    yield
    parent_watch.stop()


def test_disabled_without_env(monkeypatch):
    monkeypatch.delenv(parent_watch.WATCH_ENV, raising=False)
    assert parent_watch.start() is None


def test_enabled_when_real_parent_declares_itself(monkeypatch):
    monkeypatch.setenv(parent_watch.WATCH_ENV, str(os.getppid()))

    thread = parent_watch.start()

    assert thread is not None and thread.daemon
    assert thread.name == "sift-parent-watch"
    assert thread.is_alive()


def test_ignores_pid_that_is_not_the_real_parent(monkeypatch):
    """环境变量指向的 PID 不是本进程真实父进程(手工误设 / 经 sudo、包装层转手)→ 不启用。"""
    monkeypatch.setenv(parent_watch.WATCH_ENV, str(os.getppid() + 1))

    assert parent_watch.start() is None


@pytest.mark.parametrize("bad", ["not-a-pid", "0", "-1"])
def test_malformed_pid_fails_loud(monkeypatch, bad):
    monkeypatch.setenv(parent_watch.WATCH_ENV, bad)

    with pytest.raises(RuntimeError, match=parent_watch.WATCH_ENV):
        parent_watch.start()


def _alive(pid: int) -> bool:
    """存活且非僵尸:僵尸(reaper 未收尸)视为已退出。"""
    status = Path(f"/proc/{pid}/status")
    if status.is_file():
        for line in status.read_text(encoding="utf-8").splitlines():
            if line.startswith("State:"):
                return "Z" not in line
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def test_child_exits_after_launcher_is_sigkilled(tmp_path):
    """端到端:启动器(sh)拉起挂着守卫的 sift 进程 → SIGKILL 启动器(信号到不了子进程)
    → 子进程在数个轮询周期内自行退出。"""
    if shutil.which("sh") is None:
        pytest.skip("sh not available")
    pid_file = tmp_path / "child.pid"
    child_code = (
        "import os, time\n"
        "from pathlib import Path\n"
        "from sift import parent_watch\n"
        "parent_watch.start()\n"
        f"Path({str(pid_file)!r}).write_text(str(os.getpid()))\n"
        "time.sleep(60)\n"
    )
    # sh 先 fork 出 python 子进程(子进程的 ppid = sh),再 wait —— 与 npm 启动器的父子形态一致。
    launcher = subprocess.Popen(
        ["sh", "-c", f'{parent_watch.WATCH_ENV}=$$ "{sys.executable}" -c "$CHILD"'],
        env={**os.environ, "CHILD": child_code},
        cwd=str(tmp_path),
    )
    child_pid = None
    try:
        deadline = time.time() + 30
        while not pid_file.exists() and time.time() < deadline:
            time.sleep(0.1)
        assert pid_file.exists(), "child did not start"
        child_pid = int(pid_file.read_text(encoding="utf-8"))
        assert _alive(child_pid)

        launcher.kill()
        launcher.wait()

        deadline = time.time() + parent_watch.POLL_SECONDS * 6 + 5
        while _alive(child_pid) and time.time() < deadline:
            time.sleep(0.1)
        assert not _alive(child_pid), "sift child outlived its SIGKILLed launcher (orphan)"
    finally:
        launcher.kill()
        if child_pid is not None:
            try:
                os.kill(child_pid, 9)
            except ProcessLookupError:
                pass
