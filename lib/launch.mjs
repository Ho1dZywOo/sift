// sift 真身的拉起。npm 包只含本启动器与 sift 的 wheel;Python 环境由 lib/python.mjs 在首次运行时准备好。
//
// 进程形态:本进程(node)= 启动器,sift = Python 子进程。三条必须守住的契约:
//   1. 透明:参数 / stdio / 退出码原样透传,调用方(insight 按裸名 spawn("sift"))感觉不到中间有一层。
//   2. 装完即用:首次运行自动准备好 Python 环境(见 lib/python.mjs)。sift-guide 技能由 sift 真身启动时自行同步。
//   3. 不留孤儿:调用方按 PID SIGKILL 本进程时信号到不了子进程。本进程经 SIFT_PARENT_PID 自报,
//      sift 侧的父进程死亡守卫(src/sift/parent_watch.py)发现父进程消失即自行退出;
//      能收到的信号(SIGINT / SIGTERM / SIGHUP)则在此转发。

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { resolveRuntime } from './python.mjs'

export { PythonError } from './python.mjs'

const nodeRequire = createRequire(import.meta.url)

// 本包所在目录与版本(两个品牌的目录名 / 包名不同,版本相同)
export function packageIdentity(nodeRequire_ = nodeRequire) {
  const packageDir = path.dirname(nodeRequire_.resolve('../package.json'))
  return { packageDir, version: nodeRequire_('../package.json').version }
}

export function resolveRuntimeForPackage(options = {}) {
  const { packageDir, version } = packageIdentity()
  return resolveRuntime({ packageDir, version, ...options })
}

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

// 启动器只做两件事:准备好 Python 环境(lib/python.mjs),把参数原样交给 sift 真身。
// sift-guide 技能的安装与更新不在这里做——sift 真身每次启动时自己同步(pip 与 npm 两种安装方式共用那份实现)。
export async function launch(args, { runtime = resolveRuntimeForPackage(), env = process.env } = {}) {
  const childEnv = { ...env, ...runtime.extraEnv, SIFT_PARENT_PID: String(process.pid) }
  return new Promise((resolve) => {
    const child = spawn(runtime.command, [...runtime.args, ...args], { stdio: 'inherit', env: childEnv })

    const handlers = new Map()
    const cleanup = () => {
      for (const [signal, handler] of handlers) process.removeListener(signal, handler)
      handlers.clear()
    }
    for (const signal of FORWARDED_SIGNALS) {
      const handler = () => {
        if (!child.killed) child.kill(signal)
      }
      handlers.set(signal, handler)
      process.on(signal, handler)
    }

    child.once('error', (error) => {
      cleanup()
      console.error(`sift: failed to start (${error.message})`)
      resolve(1)
    })
    child.once('close', (code, signal) => {
      cleanup()
      resolve(signal ? 128 + os.constants.signals[signal] : code ?? 1)
    })
  })
}
