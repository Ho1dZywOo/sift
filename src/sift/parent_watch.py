"""父进程死亡守卫:被启动器(npm 包的 ``bin/sift.mjs``)拉起时,启动器一消失本进程立即退出。

npm 形态下 sift 真身是启动器的子进程。调用方(insight 的审计看门狗)按 PID **SIGKILL**
启动器——信号到不了这里;没有守卫,本进程连同在跑的 LLM 批次会成为孤儿继续消耗 token,
而调用方以为审计已经终止。pip / 源码 / 裸二进制直跑时没有启动器,守卫不启用。

契约:启动器经环境变量 ``SIFT_PARENT_PID`` 声明自己的 PID;仅当本进程的真实父进程就是
该 PID 时守卫生效(手工误设的环境变量不会把无关进程当成启动器)。

仅 POSIX:Windows 的 ``os.getppid()`` 返回创建时记录的父 PID(父死后不变),且没有
``os.kill(pid, 0)`` 式的存在性探测(``os.kill`` 在 Windows 上非 CTRL 信号即
TerminateProcess),故 Windows 上守卫不启用。
"""

from __future__ import annotations

import os
import sys
import threading

WATCH_ENV = "SIFT_PARENT_PID"
POLL_SECONDS = 0.5
# 退出码取 128+SIGKILL:语义即「被父进程的死亡连带终止」,与被 SIGKILL 的表现对齐。
EXIT_CODE = 137

_stop = threading.Event()
_thread: threading.Thread | None = None


def _watch(launcher_pid: int) -> None:
    while not _stop.wait(POLL_SECONDS):
        if os.getppid() != launcher_pid:
            # os._exit 而非 sys.exit:主线程多半阻塞在 LLM 子进程 wait 上,异常式退出会在
            # finally / atexit 里做收尾输出,而此刻已没有调用方在读。
            os._exit(EXIT_CODE)


def start() -> threading.Thread | None:
    """按 ``SIFT_PARENT_PID`` 启动守卫线程(daemon);不满足启用条件时返回 None。"""
    global _thread
    raw = os.environ.get(WATCH_ENV)
    if not raw or sys.platform == "win32":
        return None
    try:
        launcher_pid = int(raw)
    except ValueError:
        raise RuntimeError(f"{WATCH_ENV} must be a PID, got {raw!r}") from None
    if launcher_pid <= 0:
        raise RuntimeError(f"{WATCH_ENV} must be a positive PID, got {raw!r}")
    if os.getppid() != launcher_pid:
        return None
    _stop.clear()
    _thread = threading.Thread(target=_watch, args=(launcher_pid,), name="sift-parent-watch", daemon=True)
    _thread.start()
    return _thread


def stop() -> None:
    """停掉守卫(测试 / 嵌套调用场景);未启动时无操作。"""
    global _thread
    thread = _thread
    if thread is None:
        return
    _stop.set()
    thread.join(timeout=POLL_SECONDS * 4 + 1)
    _thread = None
