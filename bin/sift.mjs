#!/usr/bin/env node
// `sift` 命令:全局安装 npm 主包(双品牌任一)后,PATH 上的 `sift` 指向本文件。
// 薄入口:定位与拉起的逻辑在 lib/launch.mjs。

import { LaunchError, launch } from '../lib/launch.mjs'

try {
  process.exitCode = await launch(process.argv.slice(2))
} catch (error) {
  console.error(`sift: ${error instanceof LaunchError ? error.message : `failed to start (${error.message})`}`)
  process.exitCode = 1
}
