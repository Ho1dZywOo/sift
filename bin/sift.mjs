#!/usr/bin/env node
// `sift` 命令:全局安装本包(任一品牌)后,PATH 上的 `sift` 指向本文件。
// 薄入口:Python 环境的准备与真身的拉起都在 lib/launch.mjs / lib/python.mjs。

import { PythonError, launch } from '../lib/launch.mjs'

try {
  process.exitCode = await launch(process.argv.slice(2))
} catch (error) {
  // 预期内的失败(没有可用的 Python、首次准备环境时网络不通)给用户一段能照着做的说明,不给堆栈
  console.error(`sift: ${error instanceof PythonError ? error.message : `failed to start (${error.message})`}`)
  process.exitCode = 1
}
