// sift 真身的定位与拉起。npm 包只含本启动器与平台包里的预编译二进制——用户机器不需要 Python。
//
// 进程形态:本进程(node)= 启动器,二进制 = 子进程。两条必须守住的契约:
//   1. 透明:参数 / stdio / 退出码原样透传,调用方(insight 按裸名 spawn("sift"))感觉不到中间有一层。
//   2. 装完即用:首次运行自动装好 sift-guide 技能(见下方 ensureGuide)。
//   3. 不留孤儿:调用方按 PID SIGKILL 本进程时信号到不了子进程。本进程经 SIFT_PARENT_PID 自报,
//      sift 侧的父进程死亡守卫(src/sift/parent_watch.py)发现父进程消失即自行退出;
//      能收到的信号(SIGINT / SIGTERM / SIGHUP)则在此转发。

import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { createRequire } from 'node:module'
import path from 'node:path'
import { BINARY_DIR, TARGETS, platformPackage, targetFor } from './targets.mjs'

export class LaunchError extends Error {}

// npm 包理论上保留可执行位,但 7zip-bin 的 tarball 以 0644 分发过 7za(insight 修过这个坑)——
// 启动前自检自愈,而不是等 spawn 报一个 status=null 的 EACCES。
export function ensureExecutable(file) {
  if (process.platform === 'win32') return
  const { mode } = statSync(file)
  if ((mode & 0o111) !== 0) return
  try {
    chmodSync(file, mode | 0o111)
  } catch {
    // 只读文件系统等:交给 spawn 报错
  }
}

export function resolveBinary(
  osName = process.platform,
  arch = process.arch,
  nodeRequire = createRequire(import.meta.url),
) {
  const target = targetFor(osName, arch)
  if (!target) {
    throw new LaunchError(
      `no prebuilt sift for ${osName}-${arch}. Supported: ${TARGETS.map((t) => t.name).join(', ')}. ` +
        'Install from source instead: https://github.com/guixu-labs/sift',
    )
  }
  const packageName = platformPackage(target)
  let packageDir
  try {
    packageDir = path.dirname(nodeRequire.resolve(`${packageName}/package.json`))
  } catch {
    throw new LaunchError(
      `platform package ${packageName} is not installed (it is an optionalDependency of this package). ` +
        `Reinstall with npm, or install it explicitly: npm i -g ${packageName}`,
    )
  }
  const binary = path.join(packageDir, BINARY_DIR, target.binary)
  if (!existsSync(binary)) {
    throw new LaunchError(`sift binary is missing from ${packageName}: ${binary}`)
  }
  ensureExecutable(binary)
  return binary
}

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

// ---- 首次运行即装好 sift-guide(「装完即用」)----
// 不走 npm postinstall:npm 12 起依赖的安装脚本默认被拦截(allowScripts),--ignore-scripts 也会跳过。
// 这里在第一次拉起 sift 真身前补上,任何安装方式都成立。
// 只做一次:成功后落一个标记文件——用户之后删掉技能不会被反复装回,想重装用 `sift guide install`。
// 关闭:SIFT_GUIDE=off。提示只写 stderr:stdout 可能被调用方(insight)逐行解析,不能污染。
export const GUIDE_STAMP = path.join(os.homedir(), '.cache', 'sift', 'guide-installed')

export function ensureGuide({ binary, env = process.env, stamp = GUIDE_STAMP, warn = console.error } = {}) {
  if (env.SIFT_GUIDE === 'off' || existsSync(stamp)) return Promise.resolve(false)
  return new Promise((resolve) => {
    const child = spawn(binary, ['guide', 'install'], { stdio: ['ignore', 'ignore', 'ignore'], env })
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

export async function launch(args, { env = process.env, binary = resolveBinary(), guide = ensureGuide } = {}) {
  // 显式的 `sift guide ...` 自己就是安装动作,不再先补一次
  if (args[0] !== 'guide') await guide({ binary, env })
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      stdio: 'inherit',
      env: { ...env, SIFT_PARENT_PID: String(process.pid) },
    })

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
