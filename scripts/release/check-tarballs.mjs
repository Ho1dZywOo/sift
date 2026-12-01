// 发布产物的结构校验:解包逐项核对,不满足即失败。
//
//   node scripts/release/check-tarballs.mjs [--dir release-artifacts] [--targets a,b]
//
// 主包 ×2:文件白名单精确相等(多一个少一个都算泄漏 / 缺失)、清单字段(bin / engines /
// optionalDependencies 精确锁定 / publishConfig / repository / 无任何安装脚本)、脚本里不出现对方品牌的包名。
// 平台包 ×5:文件白名单、os / cpu 约束、二进制可执行位(7zip-bin 的 0644 教训:tarball 里丢了
// 可执行位,装上去 spawn 直接 EACCES)。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TARGETS, platformPackage } from '../../lib/targets.mjs'
import { MAIN_PACKAGES, optionalDependencies } from './packages.mjs'
import { readPackageVersion } from './version.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SOURCE_PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const artifactDir = path.resolve(root, readArg('--dir') ?? 'release-artifacts')
const targetArg = readArg('--targets')
const targets = targetArg
  ? targetArg.split(',').map((name) => TARGETS.find((target) => target.name === name.trim()) ?? (() => { throw new Error(`unknown target in --targets: ${name.trim()}`) })())
  : TARGETS

// README.md:npm 无条件打入(files 白名单管不住),内容是面向用户的仓内 README
const MAIN_FILES = ['package.json', 'README.md', 'bin/sift.mjs', 'lib/launch.mjs', 'lib/targets.mjs', 'LICENSE', 'NOTICE.md']
const PLATFORM_EXTRA_FILES = ['package.json', 'LICENSE', 'NOTICE.md']

function artifactPath(name) {
  const file = path.join(artifactDir, `${name}-${SOURCE_PKG.version}.tgz`)
  if (!fs.existsSync(file)) throw new Error(`missing artifact: ${file}`)
  return file
}

