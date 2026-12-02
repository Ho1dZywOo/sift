// 分发目标的单一来源。
//
// 同一张表喂四处,任何一处漂移都在测试 / 校验里报错,而不是装到用户机器上才发现:
//   1. 启动器(lib/launch.mjs)按 (process.platform, process.arch) 查表 → 定位平台包与二进制
//   2. 发布流水线(node lib/targets.mjs --matrix)→ GitHub Actions 构建矩阵(5 个 runner)
//   3. 打包与 tarball 校验(scripts/release/*)→ 平台包名、os/cpu 字段、二进制文件名
//   4. GitHub Release 附件(scripts/release/stage-release-assets.mjs)→ 附件文件名
//
// 平台包用中性名 sift-bin-*:双品牌主包共用同一套二进制,只发一次,包名不带任一品牌。

import { pathToFileURL } from 'node:url'

export const PLATFORM_PACKAGE_PREFIX = 'sift-bin'

// 平台包内放二进制的目录(不声明 bin:避免 npm 在 node_modules/.bin 里再造一个 `sift` 链接)
export const BINARY_DIR = 'binary'

// runner 标签的取舍:
//   linux-x64   → ubuntu-22.04:PyInstaller 产物绑定构建机的 glibc,22.04(2.35)是仍在支持的最老基线
//   linux-arm64 → ubuntu-22.04-arm:同上
//   darwin-*    → macos-15 / macos-15-intel:macOS 产物「新机可跑老包」,钉在仍可用的最老版本
//   win32-x64   → windows-2022
//
// npm 包名与目标名解耦:目标名还用于 CI 产物名、构建矩阵和 GitHub Release 附件名,不随包名变。
// win32-x64 的 npm 包名是 sift-bin-windows-x64:registry 对 sift-bin-win32-x64 这个名字会触发包名垃圾检测
// (stage publish 报 400 Version uniqueness check failed unexpectedly,直发报 403 Package name triggered spam detection),
// 改名后同一份产物可以正常发布。
export const TARGETS = [
  { name: 'linux-x64', os: 'linux', arch: 'x64', runner: 'ubuntu-22.04', binary: 'sift' },
  { name: 'linux-arm64', os: 'linux', arch: 'arm64', runner: 'ubuntu-22.04-arm', binary: 'sift' },
  { name: 'darwin-x64', os: 'darwin', arch: 'x64', runner: 'macos-15-intel', binary: 'sift' },
  { name: 'darwin-arm64', os: 'darwin', arch: 'arm64', runner: 'macos-15', binary: 'sift' },
  { name: 'win32-x64', packageName: 'sift-bin-windows-x64', os: 'win32', arch: 'x64', runner: 'windows-2022', binary: 'sift.exe' },
]

export function targetByName(name) {
  const target = TARGETS.find((entry) => entry.name === name)
  if (!target) throw new Error(`unknown target ${name}; expected one of ${TARGETS.map((t) => t.name).join(', ')}`)
  return target
}

export function targetFor(os, arch) {
  return TARGETS.find((target) => target.os === os && target.arch === arch) ?? null
}

// 平台包的 npm 包名。默认是前缀 + 目标名;目标表里给了 packageName 时以它为准(见 TARGETS 上方说明)。
export function platformPackage(target) {
  return target.packageName ?? `${PLATFORM_PACKAGE_PREFIX}-${target.name}`
}

// GitHub Actions `strategy.matrix` 的 include 形态(经 `fromJSON` 注入)
export function buildMatrix() {
  return { include: TARGETS.map((target) => ({ target: target.name, runner: target.runner })) }
}

// GitHub Release 附件的文件名:中性前缀 + 目标名;`.exe` 后缀由 binary 字段决定(与平台包内同名的二进制)。
export function releaseAsset(target) {
  return `sift-${target.name}${target.binary.endsWith('.exe') ? '.exe' : ''}`
}

// 直接执行(`node lib/targets.mjs --matrix`)时才输出;被 import 时静默
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag] = process.argv.slice(2)
  if (flag === '--matrix') {
    console.log(JSON.stringify(buildMatrix()))
  } else {
    console.error('Usage: node lib/targets.mjs --matrix')
    process.exitCode = 2
  }
}
