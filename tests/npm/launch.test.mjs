// 启动器(lib/launch.mjs):参数 / 退出码 / 信号透传、父进程自报、sift-guide 首启安装。
// Python 环境的准备(lib/python.mjs)见 python.test.mjs;真实安装链路见 scripts/release/smoke-install.mjs。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { GUIDE_STAMP, ensureGuide, launch, packageIdentity } from '../../lib/launch.mjs'

async function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-launch-test-'))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// 一段可执行的假 sift:把收到的 argv 与环境写进 $RECORD 文件,再按 $FAKE_EXIT 收场。
// 置 FAKE_STAY=1 时不自行退出(留给信号测试)。
function writeFakeSift(dir, body = '') {
  const file = path.join(dir, 'fake-sift')
  const script = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    "fs.writeFileSync(process.env.RECORD, JSON.stringify({ args: process.argv.slice(2), ppid: process.env.SIFT_PARENT_PID, extra: process.env.FAKE_EXTRA ?? null }))",
    body,
    "if (!process.env.FAKE_STAY) process.exit(Number(process.env.FAKE_EXIT ?? 0))",
    "else setInterval(() => {}, 1000)",
  ].join('\n')
  fs.writeFileSync(file, script, { mode: 0o755 })
  return file
}

const noGuide = async () => false
const runtime = (command, extraEnv = {}) => ({ command, args: [], extraEnv })
// 假 sift 是 shebang 脚本,Windows 上跑不了;真实 Windows 行为由发布流水线的 smoke-install 在 runner 上验
const skipOnWindows = { skip: process.platform === 'win32' ? 'fake sift is a POSIX shebang script' : false }

test('packageIdentity resolves this package through Node module resolution', () => {
  const { packageDir, version } = packageIdentity()
  assert.equal(packageDir, path.resolve(path.dirname(new URL('../../package.json', import.meta.url).pathname)))
  assert.equal(version, JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version)
})

test('launch passes args through, reports its own pid, applies the runtime env, and returns the child exit code', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const record = path.join(dir, 'record.json')
    const fake = writeFakeSift(dir)
    const exitCode = await launch(['vet', 'path with space/skill', '--flag=1'], {
      runtime: runtime(fake, { FAKE_EXTRA: 'from-runtime' }),
      guide: noGuide,
      env: { ...process.env, RECORD: record, FAKE_EXIT: '7', SIFT_PARENT_PID: '1' },
    })
    assert.equal(exitCode, 7)
    const seen = JSON.parse(fs.readFileSync(record, 'utf8'))
    assert.deepEqual(seen.args, ['vet', 'path with space/skill', '--flag=1'])
    assert.equal(seen.ppid, String(process.pid), 'SIFT_PARENT_PID must be the launcher pid')
    assert.equal(seen.extra, 'from-runtime', 'extraEnv from the runtime (--target PYTHONPATH) must reach sift')
  })
})

test('launch supports a runtime that runs sift through an interpreter (-c), as the --target fallback does', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const record = path.join(dir, 'record.json')
    const fake = writeFakeSift(dir)
    // -e 模式下 argv 从第 1 项起才是用户参数
    const source = "require('node:fs').writeFileSync(process.env.RECORD, JSON.stringify(process.argv.slice(1))); process.exit(5)"
    const exitCode = await launch(['x'], { runtime: { command: process.execPath, args: ['-e', source], extraEnv: {} }, guide: noGuide, env: { ...process.env, RECORD: record, FAKE_EXIT: '5' } })
    assert.equal(exitCode, 5)
    assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), ['x'], 'runtime args come first, user args after')
  })
})

test('launch maps a signal-killed child to 128+signal', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const fake = writeFakeSift(dir, "process.kill(process.pid, 'SIGKILL')")
    assert.equal(await launch([], { runtime: runtime(fake), guide: noGuide, env: { ...process.env, RECORD: path.join(dir, 'r') } }), 137)
  })
})

