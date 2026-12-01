"""进程输出流的编码:保证 sift 写中文不会因为流编码而崩。

sift 的输出(帮助、结论、进度)大量中文。Windows 上 stdout / stderr 是管道或重定向到文件时
(被别的程序调用、``> out.txt``),Python 用本地代码页(如 cp1252),写一个中文就
``UnicodeEncodeError``——rich 会原样抛出,整个命令以 Traceback 退出。控制台直连时
PEP 528 本来就是 UTF-8,所以这个问题只在「被调用」的场合出现,交互使用时看不出来。
"""

import sys


def _is_utf8(stream) -> bool:
    encoding = getattr(stream, "encoding", None) or ""
    return encoding.lower().replace("-", "") == "utf8"


def ensure_utf8_streams() -> None:
    """stdout / stderr 不是 UTF-8 时改成 UTF-8;已经是 UTF-8 的流原样不动。

    等价于 Python UTF-8 模式对输出流的处理:消费方(insight、agent、重定向的文件)按 UTF-8 读。
    ``errors`` 设为 backslashreplace,文件名里经 surrogateescape 得到的孤立代理字符也不会让输出中断。
    """
    for stream in (sys.stdout, sys.stderr):
        if _is_utf8(stream):
            continue
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="backslashreplace")
