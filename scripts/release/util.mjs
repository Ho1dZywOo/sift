// 发布脚本公共件:子进程调用。所有脚本统一经这里跑外部命令——失败即抛,带上完整输出。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

// 在哪都要能调到 npm:Windows 上 npm 是 .cmd 垫片,Node 18.20+/20.12+ 起不带 shell 直接 spawn 会报 EINVAL。
// 优先用 node 直接跑 npm 的 cli.js(路径取自 npm_execpath,或 node 安装目录旁的 npm),都没有再退到 shell。
export function npmInvocation() {
  if (process.platform !== 'win32') return { command: 'npm', args: [] }
  const cli = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')].find((file) => file && fs.existsSync(file))
  return cli ? { command: process.execPath, args: [cli] } : { command: 'npm.cmd', args: [], shell: true }
}

export function run(command, args, { cwd, env, timeout = 300_000, maxBuffer = 64 * 1024 * 1024, stdio } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    timeout,
    maxBuffer,
    ...(stdio ? { stdio } : { encoding: 'utf8' }),
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr]
      .filter((part) => typeof part === 'string' && part.trim())
      .join('\n')
      .trim()
    throw new Error(`${command} ${args.join(' ')} failed with exit ${result.status}${detail ? `\n${detail}` : ''}`)
  }
  return stdio ? result : result.stdout.trim()
}

// 不抛的版本:调用方按 status 自行判定(探测「包是否已存在」这类预期内的非零退出)
export function capture(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024, ...options })
}

export function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

// 跑 sift 做冒烟 / 安装校验时给子进程的环境补充。帮助文本由 rich 按控制台宽度排版,窄终端下长选项名
// 会被截成「--transcr…」;断言的是选项存在,不是排版。runner 上没有 tty,宽度取自 os.get_terminal_size(),
// 不可控,所以固定。
export const SMOKE_COLUMNS = '120'

// 「audit --help 可达且带 --transcript」——insight 直接调用的入口,install-check 在这里断言。通过返回 null,否则返回一行原因。
// 原因里带去 ANSI、压缩留白后的实际输出:rich 的 Traceback 面板留白极多,不压缩的话异常行会被截掉。
export function auditHelpProblem(result) {
  const text = `${result.stdout}${result.stderr}`.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  if (result.status === 0 && text.includes('--transcript')) return null
  const width = text.split(/\r?\n/).reduce((max, line) => Math.max(max, line.length), 0)
  const excerpt = text.replace(/\s+/g, ' ').trim().slice(0, 600)
  return `exit ${result.status}, rendered width ${width}, output ${JSON.stringify(excerpt)}`
}

// 预期内的失败(版本不一致、tag 不对、registry 冲突……)给维护者一行原因,不给堆栈——
// 这些脚本的读者是 CI 日志里的人。真正的 bug 不经此处,仍是 Node 默认的完整堆栈。
export function fail(message) {
  console.error(`[release] ${message}`)
  process.exit(1)
}
