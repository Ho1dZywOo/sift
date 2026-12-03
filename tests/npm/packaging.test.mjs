// 打包链路(build-wheel → build-artifacts → check-tarballs)用真产物走通:2 个 tgz 的结构、品牌翻转、wheel 对账。
// 构建真 wheel 要联网取 setuptools(构建隔离);离线时 SIFT_TEST_OFFLINE=1 跳过这组。
// 真实安装与首次运行建环境由 scripts/release/smoke-install.mjs 覆盖(CI 里跑)。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { wheelName } from '../../scripts/release/wheel.mjs'
import { pythonVersion } from '../../scripts/release/version.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const python = process.env.SIFT_BUILD_PYTHON ?? 'python3'
const offline = { skip: process.env.SIFT_TEST_OFFLINE === '1' && 'SIFT_TEST_OFFLINE=1' }
const wheelDir = process.env.SIFT_TEST_OFFLINE === '1' ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'sift-test-wheel-'))

function node(script, args, cwd = root) {
  return spawnSync(process.execPath, [path.join(root, 'scripts/release', script), ...args], { cwd, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024 })
}

test.after(() => {
  if (wheelDir) fs.rmSync(wheelDir, { recursive: true, force: true })
})

function tarList(file) {
  return spawnSync('tar', ['-tzf', file], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((entry) => entry.replace(/^package\//, '')).sort()
}

function tarRead(file, entry) {
  return spawnSync('tar', ['-xOf', file, `package/${entry}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout
}

function tarBytes(file, entry) {
  return spawnSync('tar', ['-xOf', file, `package/${entry}`], { maxBuffer: 64 * 1024 * 1024 }).stdout
}

// 解包 → 改动 → 重新打包(制造结构被破坏的 tarball)
function repack(file, mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-repack-'))
  try {
    spawnSync('tar', ['-xzf', file, '-C', dir])
    mutate(path.join(dir, 'package'))
    const out = `${file}.tampered.tgz`
    const packed = spawnSync('tar', ['-czf', out, '-C', dir, 'package'])
    assert.equal(packed.status, 0, packed.stderr)
    return out
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// 把打包涉及的全部输入复制成一份临时仓根:需要「改坏 package.json / 版本号」的用例在这里改,不碰真实仓
function copyRoot(dir) {
  for (const entry of ['package.json', 'pyproject.toml', 'LICENSE', 'NOTICE.md', 'README.md', 'src']) {
    fs.cpSync(path.join(root, entry), path.join(dir, entry), { recursive: true, filter: (source) => !source.includes('__pycache__') })
  }
  for (const entry of ['bin', 'lib', 'scripts']) fs.cpSync(path.join(root, entry), path.join(dir, entry), { recursive: true })
  fs.mkdirSync(path.join(dir, 'python'), { recursive: true })
  if (wheelDir) for (const file of fs.readdirSync(wheelDir)) fs.copyFileSync(path.join(wheelDir, file), path.join(dir, 'python', file))
  return (script, args) => spawnSync(process.execPath, [path.join(dir, 'scripts/release', script), ...args], { cwd: dir, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024 })
}

test('build-wheel produces a wheel that carries every module and every package data file', offline, () => {
  const build = node('wheel.mjs', ['--out', wheelDir, '--python', python])
  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`)
  const wheel = path.join(wheelDir, wheelName(pythonVersion(pkg.version)))
  assert.ok(fs.existsSync(wheel), `expected ${wheel}`)
  assert.match(build.stdout, /\d+ modules, 7 data files/, 'sift ships exactly 7 non-.py package data files')
  for (const leftover of ['build', 'src/sift.egg-info']) assert.equal(fs.existsSync(path.join(root, leftover)), false, `${leftover} must be cleaned after the in-tree build`)
})

test('wheel METADATA declares the Apache-2.0 license', offline, () => {
  const wheel = path.join(wheelDir, wheelName(pythonVersion(pkg.version)))
  assert.ok(fs.existsSync(wheel), 'previous test must have built the wheel')
  const read = spawnSync(python, ['-c', [
    'import sys, zipfile',
    'z = zipfile.ZipFile(sys.argv[1])',
    'name = [n for n in z.namelist() if n.endswith(".dist-info/METADATA")][0]',
    'print(z.read(name).decode("utf-8"))',
  ].join('\n'), wheel], { encoding: 'utf8' })
  assert.equal(read.status, 0, read.stderr)
  assert.match(read.stdout, /^License: Apache-2\.0$/m, 'wheel METADATA must carry the Apache-2.0 license field')
})

test('wheel check fails when a data file is missing from the wheel', offline, () => {
  const wheel = path.join(wheelDir, wheelName(pythonVersion(pkg.version)))
  assert.ok(fs.existsSync(wheel), 'previous test must have built the wheel')
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-wheel-broken-'))
  const broken = path.join(brokenDir, wheelName(pythonVersion(pkg.version)))
  // 复制 zip,故意丢掉 defaults.yaml——这正是 2.7.0 之前 pyproject.toml 的状态(只有 SKILL.md 被声明)
  const result = spawnSync(python, ['-c', [
    'import sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as src, zipfile.ZipFile(sys.argv[2], "w") as dst:',
    '    for item in src.infolist():',
    '        if item.filename != "sift/config/defaults.yaml": dst.writestr(item, src.read(item.filename))',
  ].join('\n'), wheel, broken], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)

  const check = spawnSync(process.execPath, ['--input-type=module', '-e', [
    "import { wheelProblems } from " + JSON.stringify(new URL('../../scripts/release/wheel.mjs', import.meta.url).href),
    `const problems = wheelProblems(${JSON.stringify(broken)}, { root: ${JSON.stringify(root)}, version: ${JSON.stringify(pkg.version)}, python: ${JSON.stringify(python)} })`,
    'console.log(JSON.stringify(problems))',
  ].join('; ')], { encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
  assert.deepEqual(JSON.parse(check.stdout), ['missing from wheel: sift/config/defaults.yaml'])
  fs.rmSync(brokenDir, { recursive: true, force: true })
})

test('build-artifacts + check-tarballs: two platform-independent main packages', offline, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-pack-test-'))
  try {
    // 在一份带 wheel 的临时仓根里跑:真实仓根没有 python/(wheel 是构建产物,不入库)
    const runIn = copyRoot(path.join(dir, 'root'))
    const out = path.join(dir, 'out')
    const build = runIn('build-artifacts.mjs', ['--out', out])
    assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`)
    assert.deepEqual(fs.readdirSync(out).sort(), ['cannbot-sift', 'context-sift'].map((name) => `${name}-${pkg.version}.tgz`).sort())

    const check = runIn('check-tarballs.mjs', ['--dir', out])
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`)

    // 主包结构:启动器 + wheel,别无他物(README 由 npm 无条件带入)
    const main = path.join(out, `context-sift-${pkg.version}.tgz`)
    const expectedFiles = ['LICENSE', 'NOTICE.md', 'README.md', 'bin/sift.mjs', 'lib/launch.mjs', 'lib/python.mjs', `python/${wheelName(pythonVersion(pkg.version))}`, 'package.json']
    assert.deepEqual(tarList(main), expectedFiles.sort())
    const manifest = JSON.parse(tarRead(main, 'package.json'))
    assert.equal(manifest.name, 'context-sift')
    assert.deepEqual(manifest.bin, { sift: './bin/sift.mjs' })
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'os', 'cpu']) assert.equal(manifest[field], undefined, field)

    // cannbot-sift:bin / lib / wheel 与 context-sift 逐字节相同,只有 package.json 的包名 / 描述 / 关键词不同,
    // 且脚本里不出现 context-sift
    const cannbot = path.join(out, `cannbot-sift-${pkg.version}.tgz`)
    for (const entry of ['bin/sift.mjs', 'lib/launch.mjs', 'lib/python.mjs', `python/${wheelName(pythonVersion(pkg.version))}`]) {
      assert.equal(tarBytes(cannbot, entry).equals(tarBytes(main, entry)), true, `${entry} must be byte-identical across brands`)
    }
    for (const entry of ['bin/sift.mjs', 'lib/launch.mjs', 'lib/python.mjs']) {
      assert.equal(tarRead(cannbot, entry).includes('context-sift'), false, `${entry} leaks the source brand`)
    }
    const variant = JSON.parse(tarRead(cannbot, 'package.json'))
    assert.equal(variant.name, 'cannbot-sift')
    assert.notEqual(variant.description, manifest.description)
    assert.ok(variant.keywords.includes('cannbot'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('check-tarballs rejects a tarball with an extra file, a dependency declaration, or a missing wheel', offline, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-pack-test-'))
  try {
    const runIn = copyRoot(path.join(dir, 'root'))
    const out = path.join(dir, 'out')
    assert.equal(runIn('build-artifacts.mjs', ['--out', out]).status, 0)

    const cases = [
      ['extra file', (pkgDir) => fs.writeFileSync(path.join(pkgDir, 'lib', 'extra.mjs'), ''), /unexpected file in tarball: lib\/extra\.mjs/],
      ['npm dependency', (pkgDir) => patchManifest(pkgDir, (manifest) => ({ ...manifest, dependencies: { typer: '*' } })), /dependencies must be absent/],
      ['install script', (pkgDir) => patchManifest(pkgDir, (manifest) => ({ ...manifest, scripts: { postinstall: 'pip install -e .' } })), /install-time script postinstall is not allowed/],
      ['missing wheel', (pkgDir) => fs.rmSync(path.join(pkgDir, 'python', wheelName(pythonVersion(pkg.version)))), /missing python\//],
      ['broken wheel', (pkgDir) => fs.writeFileSync(path.join(pkgDir, 'python', wheelName(pythonVersion(pkg.version))), 'not a zip'), /wheel: cannot read/],
    ]
    const isolated = path.join(dir, 'isolated')
    for (const [label, mutate, expected] of cases) {
      // 被破坏的包单独放一个目录,按原名——check-tarballs 按包名找文件
      fs.rmSync(isolated, { recursive: true, force: true })
      fs.mkdirSync(isolated)
      const tampered = repack(path.join(out, `context-sift-${pkg.version}.tgz`), mutate)
      fs.renameSync(tampered, path.join(isolated, `context-sift-${pkg.version}.tgz`))
      fs.copyFileSync(path.join(out, `cannbot-sift-${pkg.version}.tgz`), path.join(isolated, `cannbot-sift-${pkg.version}.tgz`))
      const check = runIn('check-tarballs.mjs', ['--dir', isolated])
      assert.notEqual(check.status, 0, `${label}: must fail`)
      assert.match(`${check.stdout}\n${check.stderr}`, expected)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function patchManifest(pkgDir, mutate) {
  const file = path.join(pkgDir, 'package.json')
  fs.writeFileSync(file, JSON.stringify(mutate(JSON.parse(fs.readFileSync(file, 'utf8')))))
}

test('build-artifacts refuses a wheel that does not match the three version files', offline, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-pack-test-'))
  try {
    const runIn = copyRoot(path.join(dir, 'root'))
    const init = path.join(dir, 'root', 'src', 'sift', '__init__.py')
    fs.writeFileSync(init, fs.readFileSync(init, 'utf8').replace(`__version__ = "${pkg.version}"`, '__version__ = "0.0.1"'))
    const build = runIn('build-artifacts.mjs', ['--out', path.join(dir, 'out')])
    assert.notEqual(build.status, 0)
    assert.match(build.stderr, /version out of sync.*src\/sift\/__init__\.py=0\.0\.1/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('applyVersion rewrites all three version files so beta builds produce a matching wheel', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-version-test-'))
  try {
    copyRoot(path.join(dir, 'root'))
    const apply = spawnSync(process.execPath, ['--input-type=module', '-e', [
      "import { applyVersion, readVersions } from " + JSON.stringify(new URL('../../scripts/release/version.mjs', import.meta.url).href),
      `applyVersion(${JSON.stringify(path.join(dir, 'root'))}, "2.7.1-beta.20260101.1.1")`,
      'console.log(JSON.stringify(readVersions(' + JSON.stringify(path.join(dir, 'root')) + ')))',
    ].join('; ')], { encoding: 'utf8' })
    assert.equal(apply.status, 0, apply.stderr)
    const versions = JSON.parse(apply.stdout)
    assert.equal(versions.package, '2.7.1-beta.20260101.1.1')
    assert.equal(versions.python, '2.7.1-beta.20260101.1.1')
    // pyproject.toml 用 PEP 440 写法:npm 的 beta 版本号直接写进去 setuptools 会拒绝构建
    assert.equal(versions.pyproject, '2.7.1b20260101.post1.dev1')
    const pyproject = fs.readFileSync(path.join(dir, 'root', 'pyproject.toml'), 'utf8')
    assert.match(pyproject, /^version = "2\.7\.1b20260101\.post1\.dev1"$/m)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
