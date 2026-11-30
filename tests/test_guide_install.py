"""sift-guide 技能安装(``sift guide install``):落盘位置、覆盖、幂等、缺源报错。"""

from __future__ import annotations

from pathlib import Path

import pytest
from typer.testing import CliRunner

import sift.guide
from sift.cli.main import app
from sift.guide import SKILL_NAME, SKILL_SOURCE, TARGETS, install, target_dir

runner = CliRunner()


@pytest.fixture(autouse=True)
def _isolated_home(monkeypatch, tmp_path):
    """所有用例的 home 与覆盖变量都指向 tmp_path,绝不写真实的 ``~/.claude`` / ``~/.config``。"""
    for env_var, _ in TARGETS.values():
        monkeypatch.delenv(env_var, raising=False)
    monkeypatch.setattr(sift.guide, "_home", lambda: tmp_path)
    return tmp_path


def test_default_targets_mirror_installer_layout(tmp_path):
    """默认目录 = install.sh 的历史落点:Claude Code ``~/.claude/skills``、opencode ``~/.config/opencode/skills``。"""
    assert target_dir("claude") == tmp_path / ".claude" / "skills"
    assert target_dir("opencode") == tmp_path / ".config" / "opencode" / "skills"


def test_env_override_wins_over_default(monkeypatch, tmp_path):
    monkeypatch.setenv("CLAUDE_CODE_SKILLS_DIR", str(tmp_path / "custom-cc"))
    assert target_dir("claude") == tmp_path / "custom-cc"
    # 未设置的另一个目标仍走默认
    assert target_dir("opencode") == tmp_path / ".config" / "opencode" / "skills"


def test_install_writes_full_skill_to_each_target(tmp_path):
    installed = install()

    assert [t for t, _ in installed] == list(TARGETS)
    for _, skill_file in installed:
        assert skill_file.name == "SKILL.md"
        assert skill_file.parent.name == SKILL_NAME
        assert skill_file.read_text(encoding="utf-8") == SKILL_SOURCE.read_text(encoding="utf-8")
    assert (tmp_path / ".claude" / "skills" / SKILL_NAME / "SKILL.md").is_file()
    assert (tmp_path / ".config" / "opencode" / "skills" / SKILL_NAME / "SKILL.md").is_file()


def test_install_is_idempotent_and_refreshes_content(tmp_path):
    install(["claude"])
    skill_file = tmp_path / ".claude" / "skills" / SKILL_NAME / "SKILL.md"
    skill_file.write_text("stale", encoding="utf-8")

    install(["claude"])

    assert skill_file.read_text(encoding="utf-8") == SKILL_SOURCE.read_text(encoding="utf-8")


def test_install_rejects_unknown_target(tmp_path):
    with pytest.raises(ValueError, match="unknown guide target"):
        install(["cursor"])
    assert not (tmp_path / ".claude").exists()


def test_install_missing_source_names_the_path(monkeypatch, tmp_path):
    monkeypatch.setattr(sift.guide, "SKILL_SOURCE", tmp_path / "nowhere" / "SKILL.md")

    with pytest.raises(FileNotFoundError, match="sift-guide 技能源文件缺失"):
        install(["claude"])


def test_cli_installs_both_targets_by_default(tmp_path):
    result = runner.invoke(app, ["guide", "install"])

    assert result.exit_code == 0, result.output
    assert "sift-guide installed (2 targets)" in result.output
    assert "Claude Code:" in result.output and "opencode:" in result.output
    for target in TARGETS:
        assert (target_dir(target) / SKILL_NAME / "SKILL.md").is_file()


def test_cli_target_option_installs_only_selected(tmp_path):
    result = runner.invoke(app, ["guide", "install", "--target", "opencode"])

    assert result.exit_code == 0, result.output
    assert "sift-guide installed (1 target)" in result.output
    assert (target_dir("opencode") / SKILL_NAME / "SKILL.md").is_file()
    assert not (target_dir("claude") / SKILL_NAME).exists()


def test_cli_env_override_respected(monkeypatch, tmp_path):
    custom = tmp_path / "elsewhere"
    monkeypatch.setenv("CLAUDE_CODE_SKILLS_DIR", str(custom))

    result = runner.invoke(app, ["guide", "install", "--target", "claude"])

    assert result.exit_code == 0, result.output
    assert (custom / SKILL_NAME / "SKILL.md").is_file()


def test_cli_missing_source_fails_loud(monkeypatch, tmp_path):
    monkeypatch.setattr(sift.guide, "SKILL_SOURCE", tmp_path / "nowhere" / "SKILL.md")

    result = runner.invoke(app, ["guide", "install"])

    assert result.exit_code != 0
    assert isinstance(result.exception, FileNotFoundError)


def test_cli_lists_install_subcommand():
    result = runner.invoke(app, ["guide", "--help"])

    assert result.exit_code == 0, result.output
    assert "install" in result.output


def test_skill_source_is_shipped_inside_the_package():
    """单一来源在包内(pip 的 package-data / PyInstaller 的 --collect-data sift 都靠这个位置)。"""
    assert SKILL_SOURCE.is_file()
    assert SKILL_SOURCE.parent == Path(sift.guide.__file__).parent
