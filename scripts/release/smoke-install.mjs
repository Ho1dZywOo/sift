// 对本地 tgz 做真实安装冒烟(release:verify 的第二半,在 check-tarballs 之后跑)。
//
//   node scripts/release/smoke-install.mjs [--dir release-artifacts]
//
// 两个品牌各装一次全局 → 「装完即用」断言见 install-check.mjs(首次运行建好 Python 环境、装好 sift-guide,
// 第二次运行直接拉起)。再装一次非全局(装进某个项目),用真实安装核对 sift-guide 的同步规则:
// 包里的内容变了就更新、用户改过的不覆盖、用户删掉的不装回。最后核对 SIFT_GUIDE=off 完全不装。
// HOME 全部指向临时目录,绝不碰真实的 ~/.claude / ~/.config / ~/.cache。
// 需要宿主机有 Python 3.10+ 且能访问 PyPI(或经 PIP_INDEX_URL 指定的镜像)——这就是用户机器的前提。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LAUNCHER_SPAWN, assertInstalled, guideSkillFiles, guideStateFile, readGuideState, makeSandbox, npmInstall, provisionedEnvironment } from './install-check.mjs'
import { MAIN_PACKAGES } from './packages.mjs'
import { readPackageVersion } from './version.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const artifactDir = path.resolve(root, process.argv.includes('--dir') ? process.argv[process.argv.indexOf('--dir') + 1] : 'release-artifacts')
const version = readPackageVersion(root)

for (const name of MAIN_PACKAGES) {
  const mainTgz = path.join(artifactDir, `${name}-${version}.tgz`)
  if (!fs.existsSync(mainTgz)) {
    console.error(`[release-smoke] missing artifact: ${mainTgz}`)
    process.exit(1)
  }

  // 全局安装:第一次运行 `sift` 就准备好 Python 环境并装好 sift-guide(npm 包不含任何安装脚本)
  const global = makeSandbox(`${name}-global`)
  try {
    npmInstall(global, [mainTgz], { global: true })
    assertInstalled({ sandbox: global, version, label: `${name}@${version} (global)` })
  } finally {
    global.cleanup()
  }
}

// 非全局安装:sift-guide 跟随装进去的版本,同时尊重用户的改动与删除
{
  const name = 'context-sift'
  const local = makeSandbox(`${name}-local`)
  try {
    const project = path.join(local.temp, 'project')
    fs.mkdirSync(project)
    npmInstall(local, [path.join(artifactDir, `${name}-${version}.tgz`)], { global: false, prefix: project })
    const localLauncher = path.join(project, 'node_modules', '.bin', process.platform === 'win32' ? 'sift.cmd' : 'sift')
    const run = (args, extraEnv = {}) => spawnSync(localLauncher, args, { cwd: project, env: { ...local.env, ...extraEnv }, encoding: 'utf8', timeout: 900_000, ...LAUNCHER_SPAWN })
    const skillFile = path.join(local.home, '.claude', 'skills', 'sift-guide', 'SKILL.md')
    const versionRun = () => {
      const result = run(['--version'])
      if (result.status !== 0 || (result.stdout ?? '').trim() !== `sift ${version}`) {
        throw new Error(`${name} (local): node_modules/.bin/sift --version → exit ${result.status}, ${JSON.stringify((result.stdout ?? '').trim())}\n${(result.stderr ?? '').slice(-1500)}`)
      }
      return result
    }

    // 首次运行:技能装好,状态文件记下了两处文件
    if (!/sift-guide/.test(versionRun().stderr ?? '')) throw new Error(`${name} (local): first run did not announce the sift-guide sync`)
    for (const file of guideSkillFiles(local.home)) {
      if (!fs.existsSync(file) || fs.statSync(file).size < 1000) throw new Error(`${name} (local): first run did not install sift-guide (${file})`)
    }
    if (Object.keys(readGuideState(local.home)).length !== 2) throw new Error(`${name} (local): guide state file does not record both skills`)

    // 升级 = 装进去的包里 sift/guide/SKILL.md 的内容变了。改写已安装包里的这一个文件来模拟,再运行一次必须跟着更新
    const { state } = provisionedEnvironment(local, version)
    const packagedSkill = path.join(state.purelib, 'sift', 'guide', 'SKILL.md')
    const upgrade = (marker) => fs.appendFileSync(packagedSkill, `\n${marker}\n`)
    // Windows 上写出的文本文件以 \r\n 换行(Python 的文本模式按系统换行符写入),比对前统一成 \n
    const expectSkill = (marker, what) => {
      const text = fs.readFileSync(skillFile, 'utf8').replace(/\r\n/g, '\n')
      if (!text.endsWith(`\n${marker}\n`)) throw new Error(`${name} (local): ${what}`)
    }
    upgrade('smoke marker: newer package content')
    if (!/sift-guide/.test(versionRun().stderr ?? '')) throw new Error(`${name} (local): a changed skill was not announced on update`)
    expectSkill('smoke marker: newer package content', 'sift-guide was not updated after the packaged skill changed')

    // 用户改过技能文件:包的内容再变,也不覆盖
    fs.appendFileSync(skillFile, '\nsmoke marker: user edit\n')
    upgrade('smoke marker: newer package content again')
    versionRun()
    expectSkill('smoke marker: user edit', 'a user-edited sift-guide was overwritten')

    // 用户删掉技能目录:包的内容再变,也不装回
    fs.rmSync(path.dirname(skillFile), { recursive: true, force: true })
    upgrade('smoke marker: yet newer package content')
    versionRun()
    if (fs.existsSync(skillFile)) throw new Error(`${name} (local): sift-guide was re-installed after the user removed it`)
    console.log(`[release-smoke] ${name}@${version} (local): sift OK, guide follows the installed version and respects user changes`)
  } finally {
    local.cleanup()
  }
}

// SIFT_GUIDE=off:首次运行完全不装 guide、不写状态文件(Python 环境照常准备)
{
  const off = makeSandbox('sift-guide-off')
  try {
    off.env.SIFT_GUIDE = 'off'
    const project = path.join(off.temp, 'project')
    fs.mkdirSync(project)
    npmInstall(off, [path.join(artifactDir, `context-sift-${version}.tgz`)], { global: false, prefix: project })
    const launcher = path.join(project, 'node_modules', '.bin', process.platform === 'win32' ? 'sift.cmd' : 'sift')
    const result = spawnSync(launcher, ['--version'], { cwd: project, env: off.env, encoding: 'utf8', timeout: 900_000, ...LAUNCHER_SPAWN })
    if (result.status !== 0 || (result.stdout ?? '').trim() !== `sift ${version}`) throw new Error(`SIFT_GUIDE=off: sift --version → exit ${result.status}\n${(result.stderr ?? '').slice(-1500)}`)
    for (const unwanted of [path.join(off.home, '.claude'), path.join(off.home, '.config'), guideStateFile(off.home)]) {
      if (fs.existsSync(unwanted)) throw new Error(`SIFT_GUIDE=off: ${unwanted} was created`)
    }
    if (!provisionedEnvironment(off, version).state) throw new Error('SIFT_GUIDE=off: Python environment was not provisioned')
    console.log(`[release-smoke] SIFT_GUIDE=off: sift OK, guide not installed`)
  } finally {
    off.cleanup()
  }
}
