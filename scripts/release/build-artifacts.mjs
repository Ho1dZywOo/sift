// 把打好的二进制与 npm 启动器组装成发布产物(tgz)。
//
//   node scripts/release/build-artifacts.mjs [--binaries dist] [--targets a,b] [--out release-artifacts]
//
// 产物(共 7 个 tgz):
//   context-sift-<v>.tgz        主包:bin/sift.mjs + lib(无任何安装脚本),optionalDependencies 锁 5 个平台包
//   cannbot-sift-<v>.tgz        cannbot 品牌的主包:与 context-sift 的文件完全相同,只有 package.json
//                                里的包名 / 描述 / 关键词不同
//   <平台包名>-<v>.tgz         平台包 × 5(包名见 lib/targets.mjs 的 platformPackage):一个预编译二进制 + 许可证文件,带 os / cpu 约束
//
// --targets 只在 PR CI(仅宿主平台可打)时收窄;发布流水线不传 = 5 平台全量,缺一即失败。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TARGETS, platformPackage } from '../../lib/targets.mjs'
import { optionalDependencies } from './packages.mjs'
import { readPackageVersion } from './version.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const STAGING_ROOT = path.join(root, '.npm-dist')

function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

if (process.argv.includes('--help')) {
  console.error('Usage: node scripts/release/build-artifacts.mjs [--binaries <dir>] [--targets a,b] [--out <dir>]')
  process.exit(0)
}

const binariesDir = path.resolve(root, readArg('--binaries') ?? 'dist')
const outDir = path.resolve(root, readArg('--out') ?? 'release-artifacts')
const targetArg = readArg('--targets')
const targets = targetArg
  ? targetArg.split(',').map((name) => TARGETS.find((target) => target.name === name.trim()) ?? (() => { throw new Error(`unknown target in --targets: ${name.trim()}`) })())
  : TARGETS
const version = readPackageVersion(root)
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

// 漂移哨兵:主包 optionalDependencies 必须 = 目标表 × 当前版本(精确锁定,主包与平台包永不错配)
const expectedOptional = optionalDependencies(version)
if (JSON.stringify(pkg.optionalDependencies) !== JSON.stringify(expectedOptional)) {
  console.error('[build-artifacts] package.json optionalDependencies out of sync with lib/targets.mjs')
  console.error(`  expected ${JSON.stringify(expectedOptional)}`)
  console.error(`  actual   ${JSON.stringify(pkg.optionalDependencies)}`)
  process.exit(1)
}

function pack(cwd, destination) {
  const result = spawnSync('npm', ['pack', '--json', '--pack-destination', destination], {
    cwd, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024,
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

const artifacts = []

// 1. 平台包
for (const target of targets) {
  const source = path.join(binariesDir, target.name, target.binary)
  if (!fs.existsSync(source)) {
    console.error(`[build-artifacts] missing binary for ${target.name}: ${source} (run scripts/release/build-binary.mjs first)`)
    process.exit(1)
  }
  const name = platformPackage(target)
  const stage = path.join(STAGING_ROOT, name)
  fs.mkdirSync(path.join(stage, 'binary'), { recursive: true })
  fs.copyFileSync(source, path.join(stage, 'binary', target.binary))
  fs.chmodSync(path.join(stage, 'binary', target.binary), 0o755)
  for (const file of ['LICENSE', 'NOTICE.md']) fs.copyFileSync(path.join(root, file), path.join(stage, file))
  fs.writeFileSync(
    path.join(stage, 'package.json'),
    `${JSON.stringify(
      {
        name,
        version,
        description: `Prebuilt sift binary for ${target.name} (payload of the sift npm launcher)`,
        license: pkg.license,
        repository: pkg.repository,
        publishConfig: { access: 'public' },
        os: [target.os],
        cpu: [target.arch],
      },
      null,
      2,
    )}\n`,
  )
  const packed = pack(stage, outDir)
  artifacts.push({ name, ...packed })
}

// 2. 主包
const main = pack(root, outDir)
if (!main.filename.startsWith(`${pkg.name}-${version}.tgz`)) throw new Error(`unexpected main artifact name: ${main.filename}`)
artifacts.push({ name: pkg.name, ...main })

// 3. cannbot 主包
const cannbot = spawnSync(process.execPath, ['scripts/release/pack-cannbot.mjs', '--out', outDir], { cwd: root, stdio: 'inherit' })
if (cannbot.error) throw cannbot.error
if (cannbot.status !== 0) throw new Error(`pack-cannbot.mjs failed with exit ${cannbot.status}`)
artifacts.push({ name: 'cannbot-sift', filename: `cannbot-sift-${version}.tgz`, fileCount: main.fileCount })

for (const artifact of artifacts) console.log(`[build-artifacts] ${path.join(outDir, artifact.filename)} (${artifact.fileCount} files)`)
