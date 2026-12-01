// 版本的三个落点与读写。sift 的版本同时存在于:
//   - package.json                  npm 主包 / 平台包(canonical:npm 发布以它为准)
//   - src/sift/__init__.py          `sift --version` 的输出、二进制内嵌的版本
//   - pyproject.toml [project]      pip 元数据
// 三者必须一致——preflight 在 latest 发布前对账;beta 自动版本改写前两者
// (pyproject 不参与二进制构建,保持源码仓的稳定版本号不动)。

import fs from 'node:fs'
import path from 'node:path'
import { optionalDependencies } from './packages.mjs'

const INIT_PATTERN = /^__version__ = "([^"]+)"$/m
const PYPROJECT_PATTERN = /^version = "([^"]+)"$/m

function read(root, relative, pattern, label) {
  const source = fs.readFileSync(path.join(root, relative), 'utf8')
  const match = pattern.exec(source)
  if (!match) throw new Error(`cannot read version from ${relative} (${label})`)
  return { source, value: match[1], relative, pattern }
}

export function readVersions(root) {
  return {
    package: readPackageVersion(root),
    python: read(root, 'src/sift/__init__.py', INIT_PATTERN, '__version__').value,
    pyproject: read(root, 'pyproject.toml', PYPROJECT_PATTERN, '[project] version').value,
  }
}

export function readPackageVersion(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
}

// 改写 package.json(版本号 + 5 个平台包的精确锁定,二者必须同步,否则 build-artifacts 的一致性检查会拦下)
// 与 src/sift/__init__.py(二进制内嵌的就是后者)
export function applyVersion(root, version) {
  const packagePath = path.join(root, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
  pkg.version = version
  pkg.optionalDependencies = optionalDependencies(version)
  fs.writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`)

  const init = read(root, 'src/sift/__init__.py', INIT_PATTERN, '__version__')
  const updated = init.source.replace(INIT_PATTERN, `__version__ = "${version}"`)
  if (updated === init.source) throw new Error('could not update __version__ in src/sift/__init__.py')
  fs.writeFileSync(path.join(root, init.relative), updated)
}

export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version)
  if (!match) return null
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] ?? '' }
}

function compareCore(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1
  }
  return 0
}

export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) throw new Error(`invalid semver comparison: ${left} vs ${right}`)
  const core = compareCore(a.core, b.core)
  if (core !== 0) return core
  const aPre = a.prerelease ? a.prerelease.split('.') : []
  const bPre = b.prerelease ? b.prerelease.split('.') : []
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  for (let index = 0; index < Math.max(aPre.length, bPre.length); index += 1) {
    if (aPre[index] === undefined) return -1
    if (bPre[index] === undefined) return 1
    const aNum = /^\d+$/.test(aPre[index])
    const bNum = /^\d+$/.test(bPre[index])
    if (aNum && bNum) {
      const diff = Number(aPre[index]) - Number(bPre[index])
      if (diff !== 0) return diff > 0 ? 1 : -1
      continue
    }
    if (aNum !== bNum) return aNum ? -1 : 1
    if (aPre[index] !== bPre[index]) return aPre[index] > bPre[index] ? 1 : -1
  }
  return 0
}
