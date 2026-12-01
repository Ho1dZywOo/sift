import typer
from rich.console import Console

from sift import __version__, parent_watch, stdio

app = typer.Typer(
    name="sift",
    help="评测 skill / agent 的能力 + 审计 skill / agent / 编排者的执行遵循性。",
    no_args_is_help=True,
)
console = Console()


def main() -> None:
    """进程入口:pip 的 console script 与 PyInstaller 的 run.py 都调它,再交给 typer。

    输出流编码必须在这里设好,不能放进上面的 callback——那条路径只在 typer 开始调用回调时才走到,
    而顶层 ``sift --help`` 也是中文,且不经过回调。
    """
    stdio.ensure_utf8_streams()
    app()


def _version(value: bool):
    if value:
        console.print(f"sift {__version__}")
        raise typer.Exit()


@app.callback()
def _group_callback(
    version: bool = typer.Option(None, "--version", callback=_version, is_eager=True, help="Show version."),
):
    # 每个子命令都经过本 callback:被 npm 启动器拉起时在此挂上父进程死亡守卫。
    parent_watch.start()
