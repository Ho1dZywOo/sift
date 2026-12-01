// 发布工作流的两个不动点:目标表单一来源、beta 版本只推导一次。
// GitHub Actions 的 YAML 没有本地运行时,这里直接读文件、按语义断言——防的是把
// 硬编码的目标清单或「用前再算」的老式版本推导又写回去。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const workflows = path.join(root, '.github', 'workflows')
const dryRun = fs.readFileSync(path.join(workflows, 'release-dry-run.yml'), 'utf8')
const publish = fs.readFileSync(path.join(workflows, 'release-publish.yml'), 'utf8')

test('GitHub Release assets are staged from the target table, not a hardcoded list', () => {
  const stage = publish.split('Create GitHub Release')[0]
  assert.match(stage, /node scripts\/release\/stage-release-assets\.mjs/, 'github-release job must stage via the script')
  assert.equal(stage.includes('for target in'), false, 'no hand-copied target loop')
  assert.equal(stage.includes('sift-windows-x64'), false, 'no hand-copied Windows asset name')
})

test('dry-run derives the beta version once in plan and applies it downstream', () => {
  // plan 里的 Resolve 是唯一一处 --print(读 registry + 拼 UTC 日期);build-binaries / pack 只 apply 下传的版本
  assert.equal(dryRun.split('prepare-beta-version.mjs --print').length - 1, 1, 'exactly one --print derivation')
  assert.equal(
    dryRun.split('prepare-beta-version.mjs --version "${{ needs.plan.outputs.version }}"').length - 1,
    2,
    'build-binaries and pack must both apply the plan version verbatim',
  )
  assert.match(dryRun, /version: \$\{\{ steps\.version\.outputs\.version \}\}/, 'plan must expose version via output')
})
