// 发布工作流的几个不动点。GitHub Actions 的 YAML 没有本地运行时,这里直接读文件、按语义断言——
// 防的是把平台包 / 二进制矩阵那套老结构,或「用前再算」的版本推导又写回去。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const workflows = path.join(root, '.github', 'workflows')
const read = (name) => fs.readFileSync(path.join(workflows, name), 'utf8')
const ci = read('ci.yml')
const dryRun = read('release-dry-run.yml')
const publish = read('release-publish.yml')
const promote = read('release-promote.yml')

test('no workflow builds platform packages or prebuilt binaries any more', () => {
  for (const [name, text] of Object.entries({ ci, 'release-dry-run.yml': dryRun, 'release-publish.yml': publish, 'release-promote.yml': promote })) {
    for (const stale of ['pyinstaller', 'PyInstaller', 'sift-bin', 'build-binary', 'targets.mjs', 'github-release', 'gh release']) {
      assert.equal(text.includes(stale), false, `${name} still mentions ${stale}`)
    }
  }
})

test('publish ships exactly the two main packages, as tarballs built in the pack job', () => {
  const step = publish.split('- name: Publish packages to selected dist-tag')[1].split('- name: Verify')[0]
  assert.match(step, /context-sift-\$\{VERSION\}\.tgz/)
  assert.match(step, /cannbot-sift-\$\{VERSION\}\.tgz/)
  assert.equal(step.split('npm publish').length - 1, 2, 'exactly two npm publish invocations')
  assert.doesNotMatch(step, /\*\.tgz/, 'no glob: every published file is named')
})

test('publish job checks out source in both dist-tag modes so verify-registry can run', () => {
  const job = publish.slice(publish.indexOf('  publish:\n'))
  const checkout = job.slice(job.indexOf('- name: Checkout source'), job.indexOf('- name: Push beta tag'))
  assert.equal(checkout.includes('if: inputs.dist_tag'), false, 'checkout must not be gated to beta: latest also needs source for verify-registry.mjs')
  assert.equal(checkout.includes('needs.preflight.outputs.source_sha'), true, 'beta must check out the exact source SHA')
  assert.equal(checkout.includes('inputs.release_tag'), true, 'latest must check out the release tag')
  // 读回验证跑的是仓内脚本,没有 checkout 就会 Cannot find module——latest 路径必须可达
  assert.match(job, /node scripts\/release\/verify-registry\.mjs --tag/)
})

test('every job that packs artifacts builds the wheel first, after the beta version rewrite', () => {
  for (const [name, text, job] of [
    ['release-dry-run.yml', dryRun, '  pack:\n'],
    ['release-publish.yml', publish, '  pack:\n'],
  ]) {
    const body = text.slice(text.indexOf(job))
    const order = ['prepare-beta-version.mjs --version', 'wheel.mjs', 'build-artifacts.mjs', 'check-tarballs.mjs', 'smoke-install.mjs'].map((step) => body.indexOf(step))
    for (const index of order) assert.ok(index >= 0, `${name}: ${job.trim()} must run every release step`)
    assert.deepEqual([...order].sort((a, b) => a - b), order, `${name}: steps must run in the order version → wheel → pack → check → smoke`)
    assert.match(body, /setup-python@v5/, `${name}: building the wheel and provisioning need Python`)
  }
  assert.match(ci, /wheel\.mjs\n\s+node scripts\/release\/build-artifacts\.mjs/, 'CI runs the same wheel → pack chain')
})

test('dry-run derives the beta version once in plan and applies it downstream', () => {
  // plan 里的 Resolve 是唯一一处 --print(读 registry + 拼 UTC 日期);pack 只 apply 下传的版本
  assert.equal(dryRun.split('prepare-beta-version.mjs --print').length - 1, 1, 'exactly one --print derivation')
  assert.equal(dryRun.split('prepare-beta-version.mjs --version "${{ needs.plan.outputs.version }}"').length - 1, 1, 'pack must apply the plan version verbatim')
  assert.match(dryRun, /version: \$\{\{ steps\.version\.outputs\.version \}\}/, 'plan must expose version via output')
})

test('dry-run runs when the shipped Python sources change, since they are what the wheel is built from', () => {
  const paths = dryRun.split('paths:')[1].split('permissions:')[0]
  for (const expected of ['bin/**', 'lib/**', 'package.json', 'pyproject.toml', 'src/sift/**', 'scripts/release/**', 'tests/npm/**']) {
    assert.ok(paths.includes(`"${expected}"`), `dry-run must watch ${expected}`)
  }
})
