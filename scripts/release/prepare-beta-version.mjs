// beta 自动版本:基于 7 个包在 registry 上的全部 dist-tag 推出下一个 `X.Y.Z-beta.<yyyyMMdd>.<run>.<attempt>`,
// 改写 package.json(版本号 + 5 个平台包的精确锁定)与 src/sift/__init__.py(二进制内嵌的版本来自后者)。
//
//   node scripts/release/prepare-beta-version.mjs --print            只算不改
//   node scripts/release/prepare-beta-version.mjs [--version X]      改写(给定版本则不再推导)
//
// 与 insight / cpx 同一套规则:源码版本号领先 → 用源码 core;否则最高 core 已有正式版 → patch+1;
// 否则沿用最高 core。改写只发生在构建工作区,不进源码仓。

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ALL_PACKAGES } from './packages.mjs'
import { fetchDistTags } from './registry.mjs'
import { fail, readArg } from './util.mjs'
import { applyVersion, parseVersion, readVersions } from './version.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))

if (process.argv.includes('--help')) {
  console.error('Usage: node scripts/release/prepare-beta-version.mjs [--version X.Y.Z-beta.yyyyMMdd.run.attempt] [--print]')
  process.exit(0)
}

const explicitVersion = readArg('--version')
const printOnly = process.argv.includes('--print')

async function collectPublished() {
  const published = []
  for (const name of ALL_PACKAGES) {
    let distTags
    try {
      distTags = await fetchDistTags(name)
    } catch (error) {
      fail(`cannot resolve npm dist-tags for ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const value of Object.values(distTags)) {
      const parsed = parseVersion(value)
      if (parsed) published.push(parsed)
    }
  }
  return published
}

function compareCore(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1
  }
  return 0
}

async function nextBetaVersion(packageVersion) {
  const pkg = parseVersion(packageVersion)
  const published = await collectPublished()
  const highestCore = published.map((candidate) => candidate.core).sort(compareCore).at(-1) ?? [0, 0, 0]
  const stableAtHighestCore = published.some((candidate) => compareCore(candidate.core, highestCore) === 0 && !candidate.prerelease)
  const packageAhead = compareCore(pkg.core, highestCore) > 0
  const core = packageAhead ? pkg.core : stableAtHighestCore ? [highestCore[0], highestCore[1], highestCore[2] + 1] : highestCore
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  const run = process.env.GITHUB_RUN_NUMBER || String(Date.now())
  const attempt = process.env.GITHUB_RUN_ATTEMPT || '1'
  return `${core.join('.')}-beta.${date}.${run}.${attempt}`
}

const versions = readVersions(root)
if (versions.package !== versions.python || versions.package !== versions.pyproject) {
  fail(`source versions out of sync: package.json=${versions.package} src/sift/__init__.py=${versions.python} pyproject.toml=${versions.pyproject}`)
}

const version = explicitVersion ?? (await nextBetaVersion(versions.package))
if (!parseVersion(version) || !parseVersion(version).prerelease.startsWith('beta.')) {
  fail(`beta version must contain a beta prerelease suffix: ${version}`)
}

if (!printOnly) {
  applyVersion(root, version)
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`)
}
console.log(version)
