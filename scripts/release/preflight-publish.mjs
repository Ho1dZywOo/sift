// 发布前对账:版本三处一致、tag 指向正确提交、beta 必须构建精确的 origin/main、registry 无冲突。
//
//   node scripts/release/preflight-publish.mjs --dist-tag beta|latest --mode dry-run|publish
//                                              [--version X] [--tag vX.Y.Z --confirm X.Y.Z]
//
// dry-run 只报告 registry 冲突不阻断;publish 模式下任何冲突即失败。

import { fileURLToPath } from 'node:url'
import { capture, fail, readArg } from './util.mjs'
import { ALL_PACKAGES, MAIN_PACKAGES } from './packages.mjs'
import { fetchDistTags } from './registry.mjs'
import { compareVersions, parseVersion, readVersions } from './version.mjs'

const USAGE = 'Usage: node scripts/release/preflight-publish.mjs --dist-tag beta|latest --mode dry-run|publish [--version X] [--tag vX.Y.Z --confirm X.Y.Z]'
const root = fileURLToPath(new URL('../../', import.meta.url))

if (process.argv.includes('--help')) {
  console.log(USAGE)
  process.exit(0)
}

const distTag = readArg('--dist-tag') ?? 'beta'
const mode = readArg('--mode') ?? 'dry-run'
const tag = readArg('--tag')
const confirmVersion = readArg('--confirm')
const preparedVersion = readArg('--version')
if (!['beta', 'latest'].includes(distTag) || !['dry-run', 'publish'].includes(mode)) {
  console.error(USAGE)
  process.exit(2)
}
if (distTag === 'beta' && !preparedVersion) {
  console.error(USAGE)
  process.exit(2)
}
if (distTag === 'latest' && (!tag || !confirmVersion)) {
  console.error(USAGE)
  process.exit(2)
}

const versions = readVersions(root)
const version = distTag === 'beta' ? preparedVersion : versions.package

// ---- 版本三处一致 ----
if (distTag === 'latest') {
  if (versions.package !== versions.python || versions.package !== versions.pyproject) {
    fail(`version mismatch: package.json=${versions.package} src/sift/__init__.py=${versions.python} pyproject.toml=${versions.pyproject}`)
  }
  if (preparedVersion && preparedVersion !== versions.package) fail(`prepared version ${preparedVersion} does not match package version ${versions.package}`)
  if (tag !== `v${versions.package}`) fail(`tag ${tag} does not match package version v${versions.package}`)
  if (confirmVersion !== versions.package) fail(`confirm version ${confirmVersion} does not match package version ${versions.package}`)
} else {
  if (versions.package !== versions.python || versions.package !== versions.pyproject) {
    fail(`source versions out of sync before beta rewrite: package.json=${versions.package} src/sift/__init__.py=${versions.python} pyproject.toml=${versions.pyproject}`)
  }
}
if (!parseVersion(version)) fail(`release version is not semver: ${version}`)
if (distTag === 'beta' && !version.includes('-beta.')) fail(`beta release version must contain a beta prerelease suffix: ${version}`)

// ---- git 身份 ----
const head = git('rev-parse', 'HEAD')
if (distTag === 'beta') {
  const mainHead = git('rev-parse', 'origin/main')
  if (head !== mainHead) fail(`beta release must build exact origin/main: HEAD=${head} origin/main=${mainHead}`)
} else {
  const tagCommit = git('rev-parse', `refs/tags/${tag}^{commit}`)
  if (tagCommit !== head) fail(`tag ${tag} resolves to ${tagCommit}, but checked out HEAD is ${head}`)
  const ancestor = capture('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/main'], { cwd: root })
  if (ancestor.status !== 0) fail(`tag ${tag} commit is not contained in origin/main`)
}

function git(...args) {
  const result = capture('git', args, { cwd: root })
  if (result.error || result.status !== 0) fail(`git ${args.join(' ')} failed: ${result.stderr ?? result.error?.message}`)
  return result.stdout.trim()
}

// ---- registry 状态 ----
const errors = []
const states = {}
for (const name of ALL_PACKAGES) {
  let distTags
  try {
    distTags = await fetchDistTags(name)
  } catch (error) {
    fail(`cannot read npm dist-tags for ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const exactExists = Object.values(distTags).includes(version)
  states[name] = { latest: distTags.latest ?? null, beta: distTags.beta ?? null, exactExists }
  if (mode === 'publish') {
    if (exactExists) errors.push(`${name}@${version} already exists on npm`)
    if (MAIN_PACKAGES.includes(name)) {
      if (distTags.latest && compareVersions(version, distTags.latest) <= 0) {
        errors.push(`${name} version ${version} is not newer than latest ${distTags.latest}`)
      }
      if (distTag === 'beta' && distTags.beta && compareVersions(version, distTags.beta) < 0) {
        errors.push(`${name} version ${version} is lower than beta ${distTags.beta}`)
      }
    }
  }
}
for (const name of ALL_PACKAGES) {
  const state = states[name]
  console.log(`[release-preflight] ${name}: latest=${state.latest ?? '(none)'} beta=${state.beta ?? '(none)'} exact=${state.exactExists ? 'exists' : 'absent'}`)
}
if (mode === 'dry-run') {
  console.log('[release-preflight] dry-run: registry conflicts are reported but do not block')
} else if (errors.length > 0) {
  for (const error of errors) console.error(`[release-preflight] ${error}`)
  process.exit(1)
}
console.log(`[release-preflight] ${mode}: ${tag ?? '(auto)'} / ${version} / ${distTag} OK`)
