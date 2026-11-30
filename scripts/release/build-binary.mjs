// 把当前源码打成一个目标的 PyInstaller 单文件,并就地冒烟。
//
//   node scripts/release/build-binary.mjs [--target linux-x64] [--python python3] [--out dist]
//
// 不指定 --target = 打宿主平台(PR CI / 本地验证用);5 平台全量由 GitHub Actions 矩阵
// 调用本脚本完成——PyInstaller 不能交叉编译,每个目标都在对应架构的 runner 上打。
//
// 产物:<out>/<target>/sift(.exe);中间文件在 build/pyinstaller/<target>/。同一份产物喂两条分发线:
// npm 平台包、GitHub Release 附件。
//
// --collect-data sift 不可省:sift 自带 6 个非 .py 数据文件(5 个报告模板 + defaults.yaml)
// 外加 sift-guide 的 SKILL.md。旧 release.yml 漏了它,打出的二进制 report 写出 63 字节的
// 「viewer.html not found」存根还返回 0、audit / eval 直接 FileNotFoundError。构建后按清单
// 核对归档内容,缺一即失败。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TARGETS, targetByName, targetFor } from '../../lib/targets.mjs'
import { run } from './util.mjs'
import { readVersions } from './version.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// 二进制内必须带上的包数据(相对包根 sift/)
export const REQUIRED_BUNDLE_DATA = [
  'config/defaults.yaml',
  'guide/SKILL.md',
  'reporting/templates/audit-report.html',
  'reporting/templates/coverage-report.html',
  'reporting/templates/critique-report.html',
  'reporting/templates/trigger-report.html',
  'reporting/templates/viewer.html',
]

const PYINSTALLER_SPEC = 'pyinstaller>=6,<7'

function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function usage() {
  console.error('Usage: node scripts/release/build-binary.mjs [--target <name>] [--python <bin>] [--out <dir>]')
  console.error(`Targets: ${TARGETS.map((target) => target.name).join(', ')} (default: host)`)
}

if (process.argv.includes('--help')) {
  usage()
  process.exit(0)
}

const targetName = readArg('--target')
const outDir = path.resolve(root, readArg('--out') ?? 'dist')
const target = targetName ? targetByName(targetName) : targetFor(process.platform, process.arch)
if (!target) {
  console.error(`host ${process.platform}-${process.arch} has no release target; pass --target is not possible for cross builds`)
  process.exit(2)
}
const python = readArg('--python') ?? process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
const versions = readVersions(root)
if (versions.package !== versions.python) {
  console.error(`[build-binary] package.json (${versions.package}) != src/sift/__init__.py (${versions.python})`)
  process.exit(1)
}

// 工作目录与产物目录分开:dist/ 下只留 <target>/sift,CI 才能把 5 个矩阵任务的产物原样合并
const workDir = path.resolve(root, 'build', 'pyinstaller', target.name)
const targetDir = path.join(outDir, target.name)
const binary = path.join(targetDir, target.binary)
fs.rmSync(workDir, { recursive: true, force: true })
fs.rmSync(targetDir, { recursive: true, force: true })
fs.mkdirSync(workDir, { recursive: true })

console.log(`[build-binary] target=${target.name} python=${python} version=${versions.python}`)
run(python, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', '-r', 'requirements.lock', PYINSTALLER_SPEC], {
  cwd: root,
  timeout: 900_000,
})
run(
  python,
  [
    '-m', 'PyInstaller',
    '--onefile',
    '--name', 'sift',
    '--paths', 'src',
    '--collect-data', 'sift',
    '--distpath', targetDir,
    '--workpath', workDir,
    '--specpath', workDir,
    '--clean',
    '--noconfirm',
    'run.py',
  ],
  { cwd: root, timeout: 900_000, stdio: 'inherit' },
)
if (!fs.existsSync(binary)) {
  console.error(`[build-binary] PyInstaller reported success but ${binary} is missing`)
  process.exit(1)
}

// 归档内容核对:数据文件必须在二进制里(见文件头说明)
const listing = run(python, ['-m', 'PyInstaller.utils.cliutils.archive_viewer', '--list', '--brief', binary], {
  cwd: root,
  timeout: 300_000,
  maxBuffer: 256 * 1024 * 1024,
})
const missing = REQUIRED_BUNDLE_DATA.filter((entry) => !listing.split(/\r?\n/).some((line) => line.trim().replace(/^['"]|['"]$/g, '') === `sift/${entry}`))
if (missing.length > 0) {
  console.error(`[build-binary] data files missing from the frozen bundle: ${missing.join(', ')}`)
  process.exit(1)
}
console.log(`[build-binary] bundle data OK (${REQUIRED_BUNDLE_DATA.length} files)`)

// 冒烟:隔离 HOME,绝不碰真实的 ~/.claude / ~/.cache/sift
const smokeHome = fs.mkdtempSync(path.join(os.tmpdir(), `sift-smoke-${target.name}-`))
try {
  const smoke = spawnSync(
    process.execPath,
    ['scripts/release/smoke-binary.mjs', binary, '--version', versions.python],
    { cwd: root, stdio: 'inherit', env: { ...process.env, SIFT_SMOKE_HOME: smokeHome } },
  )
  if (smoke.error) throw smoke.error
  if (smoke.status !== 0) {
    console.error(`[build-binary] smoke failed for ${target.name}`)
    process.exit(smoke.status ?? 1)
  }
} finally {
  fs.rmSync(smokeHome, { recursive: true, force: true })
}

console.log(`[build-binary] ${binary} (${(fs.statSync(binary).size / 1048576).toFixed(1)} MB)`)
