"""输出流编码:Windows 上 stdout / stderr 是管道时,非 UTF-8 流写中文会让整个命令崩掉。"""

import io
import os
import re
import subprocess
import sys
from pathlib import Path

import sift.stdio as stdio

ROOT = Path(__file__).resolve().parent.parent
ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def _stream(encoding: str) -> io.TextIOWrapper:
    return io.TextIOWrapper(io.BytesIO(), encoding=encoding)


def test_non_utf8_stream_is_switched_to_utf8(monkeypatch):
    out, err = _stream("cp1252"), _stream("cp1252")
    monkeypatch.setattr(stdio.sys, "stdout", out)
    monkeypatch.setattr(stdio.sys, "stderr", err)

    stdio.ensure_utf8_streams()

    assert out.encoding.lower() == "utf-8"
    assert err.encoding.lower() == "utf-8"
    out.write("评测")
    err.write("审计")
    out.flush()
    err.flush()


def test_utf8_stream_is_left_alone(monkeypatch):
    out = _stream("utf-8")
    monkeypatch.setattr(stdio.sys, "stdout", out)
    monkeypatch.setattr(stdio.sys, "stderr", _stream("utf-8"))

    stdio.ensure_utf8_streams()

    assert out.encoding.lower() == "utf-8"
    assert out.errors == "strict"


def test_stream_without_reconfigure_is_ignored(monkeypatch):
    monkeypatch.setattr(stdio.sys, "stdout", io.StringIO())
    monkeypatch.setattr(stdio.sys, "stderr", None)

    stdio.ensure_utf8_streams()


def test_every_process_entry_goes_through_main():
    """pip 的 console script 与 npm 启动器都必须经 main():输出流编码只在那里设。"""
    pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert re.search(r'^sift = "sift\.cli\.main:main"$', pyproject, re.M)

    launcher = (ROOT / "lib" / "python.mjs").read_text(encoding="utf-8")
    assert "from sift.cli.main import main; main()" in launcher


def test_entry_point_prints_chinese_help_through_a_non_utf8_stdout(tmp_path):
    """子进程里把 stdout 逼成 cp1252(Windows 管道的条件),经 main() 入口打中文帮助必须成功且是 UTF-8。

    入口取 npm 启动器 --target 退路用的那条语句(与 console script 调的是同一个 main())。
    CI 上(GITHUB_ACTIONS)typer 会强制终端模式输出带 ANSI 转义,断言前去掉。
    入口每次都会同步 sift-guide 技能:子进程的 home 指到临时目录,不碰真实的 ``~/.claude``。
    """
    env = {
        **os.environ,
        "PYTHONIOENCODING": "cp1252",
        "PYTHONPATH": str(ROOT / "src"),
        "COLUMNS": "120",
        "HOME": str(tmp_path),
        "USERPROFILE": str(tmp_path),
    }
    result = subprocess.run(
        [sys.executable, "-c", "from sift.cli.main import main; main()", "audit", "--help"],
        env=env,
        capture_output=True,
        timeout=120,
    )
    out = ANSI_ESCAPE.sub("", result.stdout.decode("utf-8", "replace"))

    assert result.returncode == 0, result.stderr.decode("utf-8", "replace")[-800:]
    assert "--transcript" in out
    assert "对账" in out
