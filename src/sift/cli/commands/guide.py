"""``sift guide install``:把 sift-guide 技能装进 Claude Code / opencode 的 skills 目录。"""

from __future__ import annotations

from enum import Enum

import typer

from sift.cli.main import app, console
from sift.guide import install as install_guide

guide_app = typer.Typer(name="guide", help="sift-guide 技能安装(让 Claude Code / opencode 的 agent 认识 sift)。")
app.add_typer(guide_app)


class GuideTarget(str, Enum):
    claude = "claude"
    opencode = "opencode"


@guide_app.command("install")
def install(
    targets: list[GuideTarget] = typer.Option(
        None, "--target", case_sensitive=False, help="仅安装到指定目标(可重复);默认 claude + opencode 都装。"
    ),
):
    """把 sift-guide 的 SKILL.md 写进各目标的 skills 目录(幂等,升级后重跑即刷新)。"""
    selected = [t.value for t in targets] if targets else [t.value for t in GuideTarget]
    installed = install_guide(selected)
    labels = {"claude": "Claude Code:", "opencode": "opencode:"}
    for target, skill_file in installed:
        console.print(f"  {labels[target]:<13} {skill_file}")
    console.print(f"sift-guide installed ({len(installed)} target{'s' if len(installed) != 1 else ''})")
