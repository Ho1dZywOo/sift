"""sift-guide 技能的自动同步(``sift.guide.sync``):什么时候装、什么时候更新、什么时候不动手。

规则见 ``sift/guide/__init__.py`` 的模块说明。所有用例的 home 都指向 tmp_path(conftest 的
autouse fixture),绝不写真实的 ``~/.claude`` / ``~/.config`` / ``~/.cache``。
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from typer.testing import CliRunner

import sift.guide
from sift import __version__
from sift.cli.main import app
from sift.guide import ENV_OFF, ENV_SWITCH, SKILL_NAME, SKILL_SOURCE, TARGETS, skill_file, sync

ROOT = Path(__file__).parent.parent
SHIPPED = SKILL_SOURCE.read_text(encoding="utf-8")
ENTRY = "from sift.cli.main import main; main()"
runner = CliRunner()


def digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


@pytest.fixture
def shipped(tmp_path, monkeypatch):
    """把「包里带的技能文件」换成一个可以随意改动的副本:改它就相当于 sift 升级后技能内容变了。"""

    def use(text: str) -> None:
        source = tmp_path / "package" / "SKILL.md"
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_text(text, encoding="utf-8")
        monkeypatch.setattr(sift.guide, "SKILL_SOURCE", source)

    return use


def recorded(tmp_path) -> dict[str, str]:
    return json.loads((tmp_path / ".cache" / "sift" / "guide.json").read_text(encoding="utf-8"))


def test_default_targets_mirror_installer_layout(tmp_path):
    """默认目录 = 一直以来的落点:Claude Code ``~/.claude/skills``、opencode ``~/.config/opencode/skills``。"""
    assert skill_file("claude") == tmp_path / ".claude" / "skills" / SKILL_NAME / "SKILL.md"
    assert skill_file("opencode") == tmp_path / ".config" / "opencode" / "skills" / SKILL_NAME / "SKILL.md"


def test_env_override_wins_over_default(monkeypatch, tmp_path):
    monkeypatch.setenv("CLAUDE_CODE_SKILLS_DIR", str(tmp_path / "custom-cc"))
    assert skill_file("claude") == tmp_path / "custom-cc" / SKILL_NAME / "SKILL.md"
    # 未设置的另一个目标仍走默认
    assert skill_file("opencode") == tmp_path / ".config" / "opencode" / "skills" / SKILL_NAME / "SKILL.md"


def test_first_run_installs_the_full_skill_everywhere_and_records_what_was_written(capsys, tmp_path):
    result = sync()

    assert result.installed == list(TARGETS)
    assert result.updated == []
    for target in TARGETS:
        assert skill_file(target).read_text(encoding="utf-8") == SHIPPED
    # 状态文件按文件路径记下写入内容的摘要,之后靠它分辨「内容过期」和「用户改过」
    assert recorded(tmp_path) == {str(skill_file(target)): digest(SHIPPED) for target in TARGETS}
    err = capsys.readouterr().err
    assert err.count("sift-guide") == 1, "首次安装只提示一次"
    assert "已同步" in err and "安装" in err and f"{ENV_SWITCH}={ENV_OFF}" in err
    assert capsys.readouterr().out == "", "同步只写标准错误"


def test_second_run_changes_nothing_and_says_nothing(capsys):
    sync()
    capsys.readouterr()
    before = {target: skill_file(target).stat().st_mtime_ns for target in TARGETS}

    result = sync()

    assert not result.changed
    assert capsys.readouterr().err == ""
    assert {target: skill_file(target).stat().st_mtime_ns for target in TARGETS} == before


def test_new_package_content_updates_every_target(capsys, tmp_path, shipped):
    sync()
    capsys.readouterr()
    shipped(SHIPPED + "\n新增的一节\n")

    result = sync()

    assert result.installed == []
    assert result.updated == list(TARGETS)
    for target in TARGETS:
        assert skill_file(target).read_text(encoding="utf-8").endswith("新增的一节\n")
    err = capsys.readouterr().err
    assert "已同步" in err and "更新" in err
    assert recorded(tmp_path)[str(skill_file("claude"))] == digest(SHIPPED + "\n新增的一节\n")


def test_reverting_to_older_content_counts_as_a_change(tmp_path, shipped):
    """按内容比较而不是按版本号:内容换回去同样要同步。"""
    newer = SHIPPED + "\n新增的一节\n"
    shipped(newer)
    sync()
    shipped(SHIPPED)

    sync()

    assert skill_file("claude").read_text(encoding="utf-8") == SHIPPED


def test_a_file_the_user_edited_is_never_overwritten(capsys, shipped):
    sync()
    shipped(SHIPPED + "\n新增的一节\n")
    for target in TARGETS:
        skill_file(target).write_text(SHIPPED + "\n我自己加的说明\n", encoding="utf-8")
    capsys.readouterr()

    result = sync()

    assert not result.changed
    assert capsys.readouterr().err == "", "尊重用户的修改,不需要提示"
    for target in TARGETS:
        assert skill_file(target).read_text(encoding="utf-8").endswith("我自己加的说明\n")


def test_a_skill_the_user_removed_is_not_installed_again(capsys, shipped):
    sync()
    shipped(SHIPPED + "\n新增的一节\n")
    shutil.rmtree(skill_file("claude").parent)

    result = sync()

    # 另一处照常更新
    assert result.updated == ["opencode"]
    assert not skill_file("claude").exists()


def test_moving_a_target_directory_installs_there(capsys, monkeypatch, tmp_path):
    """记录按文件路径保存:换了技能目录,新目录里没有装过,应当装上。"""
    sync()
    monkeypatch.setenv("CLAUDE_CODE_SKILLS_DIR", str(tmp_path / "moved"))

    result = sync()

    assert result.installed == ["claude"]
    assert (tmp_path / "moved" / SKILL_NAME / "SKILL.md").read_text(encoding="utf-8") == SHIPPED


def test_a_skill_installed_by_an_earlier_version_is_taken_over(tmp_path, capsys, shipped):
    """更早的版本安装时不留内容记录:目录里的文件抬头写着 name: sift-guide,就当作 sift 的文件接手并更新。"""
    sync()
    (tmp_path / ".cache" / "sift" / "guide.json").unlink()
    legacy_stamp = tmp_path / ".cache" / "sift" / "guide-installed"
    legacy_stamp.write_text("2026-12-01T00:00:00.000Z\n", encoding="utf-8")
    shipped(SHIPPED + "\n新增的一节\n")
    capsys.readouterr()

    result = sync()

    assert result.updated == list(TARGETS)
    assert skill_file("opencode").read_text(encoding="utf-8").endswith("新增的一节\n")
    # 接手之后留下记录,并清掉更早版本留下的标记文件
    assert recorded(tmp_path)[str(skill_file("opencode"))] == digest(SHIPPED + "\n新增的一节\n")
    assert not legacy_stamp.exists()


def test_an_up_to_date_skill_without_a_record_is_adopted_silently(tmp_path, capsys):
    sync()
    (tmp_path / ".cache" / "sift" / "guide.json").unlink()
    capsys.readouterr()

    result = sync()

    assert not result.changed
    assert capsys.readouterr().err == ""
    assert recorded(tmp_path) == {str(skill_file(target)): digest(SHIPPED) for target in TARGETS}


def test_a_file_that_is_not_the_sift_guide_skill_is_left_alone(capsys):
    for target in TARGETS:
        skill_file(target).parent.mkdir(parents=True)
        skill_file(target).write_text("---\nname: my-own-skill\n---\n我自己的技能\n", encoding="utf-8")

    result = sync()

    assert not result.changed
    assert capsys.readouterr().err == ""
    for target in TARGETS:
        assert "my-own-skill" in skill_file(target).read_text(encoding="utf-8")


def test_off_switch_reads_and_writes_nothing(capsys, monkeypatch, tmp_path):
    monkeypatch.setenv(ENV_SWITCH, ENV_OFF)

    result = sync()

    assert result.disabled
    assert not (tmp_path / ".claude").exists()
    assert not (tmp_path / ".config").exists()
    assert not (tmp_path / ".cache").exists()
    assert capsys.readouterr().err == ""


def test_off_switch_leaves_an_installed_skill_untouched(capsys, monkeypatch, shipped):
    sync()
    shipped(SHIPPED + "\n新增的一节\n")
    monkeypatch.setenv(ENV_SWITCH, ENV_OFF)

    sync()

    assert skill_file("claude").read_text(encoding="utf-8") == SHIPPED


def test_a_target_that_cannot_be_written_is_reported_and_the_others_still_sync(capsys, tmp_path):
    # 父目录位置上放一个普通文件:skills 目录建不出来
    blocker = tmp_path / ".claude"
    blocker.write_text("", encoding="utf-8")

    result = sync()

    assert result.installed == ["opencode"]
    failures = [notice for notice in result.notices if "没能" in notice]
    assert len(failures) == 1
    notice = failures[0]
    assert str(skill_file("claude")) in notice and "Not a directory" in notice and f"{ENV_SWITCH}={ENV_OFF}" in notice
    # 没写成的不留记录,下次启动会再试
    assert str(skill_file("claude")) not in recorded(tmp_path)


def test_an_unwritable_state_file_does_not_stop_the_sync(capsys, tmp_path):
    blocker = tmp_path / ".cache" / "sift"
    blocker.parent.mkdir(parents=True)
    blocker.write_text("", encoding="utf-8")  # 状态文件所在的目录位置上是一个文件

    result = sync()

    assert result.installed == list(TARGETS)
    for target in TARGETS:
        assert skill_file(target).read_text(encoding="utf-8") == SHIPPED
    assert capsys.readouterr().err.count("\n") == 1, "只有同步成功那一条提示"


def test_a_corrupt_state_file_is_treated_as_no_record(capsys, tmp_path):
    state = tmp_path / ".cache" / "sift" / "guide.json"
    state.parent.mkdir(parents=True)
    state.write_text("{not json", encoding="utf-8")

    result = sync()

    assert result.installed == list(TARGETS)


def test_missing_skill_source_reports_the_path_and_writes_nothing(capsys, monkeypatch, tmp_path):
    monkeypatch.setattr(sift.guide, "SKILL_SOURCE", tmp_path / "nowhere" / "SKILL.md")

    result = sync()

    assert not result.changed
    assert len(result.notices) == 1
    assert str(tmp_path / "nowhere" / "SKILL.md") in result.notices[0]
    assert not (tmp_path / ".claude").exists()


def test_the_guide_command_is_gone():
    """没有手动安装途径:安装和更新只在启动时自动完成。"""
    assert runner.invoke(app, ["guide", "install"]).exit_code != 0
    help_text = runner.invoke(app, ["--help"]).output
    assert "guide" not in help_text


def test_skill_source_is_shipped_inside_the_package():
    """单一来源在包内(pyproject.toml 的 package-data 清单靠这个位置;npm 包里带的就是同一个 wheel)。"""
    assert SKILL_SOURCE.is_file()
    assert SKILL_SOURCE.parent == Path(sift.guide.__file__).parent


@pytest.mark.parametrize("args", [["--version"], ["--help"], ["audit", "--help"], ["no-such-command"]])
def test_every_start_of_the_real_entry_point_syncs_the_skill(tmp_path, args):
    """进程入口(pip 的 console script 与 npm 启动器调的是同一个 main)每次启动都同步:
    ``--version`` / ``--help`` 不经过 typer 的回调,也必须生效;命令不存在时同步照常先做完。"""
    home = tmp_path / "home"
    home.mkdir()
    env = {
        **os.environ,
        "HOME": str(home),
        "USERPROFILE": str(home),
        "PYTHONPATH": str(ROOT / "src"),
        "COLUMNS": "160",
    }
    for env_var, _ in TARGETS.values():
        env.pop(env_var, None)
    env.pop(ENV_SWITCH, None)

    def run() -> subprocess.CompletedProcess[bytes]:
        return subprocess.run([sys.executable, "-c", ENTRY, *args], env=env, capture_output=True, timeout=120)

    first = run()
    assert first.returncode == (0 if args != ["no-such-command"] else 2), first.stderr.decode("utf-8", "replace")[-800:]
    for _, default_parts in TARGETS.values():
        assert home.joinpath(*default_parts, SKILL_NAME, "SKILL.md").read_text(encoding="utf-8") == SHIPPED
    assert b"sift-guide" in first.stderr, "同步成功的提示写在标准错误"
    assert b"sift-guide" not in first.stdout, "标准输出保持干净(调用方可能逐行解析)"
    if args == ["--version"]:
        assert first.stdout.decode("utf-8").strip() == f"sift {__version__}"

    second = run()
    assert b"sift-guide" not in second.stderr, "没有变化时不重复提示"
