// sift 真身的拉起。npm 包只含本启动器与 sift 的 wheel;Python 环境由 lib/python.mjs 在首次运行时准备好。
//
// 进程形态:本进程(node)= 启动器,sift = Python 子进程。三条必须守住的契约:
//   1. 透明:参数 / stdio / 退出码原样透传,调用方(insight 按裸名 spawn("sift"))感觉不到中间有一层。
//   2. 装完即用:首次运行自动准备好 Python 环境(见 lib/python.mjs)并装好 sift-guide 技能(见下方 ensureGuide)。
//   3. 不留孤儿:调用方按 PID SIGKILL 本进程时信号到不了子进程。本进程经 SIFT_PARENT_PID 自报,
//      sift 侧的父进程死亡守卫(src/sift/parent_watch.py)发现父进程消失即自行退出;
//      能收到的信号(SIGINT / SIGTERM / SIGHUP)则在此转发。

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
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

// ---- 首次运行即装好 sift-guide(「装完即用」)----
// 不走 npm postinstall:npm 12 起依赖的安装脚本默认被拦截(allowScripts),--ignore-scripts 也会跳过。
// 这里在第一次拉起 sift 真身前补上,任何安装方式都成立。
// 只做一次:成功后落一个标记文件——用户之后删掉技能不会被反复装回,想重装用 `sift guide install`。
// 关闭:SIFT_GUIDE=off。提示只写 stderr:stdout 可能被调用方(insight)逐行解析,不能污染。
export const GUIDE_STAMP = path.join(os.homedir(), '.cache', 'sift', 'guide-installed')

export function ensureGuide({ runtime, env = process.env, stamp = GUIDE_STAMP, warn = console.error } = {}) {
  if (env.SIFT_GUIDE === 'off' || existsSync(stamp)) return Promise.resolve(false)
  return new Promise((resolve) => {
    const child = spawn(runtime.command, [...runtime.args, 'guide', 'install'], {
      stdio: ['ignore', 'ignore', 'ignore'],
      env: { ...env, ...runtime.extraEnv },
    })
    const failed = () => {
      warn('sift: could not install the sift-guide skill automatically; run `sift guide install` (set SIFT_GUIDE=off to stop trying)')
      resolve(false)
    }
    child.once('error', failed)
    child.once('close', (code) => {
      if (code !== 0) return failed()
      // guide 已经装好,落标记失败(缓存目录被 sudo 跑成 root 属主 / 磁盘满)不该打死启动器:
      // 标记写不进顶多下次再装一次(guide install 幂等),命令本身必须照常拉起。
      try {
        mkdirSync(path.dirname(stamp), { recursive: true })
        writeFileSync(stamp, `${new Date().toISOString()}\n`)
      } catch {
        // 忽略:只丢一次幂等标记,不阻断真身
      }
      warn('sift: sift-guide skill installed for Claude Code and opencode (SIFT_GUIDE=off disables this)')
      resolve(true)
    })
  })
}

export async function launch(args, { runtime = resolveRuntimeForPackage(), env = process.env, guide = ensureGuide } = {}) {
  const childEnv = { ...env, ...runtime.extraEnv, SIFT_PARENT_PID: String(process.pid) }
  // 显式的 `sift guide ...` 自己就是安装动作,不再先补一次
  if (args[0] !== 'guide') await guide({ runtime, env: childEnv })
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
