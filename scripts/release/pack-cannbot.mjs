// cannbot 品牌主包:与 context-sift 逐字节相同的 bin / lib,只有 package.json 的
// name / description / keywords 不同——sift 自身没有可翻转的品牌面(命令 `sift`、环境变量 SIFT_*、
// 缓存 ~/.cache/sift 全部中性,insight 双品牌都按裸名 spawn("sift")),cannbot-sift 的意义在于
// cannbot 用户按 cannbot-* 的习惯找到并安装它。
//
//   node scripts/release/pack-cannbot.mjs --out <dir>  →  <dir>/cannbot-sift-<version>.tgz
//
// 机制同 cpx / insight 的 pack-cannbot:取主包真实清单 → staging → 改写 package.json → npm pack。
// 品牌泄漏哨兵:staging 内任何文本文件出现主品牌的包名即失败(主包文件应品牌中性)。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const STAGING = path.join(PKG_DIR, '.cannbot-pack', 'pkg')
const SOURCE_BRAND = 'context-sift'

function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const outDir = path.resolve(readArg('--out') ?? path.join(PKG_DIR, 'release-artifacts'))

const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'))
if (pkg.name !== SOURCE_BRAND) {
  console.error(`[pack-cannbot] expected source package ${SOURCE_BRAND}, got ${pkg.name}`)
  process.exit(1)
}

const dryRun = spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: PKG_DIR, encoding: 'utf8', timeout: 120_000 })
if (dryRun.status !== 0) throw new Error(`npm pack --dry-run failed:\n${dryRun.stderr}`)
const parsed = JSON.parse(dryRun.stdout)
const entry = Array.isArray(parsed) ? parsed[0] : parsed[Object.keys(parsed)[0]]
const files = entry.files.map((file) => file.path)

fs.rmSync(path.dirname(STAGING), { recursive: true, force: true })
for (const rel of files) {
  const dst = path.join(STAGING, rel)
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.copyFileSync(path.join(PKG_DIR, rel), dst)
}

const leaks = []
for (const rel of files) {
  // package.json 的品牌字段就是在这里改写的;README 同时面向两个品牌,不在哨兵范围
  if (rel === 'package.json' || rel === 'README.md') continue
  const text = fs.readFileSync(path.join(STAGING, rel), 'utf8')
  if (text.includes(SOURCE_BRAND)) leaks.push(rel)
}
if (leaks.length > 0) {
  console.error(`[pack-cannbot] brand leak: ${SOURCE_BRAND} appears in ${leaks.join(', ')} (shipped files must be brand-neutral)`)
  process.exit(1)
}

const variant = {
  ...pkg,
  name: 'cannbot-sift',
  description: 'Evaluator and compliance auditor for agent skills (CANNBot edition) - npm distribution (prebuilt binary, no Python required)',
  keywords: [...pkg.keywords, 'cannbot'],
}
fs.writeFileSync(path.join(STAGING, 'package.json'), `${JSON.stringify(variant, null, 2)}\n`)

fs.mkdirSync(outDir, { recursive: true })
const result = spawnSync('npm', ['pack', '--json', '--pack-destination', outDir], { cwd: STAGING, encoding: 'utf8', timeout: 180_000 })
if (result.error) throw result.error
if (result.status !== 0) throw new Error(`staging npm pack failed:\n${result.stderr}`)
const packed = JSON.parse(result.stdout)
const filename = (Array.isArray(packed) ? packed[0] : packed[Object.keys(packed)[0]]).filename

console.log(`[pack-cannbot] ${path.join(outDir, filename)} (${files.length} files)`)
