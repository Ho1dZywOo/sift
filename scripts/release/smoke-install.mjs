// 对本地 tgz 做真实安装冒烟(release:verify 的第二半,在 check-tarballs 之后跑)。
//
//   node scripts/release/smoke-install.mjs [--dir release-artifacts] [--targets a,b]
//
// 两个品牌各装一次全局:主包 tgz + 宿主平台的平台包 tgz → 「装完即用」四项断言见 install-check.mjs。
// 再装一次非全局(装进某个项目):首次运行同样装好 sift-guide,且只装一次——标记落盘后,用户删掉
// 技能不会被装回;SIFT_GUIDE=off 则完全不装。
// HOME 全部指向临时目录,绝不碰真实的 ~/.claude / ~/.config。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { platformPackage, targetFor } from '../../lib/targets.mjs'
import { assertInstalled, launcherPath, makeSandbox, npmInstall } from './install-check.mjs'
import { MAIN_PACKAGES } from './packages.mjs'
import { readPackageVersion } from './version.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const artifactDir = path.resolve(root, process.argv.includes('--dir') ? process.argv[process.argv.indexOf('--dir') + 1] : 'release-artifacts')
const version = readPackageVersion(root)
const hostTarget = targetFor(process.platform, process.arch)
if (!hostTarget) {
  console.error(`[release-smoke] host ${process.platform}-${process.arch} has no release target`)
  process.exit(2)
}

const platformTgz = path.join(artifactDir, `${platformPackage(hostTarget)}-${version}.tgz`)
if (!fs.existsSync(platformTgz)) {
  console.error(`[release-smoke] missing host platform artifact: ${platformTgz}`)
  process.exit(1)
}

for (const name of MAIN_PACKAGES) {
  const mainTgz = path.join(artifactDir, `${name}-${version}.tgz`)
  if (!fs.existsSync(mainTgz)) {
    console.error(`[release-smoke] missing artifact: ${mainTgz}`)
    process.exit(1)
  }

  // 全局安装:第一次运行 `sift` 就装好 sift-guide(npm 包不含任何安装脚本)
  const global = makeSandbox(`${name}-global`)
  try {
    npmInstall(global, [mainTgz, platformTgz], { global: true })
    assertInstalled({ sandbox: global, version, label: `${name}@${version} (global)` })
  } finally {
    global.cleanup()
  }

  // 非全局安装:首次运行同样装好 sift-guide,且只装一次
  const local = makeSandbox(`${name}-local`)
  try {
    const project = path.join(local.temp, 'project')
    fs.mkdirSync(project)
    npmInstall(local, [mainTgz, platformTgz], { global: false, prefix: project })
    const localLauncher = path.join(project, 'node_modules', '.bin', process.platform === 'win32' ? 'sift.cmd' : 'sift')
    const run = (args, extraEnv = {}) => spawnSync(localLauncher, args, { cwd: project, env: { ...local.env, ...extraEnv }, encoding: 'utf8' })
    const skillFile = path.join(local.home, '.claude', 'skills', 'sift-guide', 'SKILL.md')
    const stamp = path.join(local.home, '.cache', 'sift', 'guide-installed')

    // 首次运行:装好 + 落标记
    const first = run(['--version'])
    if (first.status !== 0 || first.stdout.trim() !== `sift ${version}`) {
      throw new Error(`${name} (local): node_modules/.bin/sift --version → exit ${first.status}, ${JSON.stringify(first.stdout.trim())}`)
    }
    if (!fs.existsSync(skillFile) || !fs.existsSync(stamp)) {
      throw new Error(`${name} (local): first run did not install sift-guide / stamp (${skillFile})`)
    }
    // 只装一次:删掉技能后再次运行不会装回
    fs.rmSync(path.join(local.home, '.claude', 'skills', 'sift-guide'), { recursive: true, force: true })
    run(['--version'])
    if (fs.existsSync(skillFile)) throw new Error(`${name} (local): sift-guide was re-installed after the user removed it (stamp must prevent this)`)
    console.log(`[release-smoke] ${name}@${version} (local): sift OK, guide installed once`)
  } finally {
    local.cleanup()
  }
}

// SIFT_GUIDE=off:首次运行完全不装、不落标记
{
  const off = makeSandbox('sift-guide-off')
  try {
    off.env.SIFT_GUIDE = 'off'
    const project = path.join(off.temp, 'project')
    fs.mkdirSync(project)
    npmInstall(off, [path.join(artifactDir, `context-sift-${version}.tgz`), platformTgz], { global: false, prefix: project })
    const launcher = path.join(project, 'node_modules', '.bin', process.platform === 'win32' ? 'sift.cmd' : 'sift')
    const result = spawnSync(launcher, ['--version'], { cwd: project, env: off.env, encoding: 'utf8' })
    if (result.status !== 0 || result.stdout.trim() !== `sift ${version}`) throw new Error(`SIFT_GUIDE=off: sift --version → exit ${result.status}`)
    for (const unwanted of [path.join(off.home, '.claude'), path.join(off.home, '.config'), path.join(off.home, '.cache', 'sift', 'guide-installed')]) {
      if (fs.existsSync(unwanted)) throw new Error(`SIFT_GUIDE=off: ${unwanted} was created`)
    }
    console.log(`[release-smoke] SIFT_GUIDE=off: sift OK, nothing written to HOME`)
  } finally {
    off.cleanup()
  }
}
