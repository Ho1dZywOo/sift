// 启动器(lib/launch.mjs):二进制定位、可执行位自愈、参数 / 退出码 / 信号透传、父进程自报、sift-guide 首启安装。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LaunchError, GUIDE_STAMP, ensureGuide, launch, resolveBinary } from '../../lib/launch.mjs'
import { TARGETS, targetFor } from '../../lib/targets.mjs'

const host = targetFor(process.platform, process.arch)

// async 感知:目录在用例体(含其子进程)跑完之后才删
async function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-launch-test-'))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function fakePlatformPackage(dir, { binary = true, mode } = {}) {
  const packageName = `sift-bin-${host.name}`
  const packageDir = path.join(dir, 'node_modules', packageName)
  fs.mkdirSync(path.join(packageDir, 'binary'), { recursive: true })
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: packageName }))
  if (binary) {
    fs.writeFileSync(path.join(packageDir, 'binary', host.binary), '#!/bin/sh\nexit 0\n', { mode: mode ?? 0o644 })
  }
  // 模拟 Node 的模块解析:`<name>/package.json` → 平台包目录下的 package.json
  const fakeRequire = { resolve: (id) => path.join(dir, 'node_modules', id) }
  return { packageDir, fakeRequire, binaryPath: path.join(packageDir, 'binary', host.binary) }
}

// 一段可执行的假 sift:把收到的 argv 与环境写进 $RECORD 文件,再按 $FAKE_EXIT / $FAKE_SELFKILL 收场
// 置 FAKE_STAY=1 时假 sift 不自行退出(留给信号测试)
function writeFakeSift(dir, body = '') {
  const file = path.join(dir, 'fake-sift')
  const script = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    "fs.writeFileSync(process.env.RECORD, JSON.stringify({ args: process.argv.slice(2), ppid: process.env.SIFT_PARENT_PID, parentPid: process.env.SIFT_PARENT_PID_LAUNCHER }))",
    body,
    "if (!process.env.FAKE_STAY) process.exit(Number(process.env.FAKE_EXIT ?? 0))",
    "else setInterval(() => {}, 1000)",
  ].join('\n')
  fs.writeFileSync(file, script, { mode: 0o755 })
  return file
}

const noGuide = async () => false
// 假 sift 是 shebang 脚本,Windows 上跑不了;真实 Windows 行为由 release 流水线的 smoke-binary 在 runner 上验
const skipOnWindows = { skip: process.platform === 'win32' ? 'fake binary is a POSIX shebang script' : false }

test('resolveBinary locates the host platform package through module resolution', async () => {
  await withTemp((dir) => {
    const { fakeRequire, binaryPath } = fakePlatformPackage(dir)
    assert.equal(resolveBinary(process.platform, process.arch, fakeRequire), binaryPath)
  })
})

test('resolveBinary self-heals a lost executable bit (7zip-bin lesson)', { skip: process.platform === 'win32' }, async () => {
  await withTemp((dir) => {
    const { fakeRequire, binaryPath } = fakePlatformPackage(dir, { mode: 0o644 })
    resolveBinary(process.platform, process.arch, fakeRequire)
    assert.notEqual(fs.statSync(binaryPath).mode & 0o111, 0, 'binary must be executable after resolve')
  })
})

test('resolveBinary explains unsupported platforms and lists the supported ones', () => {
  for (const [osName, arch] of [['freebsd', 'x64'], ['linux', 'riscv64'], ['win32', 'arm64']]) {
    assert.throws(() => resolveBinary(osName, arch, () => {}), (error) => error instanceof LaunchError && error.message.includes(`${osName}-${arch}`) && TARGETS.every((t) => error.message.includes(t.name)))
  }
})

test('resolveBinary names the missing platform package and how to install it', async () => {
  await withTemp((dir) => {
    const fakeRequire = {
      resolve: (id) => {
        throw Object.assign(new Error(`Cannot find module '${id}'`), { code: 'MODULE_NOT_FOUND' })
      },
    }
    assert.throws(() => resolveBinary(process.platform, process.arch, fakeRequire), (error) => error instanceof LaunchError && error.message.includes(`sift-bin-${host.name}`) && error.message.includes('npm i -g'))
  })
})

test('resolveBinary reports a platform package whose binary is missing', async () => {
  await withTemp((dir) => {
    const { fakeRequire } = fakePlatformPackage(dir, { binary: false })
    assert.throws(() => resolveBinary(process.platform, process.arch, fakeRequire), (error) => error instanceof LaunchError && error.message.includes('binary is missing'))
  })
})

test('launch passes args through, reports its own pid, and returns the child exit code', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const record = path.join(dir, 'record.json')
    const fake = writeFakeSift(dir)
    const exitCode = await launch(['vet', 'path with space/skill', '--flag=1'], {
      binary: fake,
      guide: noGuide,
      env: { ...process.env, RECORD: record, FAKE_EXIT: '7', SIFT_PARENT_PID_LAUNCHER: String(process.pid) },
    })
    assert.equal(exitCode, 7)
    const seen = JSON.parse(fs.readFileSync(record, 'utf8'))
    assert.deepEqual(seen.args, ['vet', 'path with space/skill', '--flag=1'])
    assert.equal(seen.ppid, String(process.pid), 'SIFT_PARENT_PID must be the launcher pid')
  })
})

