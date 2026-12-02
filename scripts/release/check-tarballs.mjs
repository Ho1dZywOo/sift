// 发布产物的结构校验:解包逐项核对,不满足即失败。
//
//   node scripts/release/check-tarballs.mjs [--dir release-artifacts]
//
// 两个主包:文件白名单精确相等(多一个少一个都算泄漏 / 缺失)、清单字段(bin / engines / publishConfig /
// repository / 无任何安装脚本 / 无任何依赖声明)、脚本里不出现对方品牌的包名、包内 wheel 带全模块与包数据。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAIN_PACKAGES } from './packages.mjs'
import { pythonVersion, readPackageVersion } from './version.mjs'
import { WHEEL_DIR, wheelName, wheelProblems } from './wheel.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SOURCE_PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = readPackageVersion(root)
// wheel 的文件名与 dist-info 目录用 Python 侧的版本号
const pyVersion = pythonVersion(version)

function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const artifactDir = path.resolve(root, readArg('--dir') ?? 'release-artifacts')
const checkPython = readArg('--python') ?? process.env.SIFT_BUILD_PYTHON ?? 'python3'

// README.md:npm 无条件打入(files 白名单管不住),内容是面向用户的仓内 README
const MAIN_FILES = ['package.json', 'README.md', 'bin/sift.mjs', 'lib/launch.mjs', 'lib/python.mjs', `${WHEEL_DIR}/${wheelName(pyVersion)}`, 'LICENSE', 'NOTICE.md']

function artifactPath(name) {
  const file = path.join(artifactDir, `${name}-${version}.tgz`)
  if (!fs.existsSync(file)) throw new Error(`missing artifact: ${file}`)
  return file
}

function tar(file, args) {
  const result = spawnSync('tar', [...args, file], { encoding: 'utf8', timeout: 120_000, maxBuffer: 256 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`tar ${args.join(' ')} failed for ${file}: ${result.stderr}`)
  return result.stdout
}

function tarEntries(file) {
  const entries = new Map()
  for (const line of tar(file, ['-tvzf']).split('\n')) {
    if (!line.trim()) continue
    const entryPath = line.trim().split(/\s+/).at(-1)
    if (entryPath.endsWith('/')) continue
    entries.set(entryPath.replace(/^package\//, ''), { mode: line.trim().split(/\s+/)[0] })
  }
  return entries
}

function readEntry(file, entry) {
  const result = spawnSync('tar', ['-xOf', file, `package/${entry}`], { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`tar -xOf failed for ${file}:${entry}: ${result.stderr}`)
  return result.stdout
}

// 二进制条目(wheel)不能经 utf8 字符串读出,解到临时文件再核对
function extractEntry(file, entry, destination) {
  fs.mkdirSync(destination, { recursive: true })
  const result = spawnSync('tar', ['-xzf', file, '-C', destination, `package/${entry}`], { encoding: 'utf8', timeout: 120_000 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`tar -xzf failed for ${file}:${entry}: ${result.stderr}`)
  return path.join(destination, 'package', entry)
}

const errors = []
const note = (message) => errors.push(message)
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-release-check-'))

try {
  for (const name of MAIN_PACKAGES) {
    const file = artifactPath(name)
    const entries = tarEntries(file)
    const actual = [...entries.keys()].sort()
    const expected = [...MAIN_FILES].sort()
    for (const extra of actual.filter((entry) => !expected.includes(entry))) note(`${name}: unexpected file in tarball: ${extra}`)
    for (const missing of expected.filter((entry) => !actual.includes(entry))) note(`${name}: missing ${missing}`)

    const manifest = JSON.parse(readEntry(file, 'package.json'))
    if (manifest.name !== name) note(`${name}: package name is ${manifest.name}`)
    if (manifest.version !== version) note(`${name}: version ${manifest.version} != source ${version}`)
    if (manifest.bin?.sift !== './bin/sift.mjs') note(`${name}: bin must be exactly { sift: ./bin/sift.mjs }, got ${JSON.stringify(manifest.bin)}`)
    if (Object.keys(manifest.bin ?? {}).length !== 1) note(`${name}: bin must declare only the sift command`)
    if (manifest.engines?.node !== SOURCE_PKG.engines.node) note(`${name}: engines.node mismatch`)
    // 不允许任何安装脚本:npm 12 默认拦截依赖的安装脚本,「装完即用」不依赖生命周期脚本
    for (const lifecycle of ['preinstall', 'install', 'postinstall', 'prepare']) {
      if (manifest.scripts?.[lifecycle] !== undefined) note(`${name}: install-time script ${lifecycle} is not allowed`)
    }
    if (manifest.publishConfig?.access !== 'public') note(`${name}: publishConfig.access must be public`)
    if (!String(manifest.repository?.url ?? '').includes('github.com/guixu-labs/sift')) note(`${name}: repository does not reference guixu-labs/sift`)
    if (manifest.private !== undefined) note(`${name}: private must be absent`)
    // Python 依赖由启动器在首次运行时装进独立环境,npm 这一层不声明任何依赖
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      if (manifest[field] !== undefined) note(`${name}: ${field} must be absent (the launcher installs Python dependencies itself)`)
    }
    if (manifest.os !== undefined || manifest.cpu !== undefined) note(`${name}: os/cpu constraints must be absent (the package is platform-independent)`)
    // bin 入口在 tarball 里必须带可执行位(装上去 npm 才会链接成命令)。Windows 的 tar 不保留 POSIX 权限位,不查
    if (process.platform !== 'win32' && !/^.r.x/.test(entries.get('bin/sift.mjs')?.mode ?? '')) note(`${name}: bin/sift.mjs must be executable in the tarball, mode is ${entries.get('bin/sift.mjs')?.mode}`)

    // 品牌边界:bin / lib 里的脚本不写死任一品牌的包名——cannbot 包内不得出现 context-sift,
    // 主包内不得出现 cannbot-sift。README / LICENSE / NOTICE 是同时面向两个品牌的文档,不检查。
    const forbiddenBrand = name === 'cannbot-sift' ? 'context-sift' : 'cannbot-sift'
    for (const entry of actual.filter((file) => /\.mjs$/.test(file))) {
      if (readEntry(file, entry).includes(forbiddenBrand)) note(`${name}: brand leak "${forbiddenBrand}" in ${entry}`)
    }

    // 包内 wheel:与仓内源码逐项对账(模块 + 包数据),版本与文件名一致
    const wheelEntry = `${WHEEL_DIR}/${wheelName(pyVersion)}`
    if (actual.includes(wheelEntry)) {
      const wheel = extractEntry(file, wheelEntry, path.join(scratch, name))
      for (const problem of wheelProblems(wheel, { root, version: pyVersion, python: checkPython })) note(`${name}: wheel: ${problem}`)
    }
    console.log(`[release-check] ${name}@${manifest.version}: ${actual.length} files`)
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}

if (errors.length > 0) {
  for (const error of errors) console.error(`[release-check] ${error}`)
  process.exit(1)
}
console.log('[release-check] all artifacts OK')
