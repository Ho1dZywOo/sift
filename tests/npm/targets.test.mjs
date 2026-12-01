// 分发目标表(lib/targets.mjs)与 package.json 的一致性——构建矩阵、启动器、平台包都从这张表出。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { PLATFORM_PACKAGE_PREFIX, TARGETS, buildMatrix, platformPackage, releaseAsset, targetByName, targetFor } from '../../lib/targets.mjs'
import { optionalDependencies } from '../../scripts/release/packages.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('exactly five release targets with unique names', () => {
  assert.deepEqual(
    TARGETS.map((target) => target.name).sort(),
    ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'],
  )
  assert.equal(new Set(TARGETS.map((target) => target.name)).size, TARGETS.length)
  for (const target of TARGETS) {
    assert.ok(target.runner, `${target.name} needs a runner label`)
    assert.equal(target.binary, target.os === 'win32' ? 'sift.exe' : 'sift', `${target.name} binary name`)
    assert.equal(platformPackage(target), `${PLATFORM_PACKAGE_PREFIX}-${target.name}`)
  }
})

test('targetFor maps (os, arch) and rejects unknown pairs', () => {
  assert.equal(targetFor('linux', 'x64')?.name, 'linux-x64')
  assert.equal(targetFor('linux', 'arm64')?.name, 'linux-arm64')
  assert.equal(targetFor('darwin', 'x64')?.name, 'darwin-x64')
  assert.equal(targetFor('darwin', 'arm64')?.name, 'darwin-arm64')
  assert.equal(targetFor('win32', 'x64')?.name, 'win32-x64')
  assert.equal(targetFor('freebsd', 'x64'), null)
  assert.equal(targetFor('linux', 'ia32'), null)
  assert.throws(() => targetByName('linux-mips'), /unknown target linux-mips/)
})

test('build matrix covers every target with its runner', () => {
  const matrix = buildMatrix()
  assert.deepEqual(
    matrix.include.map((entry) => entry.target).sort(),
    TARGETS.map((target) => target.name).sort(),
  )
  for (const entry of matrix.include) assert.equal(entry.runner, targetByName(entry.target).runner)
})

test('releaseAsset names each attachment from the target name and binary suffix', () => {
  assert.deepEqual(
    TARGETS.map((target) => releaseAsset(target)).sort(),
    ['sift-darwin-arm64', 'sift-darwin-x64', 'sift-linux-arm64', 'sift-linux-x64', 'sift-win32-x64.exe'],
  )
  for (const target of TARGETS) {
    assert.equal(releaseAsset(target), `sift-${target.name}${target.binary.endsWith('.exe') ? '.exe' : ''}`)
  }
})

test('package.json optionalDependencies pin every platform package to the package version', () => {
  assert.deepEqual(pkg.optionalDependencies, optionalDependencies(pkg.version))
  assert.deepEqual(Object.keys(pkg.optionalDependencies).sort(), TARGETS.map((target) => platformPackage(target)).sort())
  for (const [name, range] of Object.entries(pkg.optionalDependencies)) assert.equal(range, pkg.version, `${name} must be pinned exactly`)
  assert.equal(pkg.dependencies, undefined)
})

test('version is in sync across package.json, src/sift/__init__.py and pyproject.toml', () => {
  const init = fs.readFileSync(path.join(root, 'src/sift/__init__.py'), 'utf8').match(/^__version__ = "([^"]+)"$/m)
  const pyproject = fs.readFileSync(path.join(root, 'pyproject.toml'), 'utf8').match(/^version = "([^"]+)"$/m)
  assert.equal(init?.[1], pkg.version, 'src/sift/__init__.py')
  assert.equal(pyproject?.[1], pkg.version, 'pyproject.toml')
})

test('shipped file list is an explicit allowlist and contains no install-time scripts', () => {
  assert.deepEqual(pkg.files, ['bin', 'lib', 'LICENSE', 'NOTICE.md'])
  assert.equal(pkg.scripts.postinstall, undefined)
  assert.equal(pkg.scripts.preinstall, undefined)
  assert.equal(pkg.scripts.install, undefined)
  assert.deepEqual(pkg.bin, { sift: './bin/sift.mjs' })
})