function tar(file, args) {
  const result = spawnSync('tar', [...args, file], { encoding: 'utf8', timeout: 120_000, maxBuffer: 256 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`tar ${args.join(' ')} failed for ${file}: ${result.stderr}`)
  return result.stdout
}

// path → { mode, size }。tar -tv 的列序随实现而异,size 不以固定列序取,而以日期列为锚:
// GNU tar 的日期是 YYYY-MM-DD(mode owner/group size date time path),macOS bsdtar 的日期是月名
// (mode links uid gid size <Mon> day year path),两者 size 都在日期列前一位(npm pack 在 mac 上的
// owner 是数字 uid,若按固定第 3 列取会把 uid 当 size)。
const DATE_COLUMN = /^\d{4}-\d{2}-\d{2}$/
const MONTH_COLUMN = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/
function sizeColumn(parts) {
  for (let index = 1; index < parts.length - 1; index++) {
    if (DATE_COLUMN.test(parts[index]) || MONTH_COLUMN.test(parts[index])) return Number(parts[index - 1])
  }
  return NaN
}

function tarEntries(file) {
  const entries = new Map()
  for (const line of tar(file, ['-tvzf']).split('\n')) {
    if (!line.trim()) continue
    const parts = line.trim().split(/\s+/)
    const entryPath = parts.at(-1)
    if (entryPath.endsWith('/')) continue
    entries.set(entryPath.replace(/^package\//, ''), { mode: parts[0], size: sizeColumn(parts) })
  }
  return entries
}

function readEntry(file, entry) {
  const result = spawnSync('tar', ['-xOf', file, `package/${entry}`], { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`tar -xOf failed for ${file}:${entry}: ${result.stderr}`)
  return result.stdout
}

const errors = []
const note = (message) => errors.push(message)

// ---------- 主包 ----------
for (const name of MAIN_PACKAGES) {
  const file = artifactPath(name)
  const entries = tarEntries(file)
  const actual = [...entries.keys()].sort()
  const expected = [...MAIN_FILES].sort()
  for (const extra of actual.filter((entry) => !expected.includes(entry))) note(`${name}: unexpected file in tarball: ${extra}`)
  for (const missing of expected.filter((entry) => !actual.includes(entry))) note(`${name}: missing ${missing}`)

  const manifest = JSON.parse(readEntry(file, 'package.json'))
  if (manifest.name !== name) note(`${name}: package name is ${manifest.name}`)
  if (manifest.version !== SOURCE_PKG.version) note(`${name}: version ${manifest.version} != source ${SOURCE_PKG.version}`)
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
  const expectedOptional = optionalDependencies(SOURCE_PKG.version)
  if (JSON.stringify(manifest.optionalDependencies) !== JSON.stringify(expectedOptional)) {
    note(`${name}: optionalDependencies must pin all platform packages to ${SOURCE_PKG.version}`)
  }
  if (manifest.dependencies !== undefined || manifest.peerDependencies !== undefined) note(`${name}: only optionalDependencies are allowed`)

  // 品牌边界:bin / lib 里的脚本不写死任一品牌的包名——cannbot 包内不得出现 context-sift,
  // 主包内不得出现 cannbot-sift。README / LICENSE / NOTICE 是同时面向两个品牌的文档,不检查。
  const forbiddenBrand = name === 'cannbot-sift' ? 'context-sift' : 'cannbot-sift'
  for (const entry of actual.filter((file) => /\.(mjs)$/.test(file))) {
    if (readEntry(file, entry).includes(forbiddenBrand)) note(`${name}: brand leak "${forbiddenBrand}" in ${entry}`)
  }
  console.log(`[release-check] ${name}@${manifest.version}: ${actual.length} files`)
}

// ---------- 平台包 ----------
for (const target of targets) {
  const name = platformPackage(target)
  const file = artifactPath(name)
  const entries = tarEntries(file)
  const binary = `binary/${target.binary}`
  const expected = [...PLATFORM_EXTRA_FILES, binary].sort()
  const actual = [...entries.keys()].sort()
  for (const extra of actual.filter((entry) => !expected.includes(entry))) note(`${name}: unexpected file in tarball: ${extra}`)
  for (const missing of expected.filter((entry) => !actual.includes(entry))) note(`${name}: missing ${missing}`)

  const manifest = JSON.parse(readEntry(file, 'package.json'))
  if (manifest.name !== name) note(`${name}: package name is ${manifest.name}`)
  if (manifest.version !== SOURCE_PKG.version) note(`${name}: version ${manifest.version} != source ${SOURCE_PKG.version}`)
  if (JSON.stringify(manifest.os) !== JSON.stringify([target.os]) || JSON.stringify(manifest.cpu) !== JSON.stringify([target.arch])) {
    note(`${name}: os/cpu must be exactly ${target.os}/${target.arch}, got ${JSON.stringify(manifest.os)}/${JSON.stringify(manifest.cpu)}`)
  }
  if (manifest.bin !== undefined) note(`${name}: platform packages must not declare bin`)
  if (manifest.dependencies !== undefined) note(`${name}: platform packages must not have dependencies`)
  if (manifest.publishConfig?.access !== 'public') note(`${name}: publishConfig.access must be public`)

  const { mode, size } = entries.get(binary) ?? { mode: undefined, size: 0 }
  const sizeDisplay = Number.isFinite(size) ? `${(size / 1048576).toFixed(1)} MB` : 'unparseable size'
  if (!mode || !/^.rwx/.test(mode)) note(`${name}: ${binary} must be executable in the tarball, mode is ${mode}`)
  // size 解析不出有限值(未知列序)与小于 5MB,一律按失败算——「不是真构建」这道哨兵不可绕过。
  if (!Number.isFinite(size) || size < 5_000_000) note(`${name}: ${binary} is only ${Number.isFinite(size) ? `${size} bytes` : 'an unparseable size'} — not a real sift build`)
  console.log(`[release-check] ${name}@${manifest.version}: ${actual.length} files, binary ${sizeDisplay}, mode ${mode}`)
}

if (errors.length > 0) {
  for (const error of errors) console.error(`[release-check] ${error}`)
  process.exit(1)
}
console.log('[release-check] all artifacts OK')
