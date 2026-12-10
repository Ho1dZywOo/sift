// 「装完即用」的安装验证:把主包真实地 npm install -g 一次(本地 tgz 或 registry),再核对几件事。
// smoke-install(打包后)与 verify-registry(发布后)共用,断言只有一份。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { STATE_FILE } from '../../lib/python.mjs'
import { REGISTRY } from './registry.mjs'
import { SMOKE_COLUMNS, auditHelpProblem, npmInvocation } from './util.mjs'

export const SKILL_NAME = 'sift-guide'

// sift-guide 的两处落点与状态文件(路径规则与 src/sift/guide/__init__.py 保持一致:状态文件按文件路径记下写入内容的摘要)
export const guideSkillFiles = (home) => ['.claude', path.join('.config', 'opencode')].map((dir) => path.join(home, dir, 'skills', SKILL_NAME, 'SKILL.md'))
export const guideStateFile = (home) => path.join(home, '.cache', 'sift', 'guide.json')
export function readGuideState(home) {
  const file = guideStateFile(home)
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
}
// 首次运行包含「建环境 + 装依赖」,要访问 PyPI,给足时间
const FIRST_RUN_TIMEOUT_MS = 15 * 60_000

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
  const npm = npmInvocation()
  const result = spawnSync(npm.command, [...npm.args, ...args], { cwd: sandbox.temp, env: sandbox.env, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024, shell: npm.shell })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed with exit ${result.status}\n${[result.stdout, result.stderr].filter(Boolean).join('\n').trim()}`)
  return result
}

export function launcherPath(prefix) {
  return process.platform === 'win32' ? path.join(prefix, 'sift.cmd') : path.join(prefix, 'bin', 'sift')
}

// Windows 上全局安装出来的 sift 是 .cmd 垫片,Node 不带 shell 直接 spawn 会 EINVAL:要经 shell 跑。
// 参数都是不含空格的固定值(--version / audit / --help),没有引号问题。
export const LAUNCHER_SPAWN = process.platform === 'win32' ? { shell: true } : {}

// 首次运行准备好的 Python 环境(sandbox 的 HOME 下):状态文件 + 装进去的 sift 的包数据
export function provisionedEnvironment(sandbox, version) {
  const dir = path.join(sandbox.home, '.cache', 'sift', 'venv', version)
  const statePath = path.join(dir, STATE_FILE)
  if (!fs.existsSync(statePath)) return { dir, state: null }
  return { dir, state: JSON.parse(fs.readFileSync(statePath, 'utf8')) }
}

export function assertInstalled({ sandbox, prefix = sandbox.prefix, version, label }) {
  const launcher = launcherPath(prefix)
  const run = (args, extraEnv = {}) =>
    spawnSync(launcher, args, { cwd: sandbox.temp, env: { ...sandbox.env, ...extraEnv }, encoding: 'utf8', timeout: FIRST_RUN_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, ...LAUNCHER_SPAWN })
  const problems = []

  if (!fs.existsSync(launcher)) throw new Error(`${label}: launcher not linked at ${launcher}`)

  // 1. 首次运行:自动准备好 Python 环境,命令可用,版本来自装进去的 __version__。
  //    只看 stdout:首次运行的准备提示与 sift-guide 提示按设计只写 stderr(stdout 可能被 insight 逐行解析,必须保持干净)
  const first = run(['--version'])
  const versionText = (first.stdout ?? '').trim()
  if (first.status !== 0 || versionText !== `sift ${version}`) {
    throw new Error(`${label}: first run: sift --version → exit ${first.status}, stdout ${JSON.stringify(versionText)}\n${(first.stderr ?? '').slice(-1500)}`)
  }
  if (/first run|sift-guide/.test(first.stdout)) problems.push('sift --version: first-run notices leaked into stdout')
  if (!/first run/.test(first.stderr ?? '')) problems.push('first run did not announce the Python setup on stderr')
  if (!/sift-guide/.test(first.stderr ?? '')) problems.push('first run did not announce the sift-guide sync on stderr')

  // 2. 环境确实建好了:状态文件记录的是本版本;装进去的 sift 带全包数据(报告模板 / 默认配置 / SKILL.md)
  const { dir, state } = provisionedEnvironment(sandbox, version)
  if (!state) {
    problems.push(`Python environment was not provisioned: ${dir}`)
  } else {
    if (state.version !== version) problems.push(`environment state version ${state.version} != ${version}`)
    const dataCheck = spawnSync(state.python, ['-c', [
      'import pathlib, sys, sift',
      "root = pathlib.Path(sift.__file__).parent",
      "need = ['config/defaults.yaml', 'guide/SKILL.md', 'reporting/templates/audit-report.html', 'reporting/templates/coverage-report.html', 'reporting/templates/critique-report.html', 'reporting/templates/trigger-report.html', 'reporting/templates/viewer.html']",
      "missing = [n for n in need if not (root / n).is_file()]",
      'print(sift.__version__, "missing:", *missing)',
      'sys.exit(1 if missing else 0)',
    ].join('; ')], { encoding: 'utf8', timeout: 120_000, env: state.script ? sandbox.env : { ...sandbox.env, PYTHONPATH: state.purelib } })
    if (dataCheck.status !== 0 || !dataCheck.stdout.startsWith(version)) {
      problems.push(`installed sift is incomplete: exit ${dataCheck.status}, ${JSON.stringify((dataCheck.stdout + dataCheck.stderr).trim().slice(0, 400))}`)
    }
  }
  if (fs.existsSync(`${dir}.lock`)) problems.push(`provisioning lock was not released: ${dir}.lock`)

  // 3. 首次运行已把 sift-guide 同步到两处 skills 目录,并在状态文件里记下写入的内容——用户装完不需要再做任何事
  //    (升级后的更新、用户改动与删除的处理见 smoke-install.mjs)
  for (const file of guideSkillFiles(sandbox.home)) {
    if (!fs.existsSync(file) || fs.statSync(file).size < 1000) problems.push(`sift-guide not installed on first run: ${file}`)
  }
  if (Object.keys(readGuideState(sandbox.home)).length !== 2) problems.push(`guide state file does not record both skills: ${guideStateFile(sandbox.home)}`)

  // 4. 第二次运行直接拉起:不再有准备提示,环境目录没被动过
  const statePath = path.join(dir, STATE_FILE)
  const before = fs.existsSync(statePath) ? fs.statSync(statePath).mtimeMs : null
  const second = run(['--version'])
  if (second.status !== 0 || (second.stdout ?? '').trim() !== `sift ${version}`) problems.push(`second run: sift --version → exit ${second.status}, ${JSON.stringify((second.stdout ?? '').trim())}`)
  if (/first run/.test(second.stderr ?? '')) problems.push('second run repeated the Python setup')
  if (/sift-guide/.test(second.stderr ?? '')) problems.push('second run repeated the sift-guide notice')
  if (before !== null && fs.statSync(statePath).mtimeMs !== before) problems.push('second run re-provisioned the Python environment')

  // 5. insight 直接调用的入口经启动器可达
  const auditHelpProblemText = auditHelpProblem(run(['audit', '--help']))
  if (auditHelpProblemText !== null) problems.push(`sift audit --help via launcher: ${auditHelpProblemText}`)

  if (problems.length > 0) throw new Error(`${label}:\n  ${problems.join('\n  ')}`)
  console.log(`[install-check] ${label}: sift ${version} OK (${state?.mode} environment), guide synced`)
}
