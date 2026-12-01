// 打包链路(build-artifacts → check-tarballs)用假二进制走通:7 个 tgz 的结构、品牌翻转、漂移哨兵。
// 真二进制的行为由 build-binary.mjs 的冒烟与 smoke-install.mjs 覆盖(需要 PyInstaller,不在这里跑)。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { TARGETS, platformPackage, releaseAsset } from '../../lib/targets.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

function node(script, args) {
  return spawnSync(process.execPath, [path.join(root, 'scripts/release', script), ...args], { cwd: root, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
}

function tarList(file) {
  return spawnSync('tar', ['-tzf', file], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((entry) => entry.replace(/^package\//, '')).sort()
}

function tarRead(file, entry) {
  return spawnSync('tar', ['-xOf', file, `package/${entry}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout
}

// 把打包涉及的最小文件集复制成一份临时仓根:需要「改坏 package.json」的用例在这里改,
// 不碰真实仓(其它测试文件并行读着它)
function copyRoot(dir) {
  fs.mkdirSync(dir, { recursive: true })
  for (const entry of ['package.json', 'LICENSE', 'NOTICE.md', 'README.md']) fs.copyFileSync(path.join(root, entry), path.join(dir, entry))
  fs.cpSync(path.join(root, 'bin'), path.join(dir, 'bin'), { recursive: true })
  fs.cpSync(path.join(root, 'lib'), path.join(dir, 'lib'), { recursive: true })
  fs.cpSync(path.join(root, 'scripts'), path.join(dir, 'scripts'), { recursive: true })
  return (script, args) => spawnSync(process.execPath, [path.join(dir, 'scripts/release', script), ...args], { cwd: dir, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
}

function fakeBinaries(dir) {
  for (const target of TARGETS) {
    const targetDir = path.join(dir, target.name)
    fs.mkdirSync(targetDir, { recursive: true })
    // check-tarballs 要求 ≥5MB,防假产物混进发布;全零内容压缩后极小
    fs.writeFileSync(path.join(targetDir, target.binary), Buffer.alloc(6 * 1024 * 1024), { mode: 0o755 })
  }
}

test('build-artifacts + check-tarballs: full five-target set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-pack-test-'))
  try {
    const binaries = path.join(dir, 'binaries')
    const out = path.join(dir, 'out')
    fakeBinaries(binaries)

    const build = node('build-artifacts.mjs', ['--binaries', binaries, '--out', out])
    assert.equal(build.status, 0, build.stderr)
    const expected = ['context-sift', 'cannbot-sift', ...TARGETS.map((target) => platformPackage(target))].map((name) => `${name}-${pkg.version}.tgz`).sort()
    assert.deepEqual(fs.readdirSync(out).sort(), expected)

    const check = node('check-tarballs.mjs', ['--dir', out])
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`)

    // 主包结构:白名单 + 精确锁定的平台包
    const main = path.join(out, `context-sift-${pkg.version}.tgz`)
    assert.deepEqual(tarList(main), ['LICENSE', 'NOTICE.md', 'README.md', 'bin/sift.mjs', 'lib/launch.mjs', 'lib/targets.mjs', 'package.json'])
    const manifest = JSON.parse(tarRead(main, 'package.json'))
    assert.equal(manifest.name, 'context-sift')
    assert.deepEqual(manifest.bin, { sift: './bin/sift.mjs' })
    for (const [name, range] of Object.entries(manifest.optionalDependencies)) assert.equal(range, pkg.version, name)

    // cannbot-sift:bin / lib 与 context-sift 完全相同,只有 package.json 的包名 / 描述 / 关键词不同,
    // 且脚本里不出现 context-sift
    const cannbot = path.join(out, `cannbot-sift-${pkg.version}.tgz`)
    for (const entry of ['bin/sift.mjs', 'lib/launch.mjs', 'lib/targets.mjs']) {
      assert.equal(tarRead(cannbot, entry), tarRead(main, entry), `${entry} must be byte-identical across brands`)
      assert.equal(tarRead(cannbot, entry).includes('context-sift'), false, `${entry} leaks the source brand`)
    }
    const variant = JSON.parse(tarRead(cannbot, 'package.json'))
    assert.equal(variant.name, 'cannbot-sift')
    assert.notEqual(variant.description, manifest.description)
    assert.ok(variant.keywords.includes('cannbot'))

    // 平台包:os / cpu 约束 + 二进制 + 许可证文件,别无他物
    for (const target of TARGETS) {
      const file = path.join(out, `${platformPackage(target)}-${pkg.version}.tgz`)
      assert.deepEqual(tarList(file), ['LICENSE', 'NOTICE.md', `binary/${target.binary}`, 'package.json'].sort())
      const platform = JSON.parse(tarRead(file, 'package.json'))
      assert.deepEqual(platform.os, [target.os])
      assert.deepEqual(platform.cpu, [target.arch])
      assert.equal(platform.bin, undefined)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('build-artifacts refuses to run when optionalDependencies drifted from the target table', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-pack-test-'))
  try {
    const runIn = copyRoot(path.join(dir, 'root'))
    const binaries = path.join(dir, 'binaries')
    fakeBinaries(binaries)
    const packagePath = path.join(dir, 'root', 'package.json')
    const drifted = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
    drifted.optionalDependencies['sift-bin-linux-x64'] = '0.0.0'
    fs.writeFileSync(packagePath, JSON.stringify(drifted))
    const build = runIn('build-artifacts.mjs', ['--binaries', binaries, '--out', path.join(dir, 'out')])
    assert.notEqual(build.status, 0)
    assert.match(build.stderr, /optionalDependencies out of sync/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('build-artifacts fails when a requested binary is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-pack-test-'))
  try {
    fakeBinaries(path.join(dir, 'binaries'))
    fs.rmSync(path.join(dir, 'binaries', 'win32-x64', 'sift.exe'))
    const build = node('build-artifacts.mjs', ['--binaries', path.join(dir, 'binaries'), '--out', path.join(dir, 'out')])
    assert.notEqual(build.status, 0)
    assert.match(build.stderr, /missing binary for win32-x64/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('check-tarballs fails when the full set is expected but a platform artifact is absent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-pack-test-'))
  try {
    const binaries = path.join(dir, 'binaries')
    const out = path.join(dir, 'out')
    fakeBinaries(binaries)
    assert.equal(node('build-artifacts.mjs', ['--binaries', binaries, '--out', out, '--targets', 'linux-x64']).status, 0)
    const check = node('check-tarballs.mjs', ['--dir', out])
    assert.notEqual(check.status, 0)
    assert.match(check.stderr, /missing artifact: .*sift-bin-(?!linux-x64)[a-z0-9-]+-/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 桩 tar:拦截平台包(sift-bin-*)的 -tvzf,输出指定列序的 listing;主包与 -xOf 仍走真 tar。
function stubTarForPlatform(dir, lines) {
  const realTar = spawnSync('which', ['tar'], { encoding: 'utf8' }).stdout.trim() || 'tar'
  const binDir = path.join(dir, 'bin')
  fs.mkdirSync(binDir)
  const stub = path.join(binDir, 'tar')
  fs.writeFileSync(stub, [
    '#!/usr/bin/env node',
    "const { spawnSync } = require('node:child_process')",
    'const args = process.argv.slice(2)',
    "const delegate = () => { const r = spawnSync(process.env.REAL_TAR, args, { stdio: 'inherit' }); process.exit(r.status ?? 1) }",
    "if (!args.includes('-tvzf') || !/sift-bin-/.test(args[args.length - 1])) delegate()",
    ...lines.map((line) => `console.log(${JSON.stringify(line)})`),
  ].join('\n'), { mode: 0o755 })
  return { binDir, realTar }
}

function runCheckWithStub(dir, out, stubEnv) {
  return spawnSync(process.execPath, [path.join(root, 'scripts/release/check-tarballs.mjs'), '--dir', out, '--targets', 'linux-x64'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, ...stubEnv },
  })
}

// npm pack 在 mac 上(bsdtar)的实际列序:mode links uid gid size <Mon> day year path,owner 是数字 uid。
const BSDTAR_NUMERIC = [
  '-rw-r--r-- 0 0 0   11358 Oct 26  1985 package/LICENSE',
  '-rw-r--r-- 0 0 0    1272 Oct 26  1985 package/NOTICE.md',
  '-rw-r--r-- 0 0 0     842 Oct 26  1985 package/package.json',
  '-rwxr-xr-x 0 0 0 6291456 Oct 26  1985 package/binary/sift',
]

test('check-tarballs reads the binary size by date anchor in bsdtar numeric-owner listing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-pack-test-'))
  try {
    const binaries = path.join(dir, 'binaries')
    const out = path.join(dir, 'out')
    fakeBinaries(binaries)
    assert.equal(node('build-artifacts.mjs', ['--binaries', binaries, '--out', out, '--targets', 'linux-x64']).status, 0)

    const { binDir, realTar } = stubTarForPlatform(dir, BSDTAR_NUMERIC)
    const check = runCheckWithStub(dir, out, { PATH: `${binDir}:${process.env.PATH}`, REAL_TAR: realTar })
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`)
    assert.match(check.stdout, /binary 6\.0 MB/, 'a real 6MB binary must not be misread as 0 bytes')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('check-tarballs rejects a platform package when the tar listing yields no recognizable date column', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-pack-test-'))
  try {
    const binaries = path.join(dir, 'binaries')
    const out = path.join(dir, 'out')
    fakeBinaries(binaries)
    assert.equal(node('build-artifacts.mjs', ['--binaries', binaries, '--out', out, '--targets', 'linux-x64']).status, 0)

    const noDate = [
      '-rw-r--r-- 0 0 11358 package/LICENSE',
      '-rw-r--r-- 0 0  1272 package/NOTICE.md',
      '-rw-r--r-- 0 0   842 package/package.json',
      '-rwxr-xr-x 0 0 6291456 package/binary/sift',
    ]
    const { binDir, realTar } = stubTarForPlatform(dir, noDate)
    const check = runCheckWithStub(dir, out, { PATH: `${binDir}:${process.env.PATH}`, REAL_TAR: realTar })
    assert.notEqual(check.status, 0, check.stdout)
    assert.match(check.stderr, /not a real sift build/, 'an unparseable binary size must fail loudly, not silently pass')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('stage-release-assets derives asset names from the target table, not a hardcoded list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-stage-test-'))
  try {
    const binaries = path.join(dir, 'binaries')
    const out = path.join(dir, 'assets')
    fakeBinaries(binaries)

    const stage = node('stage-release-assets.mjs', ['--binaries', binaries, '--out', out])
    assert.equal(stage.status, 0, stage.stderr)

    // 附件名 = sift-<target.name>[.exe],只由 lib/targets.mjs 派生;多一个少一个都算漂移
    const expected = [...TARGETS.map((target) => releaseAsset(target)), 'SHA256SUMS'].sort()
    assert.deepEqual(fs.readdirSync(out).sort(), expected)

    // 每个附件与平台包里的二进制逐字节相同;SHA256SUMS 覆盖全部附件且哈希正确
    const sums = fs.readFileSync(path.join(out, 'SHA256SUMS'), 'utf8').trim().split('\n').sort()
    assert.equal(sums.length, TARGETS.length)
    for (const target of TARGETS) {
      const asset = path.join(out, releaseAsset(target))
      const source = path.join(binaries, target.name, target.binary)
      assert.equal(fs.readFileSync(asset).equals(fs.readFileSync(source)), true, `${target.name} asset must match its binary`)
      const hash = createHash('sha256').update(fs.readFileSync(asset)).digest('hex')
      assert.ok(sums.includes(`${hash}  ${releaseAsset(target)}`), `${target.name} must be checksummed`)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
