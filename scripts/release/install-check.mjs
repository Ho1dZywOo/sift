// 「装完即用」的安装验证:把主包真实地 npm install -g 一次(本地 tgz 或 registry),再核对四件事。
// smoke-install(打包后)与 verify-registry(发布后)共用,断言只有一份。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BINARY_DIR, platformPackage, targetFor } from '../../lib/targets.mjs'
import { REGISTRY } from './registry.mjs'
import { SMOKE_COLUMNS, auditHelpProblem } from './util.mjs'

export const SKILL_NAME = 'sift-guide'

export function makeSandbox(label) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `sift-${label}-`))
  const prefix = path.join(temp, 'prefix')
  const home = path.join(temp, 'home')
  const cache = path.join(temp, 'npm-cache')
  for (const dir of [prefix, home, cache]) fs.mkdirSync(dir, { recursive: true })
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    COLUMNS: SMOKE_COLUMNS,
    npm_config_audit: 'false',
    npm_config_cache: cache,
    npm_config_fund: 'false',
    npm_config_registry: REGISTRY,
    npm_config_update_notifier: 'false',
  }
  return { temp, prefix, home, cache, env, cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) }
}

export function npmInstall(sandbox, specs, { global, prefix = sandbox.prefix, preferOnline = false } = {}) {
  const args = ['install', ...(global ? ['--global'] : []), '--prefix', prefix, ...specs, '--no-audit', '--no-fund', '--no-package-lock', preferOnline ? '--prefer-online' : '--prefer-offline']
  const result = spawnSync('npm', args, { cwd: sandbox.temp, env: sandbox.env, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed with exit ${result.status}\n${[result.stdout, result.stderr].filter(Boolean).join('\n').trim()}`)
  return result
}

export function launcherPath(prefix) {
  return process.platform === 'win32' ? path.join(prefix, 'sift.cmd') : path.join(prefix, 'bin', 'sift')
}

// 已安装的平台包目录:全局安装时 npm 把主包依赖嵌套在主包目录下;防御性地也认提升到顶层的布局
export function findPlatformPackage(prefix, packageName) {
  const win32 = process.platform === 'win32'
  const roots = win32
    ? [path.join(prefix, 'node_modules')]
    : [path.join(prefix, 'lib', 'node_modules')]
  const candidates = [
    ...roots.map((root) => path.join(root, packageName)),
    ...roots.map((root) => path.join(root, 'context-sift', 'node_modules', packageName)),
    ...roots.map((root) => path.join(root, 'cannbot-sift', 'node_modules', packageName)),
  ]
  return candidates.find((dir) => fs.existsSync(path.join(dir, BINARY_DIR))) ?? null
}

export function assertInstalled({ sandbox, prefix = sandbox.prefix, version, label }) {
  const launcher = launcherPath(prefix)
  const run = (args) =>
    spawnSync(launcher, args, { cwd: sandbox.temp, env: sandbox.env, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
  const problems = []

  if (!fs.existsSync(launcher)) throw new Error(`${label}: launcher not linked at ${launcher}`)

  // 1. 命令可用,版本来自二进制内嵌的 __version__。只看 stdout:首次运行的 sift-guide 提示按设计
  //    只写 stderr(stdout 可能被 insight 逐行解析,必须保持干净)
  const versionOut = run(['--version'])
  const versionText = versionOut.stdout.trim()
  if (versionOut.status !== 0 || versionText !== `sift ${version}`) {
    problems.push(`sift --version: exit ${versionOut.status}, stdout ${JSON.stringify(versionText)} (expected "sift ${version}")`)
  }
  if (versionOut.stdout.includes('sift-guide')) problems.push('sift --version: first-run notice leaked into stdout')

  // 2. 首次运行(上面那次 --version)已自动把 sift-guide 装进两处 skills 目录并落下「已装」标记——
  //    用户装完不需要再做任何事;标记在,之后不会被反复装回
  const hostTarget = targetFor(process.platform, process.arch)
  const skillFiles = [path.join(sandbox.home, '.claude', 'skills', SKILL_NAME, 'SKILL.md'), path.join(sandbox.home, '.config', 'opencode', 'skills', SKILL_NAME, 'SKILL.md')]
  for (const file of skillFiles) {
    if (!fs.existsSync(file) || fs.statSync(file).size < 1000) problems.push(`sift-guide not installed on first run: ${file}`)
  }
  const stamp = path.join(sandbox.home, '.cache', 'sift', 'guide-installed')
  if (!fs.existsSync(stamp)) problems.push(`guide-installed stamp missing: ${stamp}`)

  // 3. 宿主平台的平台包经 optionalDependencies 真实落地
  const hostPackage = hostTarget ? platformPackage(hostTarget) : null
  const platformDir = hostPackage ? findPlatformPackage(prefix, hostPackage) : null
  if (!platformDir) problems.push(`platform package ${hostPackage ?? '(unsupported host)'} was not installed under ${prefix}`)

  // 4. insight 直接调用的入口经启动器可达
  const auditHelpProblemText = auditHelpProblem(run(['audit', '--help']))
  if (auditHelpProblemText !== null) {
    problems.push(`sift audit --help via launcher: ${auditHelpProblemText}`)
  }

  if (problems.length > 0) throw new Error(`${label}:\n  ${problems.join('\n  ')}`)
  console.log(`[install-check] ${label}: sift ${version} OK, guide auto-installed, ${path.basename(platformDir)} resolved`)
}
