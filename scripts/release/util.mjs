// 发布脚本公共件:子进程调用。所有脚本统一经这里跑外部命令——失败即抛,带上完整输出。

import { spawnSync } from 'node:child_process'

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

// 预期内的失败(版本不一致、tag 不对、registry 冲突……)给维护者一行原因,不给堆栈——
// 这些脚本的读者是 CI 日志里的人。真正的 bug 不经此处,仍是 Node 默认的完整堆栈。
export function fail(message) {
  console.error(`[release] ${message}`)
  process.exit(1)
}
