// 版本的三个落点与读写。sift 的版本同时存在于:
//   - package.json                  npm 主包(canonical:npm 发布以它为准)
//   - src/sift/__init__.py          `sift --version` 的输出
//   - pyproject.toml [project]      wheel 的元数据与文件名(python/sift-<v>-py3-none-any.whl)
// 三者必须一致——preflight 在 latest 发布前对账;beta 自动版本改写三者(wheel 在改写之后才构建)。

import fs from 'node:fs'
import path from 'node:path'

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

// 改写三处版本号(package.json、src/sift/__init__.py、pyproject.toml)
export function applyVersion(root, version) {
  const packagePath = path.join(root, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
  pkg.version = version
  fs.writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`)

  for (const [relative, pattern, label] of [
    ['src/sift/__init__.py', INIT_PATTERN, '__version__'],
    ['pyproject.toml', PYPROJECT_PATTERN, '[project] version'],
  ]) {
    const current = read(root, relative, pattern, label)
    const updated = current.source.replace(pattern, (line) => line.replace(current.value, version))
    if (updated === current.source) throw new Error(`could not update version in ${relative}`)
    fs.writeFileSync(path.join(root, relative), updated)
  }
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
