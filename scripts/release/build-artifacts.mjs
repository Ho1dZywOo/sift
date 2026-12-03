// 组装 npm 发布产物(tgz)。与平台无关:不需要预编译,任何一台装了 Node 的机器都能出全套产物。
//
//   node scripts/release/build-artifacts.mjs [--out release-artifacts]
//
// 产物(共 2 个 tgz):
//   context-sift-<v>.tgz        主包:bin/sift.mjs + lib(无任何安装脚本)+ python/sift-<v>-py3-none-any.whl
//   cannbot-sift-<v>.tgz        cannbot 品牌的主包:与 context-sift 的文件完全相同,只有 package.json
//                                里的包名 / 描述 / 关键词不同
//
// wheel 不在这里构建(见 scripts/release/wheel.mjs),但在这里核对:版本对不上、包数据缺项都不能进 tgz。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pythonVersion, readVersions, versionsInSync } from './version.mjs'
import { WHEEL_DIR, wheelName, wheelProblems } from './wheel.mjs'
import { npmInvocation } from './util.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const STAGING_ROOT = path.join(root, '.npm-dist')

function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

if (process.argv.includes('--help')) {
  console.error('Usage: node scripts/release/build-artifacts.mjs [--out <dir>] [--python <interpreter for the wheel check>]')
  process.exit(0)
}

const outDir = path.resolve(root, readArg('--out') ?? 'release-artifacts')
const checkPython = readArg('--python') ?? process.env.SIFT_BUILD_PYTHON ?? 'python3'

const versions = readVersions(root)
if (!versionsInSync(versions)) {
  console.error(`[build-artifacts] version out of sync: package.json=${versions.package} src/sift/__init__.py=${versions.python} pyproject.toml=${versions.pyproject}`)
  process.exit(1)
}
const version = versions.package
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

// wheel 必须是当前版本、且带全包数据——先于打包核对,别等 smoke-install 在全新安装里才发现
const wheel = path.join(root, WHEEL_DIR, wheelName(pythonVersion(version)))
const wheelIssues = wheelProblems(wheel, { root, version: pythonVersion(version), python: checkPython })
if (wheelIssues.length > 0) {
  for (const issue of wheelIssues) console.error(`[build-artifacts] ${issue} (run: node scripts/release/wheel.mjs)`)
  process.exit(1)
}

function pack(cwd, destination) {
  const npm = npmInvocation()
  const result = spawnSync(npm.command, [...npm.args, 'pack', '--json', '--pack-destination', destination], {
    cwd, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024, shell: npm.shell,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm pack failed in ${cwd}:\n${result.stderr}`)
  const parsed = JSON.parse(result.stdout)
  // npm ≥12 输出按包名键的对象,旧版是数组
  const entry = Array.isArray(parsed) ? parsed[0] : parsed[Object.keys(parsed)[0]]
  return { filename: entry.filename, fileCount: entry.entryCount }
}

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })
fs.rmSync(STAGING_ROOT, { recursive: true, force: true })

const main = pack(root, outDir)
if (!main.filename.startsWith(`${pkg.name}-${version}.tgz`)) throw new Error(`unexpected main artifact name: ${main.filename}`)

const cannbot = spawnSync(process.execPath, ['scripts/release/pack-cannbot.mjs', '--out', outDir], { cwd: root, stdio: 'inherit' })
if (cannbot.error) throw cannbot.error
if (cannbot.status !== 0) throw new Error(`pack-cannbot.mjs failed with exit ${cannbot.status}`)

for (const artifact of [
  { name: pkg.name, ...main },
  { name: 'cannbot-sift', filename: `cannbot-sift-${version}.tgz`, fileCount: main.fileCount },
]) {
  console.log(`[build-artifacts] ${path.join(outDir, artifact.filename)} (${artifact.fileCount} files)`)
}
