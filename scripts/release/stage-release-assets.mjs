// 把 dist/<target>/<binary> 组装成 GitHub Release 附件(裸二进制),附件名与目标表单一来源。
//
//   node scripts/release/stage-release-assets.mjs [--binaries dist] [--out assets]
//
// 附件名 = sift-<target.name>[.exe](.exe 由 binary 字段决定),与 npm 平台包共用同一份二进制;
// 清单从 lib/targets.mjs 派生——给 TARGETS 增/删目标时这里跟着变,不用手抄一份。
// SHA256SUMS 与附件同目录,随 `gh release create assets/*` 一并上传。

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TARGETS, releaseAsset } from '../../lib/targets.mjs'
import { fail, readArg } from './util.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

if (process.argv.includes('--help')) {
  console.error('Usage: node scripts/release/stage-release-assets.mjs [--binaries <dir>] [--out <dir>]')
  process.exit(0)
}

const binariesDir = path.resolve(root, readArg('--binaries') ?? 'dist')
const outDir = path.resolve(root, readArg('--out') ?? 'assets')

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

const sums = []
for (const target of TARGETS) {
  const source = path.join(binariesDir, target.name, target.binary)
  if (!fs.existsSync(source)) fail(`missing binary for ${target.name}: ${source}`)
  const name = releaseAsset(target)
  const destination = path.join(outDir, name)
  fs.copyFileSync(source, destination)
  const hash = createHash('sha256').update(fs.readFileSync(destination)).digest('hex')
  sums.push(`${hash}  ${name}`)
  console.log(`[stage-assets] ${name} (${fs.statSync(destination).size} bytes)`)
}
fs.writeFileSync(path.join(outDir, 'SHA256SUMS'), `${sums.join('\n')}\n`)
console.log(`[stage-assets] ${TARGETS.length} assets`)
