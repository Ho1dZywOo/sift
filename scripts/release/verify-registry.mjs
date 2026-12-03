// 发布后从 registry 读回并做真实安装冒烟。
//
//   node scripts/release/verify-registry.mjs --tag beta|latest --version X [--wait-seconds N] [--poll-seconds N]
//
// 先等两个主包的 dist-tag 指向目标版本(npm 发布后读延迟实测可达 5 分钟,预算给够——300 秒
// 连坑过 insight 的 beta 与正式版两次),再各自从 registry 全新安装一次(首次运行要真的把 Python 环境准备好),
// 断言同 install-check.mjs。

import { readArg } from './util.mjs'
import { fetchDistTags, sleep } from './registry.mjs'
import { assertInstalled, makeSandbox, npmInstall } from './install-check.mjs'
import { MAIN_PACKAGES } from './packages.mjs'

const USAGE = 'Usage: node scripts/release/verify-registry.mjs --tag beta|latest --version X.Y.Z [--wait-seconds N] [--poll-seconds N]'

if (process.argv.includes('--help')) {
  console.log(USAGE)
  process.exit(0)
}

const tag = readArg('--tag')
const version = readArg('--version')
const waitSeconds = Number(readArg('--wait-seconds') ?? '0')
const pollSeconds = Number(readArg('--poll-seconds') ?? '15')
if (!tag || !version || !['beta', 'latest'].includes(tag) || !Number.isFinite(waitSeconds) || waitSeconds < 0 || !Number.isFinite(pollSeconds) || pollSeconds <= 0) {
  console.error(USAGE)
  process.exit(2)
}

async function waitForTag() {
  const deadline = Date.now() + waitSeconds * 1000
  for (let attempt = 1; ; attempt += 1) {
    const states = {}
    const pending = []
    for (const name of MAIN_PACKAGES) {
      try {
        const distTags = await fetchDistTags(name)
        states[name] = distTags[tag] ?? '(missing)'
        if (distTags[tag] !== version) pending.push(name)
      } catch (error) {
        states[name] = `error: ${error instanceof Error ? error.message : String(error)}`
        pending.push(name)
      }
    }
    if (pending.length === 0) {
      console.log(`[registry-wait] ${tag} points to ${version} for ${MAIN_PACKAGES.join(', ')}`)
      return
    }
    const state = MAIN_PACKAGES.map((name) => `${name}=${states[name]}`).join(', ')
    console.log(`[registry-wait] attempt ${attempt}: ${state}`)
    if (Date.now() >= deadline) throw new Error(`registry tag ${tag} did not reach ${version} within ${waitSeconds}s: ${state}`)
    await sleep(Math.min(pollSeconds * 1000, Math.max(0, deadline - Date.now())))
  }
}

if (waitSeconds > 0) await waitForTag()

for (const name of MAIN_PACKAGES) {
  const sandbox = makeSandbox(`${name}-registry`)
  try {
    npmInstall(sandbox, [`${name}@${tag}`], { global: true, preferOnline: true })
    assertInstalled({ sandbox, version, label: `${name}@${tag} (${version})` })
  } finally {
    sandbox.cleanup()
  }
}