test('launch maps a signal-killed child to 128+signal', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const fake = writeFakeSift(dir, "process.kill(process.pid, 'SIGKILL')")
    assert.equal(await launch([], { binary: fake, guide: noGuide, env: { ...process.env, RECORD: path.join(dir, 'r') } }), 137)
  })
})

test('launch forwards SIGTERM to the child and returns its exit code', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const ready = path.join(dir, 'ready')
    const fake = writeFakeSift(dir, "fs.writeFileSync(process.env.READY, ''); process.on('SIGTERM', () => process.exit(43))")
    const launched = launch([], { binary: fake, guide: noGuide, env: { ...process.env, RECORD: path.join(dir, 'r'), READY: ready, FAKE_STAY: '1' } })
    for (let waited = 0; !fs.existsSync(ready); waited += 20) {
      assert.ok(waited < 10_000, 'fake sift never signalled readiness')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    process.kill(process.pid, 'SIGTERM') // 只发给启动器(本进程),子进程收不到——必须由启动器转发
    assert.equal(await launched, 43)
  })
})

test('ensureGuide installs once, then never again until the stamp is removed', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const record = path.join(dir, 'record.json')
    const stamp = path.join(dir, 'stamp')
    const fake = writeFakeSift(dir)
    const env = { ...process.env, RECORD: record }
    const warnings = []
    const warn = (message) => warnings.push(message)

    assert.equal(await ensureGuide({ binary: fake, env, stamp, warn }), true)
    assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')).args, ['guide', 'install'])
    assert.ok(fs.existsSync(stamp), 'stamp must be written after a successful install')
    assert.equal(await ensureGuide({ binary: fake, env, stamp, warn }), false, 'second run must not install again')
    assert.match(warnings[0], /sift-guide skill installed/)
    assert.equal(warnings.length, 1)
  })
})

test('ensureGuide honours SIFT_GUIDE=off and does not stamp a failed install', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const record = path.join(dir, 'record.json')
    const stamp = path.join(dir, 'stamp')
    const fake = writeFakeSift(dir)
    const warn = () => {}
    fs.writeFileSync(record, '')

    assert.equal(await ensureGuide({ binary: fake, env: { ...process.env, RECORD: record, SIFT_GUIDE: 'off' }, stamp, warn }), false)
    assert.equal(fs.readFileSync(record, 'utf8'), '', 'off: the binary must not be spawned for guide install')

    assert.equal(await ensureGuide({ binary: fake, env: { ...process.env, RECORD: record, FAKE_EXIT: '1' }, stamp, warn }), false)
    assert.equal(fs.existsSync(stamp), false, 'a failed install must not be stamped')
  })
})

test('ensureGuide resolves true even when the stamp cannot be written (marker failure must not kill the launcher)', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const record = path.join(dir, 'record.json')
    const fake = writeFakeSift(dir)
    // 父组件是普通文件 → mkdirSync 必抛 ENOTDIR(root 也拦得住),模拟 ~/.cache/sift 被 sudo 写成 root 属主 / 磁盘满
    const blocker = path.join(dir, 'blocker')
    fs.writeFileSync(blocker, '')
    const stamp = path.join(blocker, 'guide-installed')
    const warnings = []
    const env = { ...process.env, RECORD: record }

    const outcome = await ensureGuide({ binary: fake, env, stamp, warn: (message) => warnings.push(message) })
    assert.equal(outcome, true, 'guide install is idempotent; a failed marker write must resolve true, not throw')
    assert.match(warnings[0], /sift-guide skill installed/)
  })
})

test('launch does not pre-install the guide when the command itself is `sift guide ...`', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const record = path.join(dir, 'record.json')
    const fake = writeFakeSift(dir)
    let guideCalls = 0
    await launch(['guide', 'install'], { binary: fake, guide: async () => (guideCalls += 1), env: { ...process.env, RECORD: record } })
    assert.equal(guideCalls, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')).args, ['guide', 'install'])
  })
})

test('the guide stamp lives under ~/.cache/sift (same place the Python side keeps its caches)', () => {
  assert.equal(GUIDE_STAMP, path.join(os.homedir(), '.cache', 'sift', 'guide-installed'))
})

test('bin/sift.mjs exits 1 with a plain message when no platform package is installed', async () => {
  await withTemp((dir) => {
    // 让模块解析找不到任何 sift-bin-*:把启动器复制到一个没有 node_modules 的目录
    const binDir = path.join(dir, 'bin')
    const libDir = path.join(dir, 'lib')
    fs.mkdirSync(libDir)
    fs.copyFileSync(new URL('../../lib/launch.mjs', import.meta.url), path.join(libDir, 'launch.mjs'))
    fs.copyFileSync(new URL('../../lib/targets.mjs', import.meta.url), path.join(libDir, 'targets.mjs'))
    fs.mkdirSync(binDir)
    fs.copyFileSync(new URL('../../bin/sift.mjs', import.meta.url), path.join(binDir, 'sift.mjs'))
    const result = spawnSync(process.execPath, [path.join(binDir, 'sift.mjs'), '--version'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, SIFT_GUIDE: 'off' },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /sift: platform package sift-bin-[a-z0-9-]+ is not installed/)
    assert.equal(result.stdout, '')
  })
})
