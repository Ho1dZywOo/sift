// sift 的 wheel:构建与核对。npm 包里带的 Python 产物就是它——首次运行时启动器把它装进独立环境。
//
//   node scripts/release/wheel.mjs [--python <bin>] [--out python]
//
// 核对的是「wheel 里到底装了什么」,而不是「构建命令退出码为 0」:
//   - 包数据:src/sift 下全部非 .py 文件(报告模板 / defaults.yaml / sift-guide 的 SKILL.md)逐个在 wheel 里。
//     少一个不会在构建期报错,只会在用户跑 report / audit / eval 时才炸——GitHub Release 的二进制就这么坏过一次。
//   - 模块:src/sift 下全部 .py 文件逐个在 wheel 里。
//   - 入口:console script 仍是 sift.cli.main:main(输出流编码与父进程守卫都挂在 main())。
//   - 没有 __pycache__ / .pyc,除 sift/ 与 dist-info 外别无其它顶层目录。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MIN_PYTHON, meetsMinimum, probePython } from '../../lib/python.mjs'
import { pythonVersion } from './version.mjs'

export const WHEEL_DIR = 'python'

export function wheelName(version) {
  return `sift-${version}-py3-none-any.whl`
}

function walk(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.name !== '__pycache__')
    .flatMap((entry) => {
      const full = path.join(dir, entry.name)
      return entry.isDirectory() ? walk(full) : [full]
    })
}

// 仓内 src/sift 的源码清单(相对 src/,POSIX 分隔符),按「是否 .py」分两组
export function sourceFiles(root) {
  const sourceRoot = path.join(root, 'src')
  const files = walk(path.join(sourceRoot, 'sift')).map((file) => path.relative(sourceRoot, file).split(path.sep).join('/'))
  return { modules: files.filter((file) => file.endsWith('.py')).sort(), data: files.filter((file) => !file.endsWith('.py')).sort() }
}

function zipList(wheel, member, { run, python }) {
  const code = member
    ? 'import sys, zipfile; sys.stdout.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]).decode("utf-8"))'
    : 'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))'
  const result = run(python, ['-c', code, wheel, ...(member ? [member] : [])], { encoding: 'utf8', timeout: 120_000 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`cannot read ${wheel}${member ? `:${member}` : ''}: ${result.stderr}`)
  return result.stdout
}

// 返回问题清单;空数组 = 通过
export function wheelProblems(wheel, { root, version, run = spawnSync, python = 'python3' } = {}) {
  if (!fs.existsSync(wheel)) return [`missing wheel: ${wheel}`]
  const problems = []
  const { modules, data } = sourceFiles(root)
  if (data.length === 0) problems.push('src/sift contains no package data files — the check itself is broken')

  let entries
  try {
    // Windows 上 Python 文本模式的 stdout 把 \n 写成 \r\n,按行切时两种换行都要认
    entries = zipList(wheel, null, { run, python }).split(/\r?\n/).filter(Boolean)
  } catch (error) {
    return [`cannot read the wheel (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`]
  }
  if (path.basename(wheel) !== wheelName(version)) problems.push(`wheel name ${path.basename(wheel)} != ${wheelName(version)}`)
  const expected = [...modules, ...data]
  for (const file of expected) if (!entries.includes(file)) problems.push(`missing from wheel: ${file}`)
  for (const entry of entries.filter((entry) => entry.includes('__pycache__') || entry.endsWith('.pyc'))) problems.push(`bytecode must not ship: ${entry}`)
  const allowedTop = new Set(['sift', `sift-${version}.dist-info`])
  for (const top of new Set(entries.map((entry) => entry.split('/')[0]))) {
    if (!allowedTop.has(top)) problems.push(`unexpected top-level entry in wheel: ${top}/`)
  }
  try {
    const entryPoints = zipList(wheel, `sift-${version}.dist-info/entry_points.txt`, { run, python })
    if (!/^\s*sift\s*=\s*sift\.cli\.main:main\s*$/m.test(entryPoints)) problems.push('console script must stay sift = sift.cli.main:main')
  } catch (error) {
    problems.push(`cannot read entry_points.txt from the wheel (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`)
  }
  try {
    const metadata = zipList(wheel, `sift-${version}.dist-info/METADATA`, { run, python })
    // License-File 只说明正文随包,下游(PyPI / 包管理器)读的是 License / License-Expression 字段
    if (!/^(License|License-Expression): Apache-2\.0$/m.test(metadata)) {
      problems.push('wheel METADATA must declare Apache-2.0 via License or License-Expression')
    }
  } catch (error) {
    problems.push(`cannot read METADATA from the wheel (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`)
  }
  return problems
}

// 构建:在仓库根目录 `pip wheel --no-deps`。前后都清掉 in-tree 构建残留(build/ 与 egg-info):
// 残留的 build/lib 会被下一次构建原样打进 wheel,已删除的模块就这样「复活」。
export function buildWheel({ root, outDir = path.join(root, WHEEL_DIR), python, env = process.env, run = spawnSync } = {}) {
  const probe = probePython(run, python)
  if (!probe || !meetsMinimum(probe)) {
    throw new Error(`building the wheel needs Python ${MIN_PYTHON.join('.')}+ (got ${python})`)
  }
  const cleanup = () => {
    fs.rmSync(path.join(root, 'build'), { recursive: true, force: true })
    for (const entry of fs.readdirSync(path.join(root, 'src'))) {
      if (entry.endsWith('.egg-info')) fs.rmSync(path.join(root, 'src', entry), { recursive: true, force: true })
    }
  }
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })
  cleanup()
  const result = run(python, ['-m', 'pip', 'wheel', '--no-deps', '--disable-pip-version-check', '--no-input', '--progress-bar', 'off', '--wheel-dir', outDir, root], {
    cwd: root, env: { ...env, PIP_DISABLE_PIP_VERSION_CHECK: '1' }, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024,
  })
  cleanup()
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`pip wheel failed (exit ${result.status})\n${[result.stdout, result.stderr].filter(Boolean).join('\n').trim().split('\n').slice(-25).join('\n')}`)
  }
  return path.join(outDir, fs.readdirSync(outDir).find((file) => file.endsWith('.whl')) ?? (() => { throw new Error('pip wheel produced no .whl') })())
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const readArg = (name) => {
    const index = process.argv.indexOf(name)
    return index >= 0 ? process.argv[index + 1] : undefined
  }
  if (process.argv.includes('--help')) {
    console.error('Usage: node scripts/release/wheel.mjs [--python <interpreter>] [--out <dir>]')
    process.exit(0)
  }
  const python = readArg('--python') ?? process.env.SIFT_BUILD_PYTHON ?? 'python3'
  const version = pythonVersion(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version)
  try {
    const wheel = buildWheel({ root, outDir: readArg('--out') ? path.resolve(root, readArg('--out')) : undefined, python })
    const problems = wheelProblems(wheel, { root, version, python })
    for (const problem of problems) console.error(`[build-wheel] ${problem}`)
    if (problems.length > 0) process.exit(1)
    const { modules, data } = sourceFiles(root)
    console.log(`[build-wheel] ${path.relative(root, wheel)} (${modules.length} modules, ${data.length} data files, ${fs.statSync(wheel).size} bytes)`)
  } catch (error) {
    console.error(`[build-wheel] ${error.message}`)
    process.exit(1)
  }
}
