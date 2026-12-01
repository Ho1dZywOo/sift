// 把已发布到 beta 的某个正式版本号提升为 latest(仅改 dist-tag,不重新发布)。
//
//   node scripts/release/promote.mjs --version X.Y.Z --confirm X.Y.Z
//
// 只动两个主包:平台包由主包的 optionalDependencies 按精确版本引用,不经 dist-tag 解析。

import { capture, readArg } from './util.mjs'
import { MAIN_PACKAGES } from './packages.mjs'
import { fetchDistTags, REGISTRY } from './registry.mjs'

const USAGE = 'Usage: node scripts/release/promote.mjs --version X.Y.Z --confirm X.Y.Z'

if (process.argv.includes('--help')) {
  console.log(USAGE)
  process.exit(0)
}

const version = readArg('--version')
const confirmVersion = readArg('--confirm')
if (!version || !confirmVersion || version !== confirmVersion) {
  console.error(USAGE)
  process.exit(2)
}
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`[release-promote] latest promotion requires a stable version: ${version}`)
  process.exit(2)
}

for (const name of MAIN_PACKAGES) {
  const tags = await fetchDistTags(name)
  if (!Object.values(tags).includes(version)) {
    console.error(`[release-promote] ${name}@${version} is not published yet (no dist-tag points at it)`)
    process.exit(1)
  }
  if (tags.latest === version) {
    console.log(`[release-promote] ${name}: latest already points at ${version} (idempotent)`)
    continue
  }
  const result = capture('npm', ['dist-tag', 'add', `${name}@${version}`, 'latest', '--registry', REGISTRY], { timeout: 120_000 })
  if (result.error || result.status !== 0) {
    console.error(`[release-promote] npm dist-tag add failed for ${name}: ${result.stderr ?? result.error?.message}`)
    process.exit(1)
  }
  console.log(`[release-promote] ${name}: latest -> ${version}`)
}
console.log(`[release-promote] promote ${version} to latest OK`)
