"""sift-guide 技能的安装:把随包发布的 SKILL.md 落到 agent 的 skills 目录。

单一来源是 ``sift/guide/SKILL.md``(包数据)——pip 安装与 npm 包(npm 包里带的就是 pip 形态的
wheel)两种分发形态都带着它,也都经 ``sift guide install`` 落盘:install.sh 与 npm 启动器的
首次运行只是调用方,不各写一份拷贝逻辑。

目标目录与 install.sh 历史行为保持一致,环境变量可覆盖:

- Claude Code: ``$CLAUDE_CODE_SKILLS_DIR``,默认 ``~/.claude/skills``
- opencode:    ``$OPENCODE_SKILLS_DIR``,   默认 ``~/.config/opencode/skills``
"""

from __future__ import annotations

import os
from collections.abc import Iterable
from pathlib import Path

SKILL_NAME = "sift-guide"
SKILL_SOURCE = Path(__file__).parent / "SKILL.md"

# target → (覆盖用环境变量, 默认目录相对 home 的各段)
TARGETS: dict[str, tuple[str, tuple[str, ...]]] = {
    "claude": ("CLAUDE_CODE_SKILLS_DIR", (".claude", "skills")),
    "opencode": ("OPENCODE_SKILLS_DIR", (".config", "opencode", "skills")),
}


def _home() -> Path:
    """home 解析单独成函数:测试可替换,不碰真实 ``~/.claude`` / ``~/.config``。"""
    return Path.home()


def target_dir(target: str) -> Path:
    """``target`` 的 skills 目录:环境变量优先,否则 home 下的默认路径。"""
    env_var, default_parts = TARGETS[target]
    override = os.environ.get(env_var)
    if override:
        return Path(override).expanduser()
    return _home().joinpath(*default_parts)


def install(targets: Iterable[str] = TARGETS.keys()) -> list[tuple[str, Path]]:
    """把 SKILL.md 写进各 ``targets`` 的 ``<skills 目录>/sift-guide/SKILL.md``。

    幂等:每次整文件覆写,升级后重跑即刷新。返回 ``[(target, 落盘路径), ...]``。
    SKILL.md 缺失(包数据没带上)时抛 FileNotFoundError,带可直接定位的原因。
    """
    if not SKILL_SOURCE.is_file():
        raise FileNotFoundError(
            f"sift-guide 技能源文件缺失: {SKILL_SOURCE} —— 包数据未随本次安装分发;"
            "pip 形态请重装(需带 sift/guide/SKILL.md);npm 形态删掉 ~/.cache/sift/venv 后重跑"
        )
    content = SKILL_SOURCE.read_text(encoding="utf-8")

    installed: list[tuple[str, Path]] = []
    for target in targets:
        if target not in TARGETS:
            raise ValueError(f"unknown guide target: {target!r} (expected one of {', '.join(TARGETS)})")
        skill_dir = target_dir(target) / SKILL_NAME
        skill_dir.mkdir(parents=True, exist_ok=True)
        skill_file = skill_dir / "SKILL.md"
        skill_file.write_text(content, encoding="utf-8")
        installed.append((target, skill_file))
    return installed