test('launch forwards SIGTERM to the child and returns its exit code', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const ready = path.join(dir, 'ready')
    const fake = writeFakeSift(dir, "fs.writeFileSync(process.env.READY, ''); process.on('SIGTERM', () => process.exit(43))")
    const launched = launch([], { runtime: runtime(fake), guide: noGuide, env: { ...process.env, RECORD: path.join(dir, 'r'), READY: ready, FAKE_STAY: '1' } })
    for (let waited = 0; !fs.existsSync(ready); waited += 20) {
      assert.ok(waited < 10_000, 'fake sift never signalled readiness')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    process.kill(process.pid, 'SIGTERM') // 只发给启动器(本进程),子进程收不到——必须由启动器转发
    assert.equal(await launched, 43)
  })
})

test('launch resolves 1 and prints a plain line when the runtime cannot be spawned', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const original = console.error
    let printed = ''
    console.error = (message) => (printed += message)
    try {
      const exitCode = await launch([], { runtime: runtime(path.join(dir, 'missing')), guide: noGuide, env: { ...process.env, RECORD: path.join(dir, 'r') } })
      assert.equal(exitCode, 1)
      assert.match(printed, /^sift: failed to start \(.*ENOENT/)
    } finally {
      console.error = original
    }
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

    assert.equal(await ensureGuide({ runtime: runtime(fake), env, stamp, warn }), true)
    assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')).args, ['guide', 'install'])
    assert.ok(fs.existsSync(stamp), 'stamp must be written after a successful install')
    assert.equal(await ensureGuide({ runtime: runtime(fake), env, stamp, warn }), false, 'second run must not install again')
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

    assert.equal(await ensureGuide({ runtime: runtime(fake), env: { ...process.env, RECORD: record, SIFT_GUIDE: 'off' }, stamp, warn }), false)
    assert.equal(fs.readFileSync(record, 'utf8'), '', 'off: sift must not be spawned for guide install')

    assert.equal(await ensureGuide({ runtime: runtime(fake), env: { ...process.env, RECORD: record, FAKE_EXIT: '1' }, stamp, warn }), false)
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

    const outcome = await ensureGuide({ runtime: runtime(fake), env, stamp, warn: (message) => warnings.push(message) })
    assert.equal(outcome, true, 'guide install is idempotent; a failed marker write must resolve true, not throw')
    assert.match(warnings[0], /sift-guide skill installed/)
  })
})

test('launch does not pre-install the guide when the command itself is `sift guide ...`', skipOnWindows, async () => {
  await withTemp(async (dir) => {
    const record = path.join(dir, 'record.json')
    const fake = writeFakeSift(dir)
    let guideCalls = 0
    await launch(['guide', 'install'], { runtime: runtime(fake), guide: async () => (guideCalls += 1), env: { ...process.env, RECORD: record } })
    assert.equal(guideCalls, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')).args, ['guide', 'install'])
  })
})

test('the guide stamp lives under ~/.cache/sift (same place the Python side keeps its caches)', () => {
  assert.equal(GUIDE_STAMP, path.join(os.homedir(), '.cache', 'sift', 'guide-installed'))
})

test('bin/sift.mjs exits 1 with a plain message when the package has no wheel', async () => {
  await withTemp((dir) => {
    // 把启动器复制到一个「包里没有 wheel」的目录
    const libDir = path.join(dir, 'lib')
    fs.mkdirSync(libDir)
    for (const file of ['launch.mjs', 'python.mjs']) fs.copyFileSync(new URL(`../../lib/${file}`, import.meta.url), path.join(libDir, file))
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0' }))
    fs.mkdirSync(path.join(dir, 'bin'))
    fs.copyFileSync(new URL('../../bin/sift.mjs', import.meta.url), path.join(dir, 'bin', 'sift.mjs'))
    const result = spawnSync(process.execPath, [path.join(dir, 'bin', 'sift.mjs'), '--version'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, SIFT_GUIDE: 'off' },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /sift: the sift wheel is missing from this package/)
    assert.equal(result.stdout, '')
  })
})
