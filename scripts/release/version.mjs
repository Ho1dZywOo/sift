// 版本的三个落点与读写。sift 的版本同时存在于:
//   - package.json                  npm 主包(canonical:npm 发布以它为准)
//   - src/sift/__init__.py          `sift --version` 的输出
//   - pyproject.toml [project]      wheel 的元数据与文件名(python/sift-<v>-py3-none-any.whl)
// 三者必须一致——preflight 在 latest 发布前对账;beta 自动版本改写三者(wheel 在改写之后才构建)。
// 注意 pyproject.toml 里写的是 Python 侧的版本号(见 pythonVersion):npm 的 beta 版本号不是合法的
// PEP 440 版本号,setuptools 会拒绝构建;对账用 versionsInSync,不要直接比字符串。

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

// npm 的预发布版本号(2.7.0-beta.20261202.123.1)不是合法的 Python 版本号:PEP 440 的预发布段之后
// 不允许再出现多个数字段。写进 pyproject.toml 时换成等价的 PEP 440 写法 2.7.0b20261202.post123.dev1
// (run 递增、attempt 递增,先后关系保持);正式版号两边相同。wheel 的文件名用的是这一侧的版本号。
export function pythonVersion(version) {
  const parsed = parseVersion(version)
  if (!parsed || !parsed.prerelease) return version
  const match = /^beta\.(\d+)\.(\d+)\.(\d+)$/.exec(parsed.prerelease)
  if (!match) throw new Error(`cannot express npm version ${version} as a PEP 440 version`)
  return `${parsed.core.join('.')}b${match[1]}.post${match[2]}.dev${match[3]}`
}

export function versionsInSync(versions) {
  return versions.package === versions.python && pythonVersion(versions.package) === versions.pyproject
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

  for (const target of [
    ['src/sift/__init__.py', INIT_PATTERN, '__version__', version],
    ['pyproject.toml', PYPROJECT_PATTERN, '[project] version', pythonVersion(version)],
  ]) {
    const [relative, pattern, label, value] = target
    const current = read(root, relative, pattern, label)
    const updated = current.source.replace(pattern, (line) => line.replace(current.value, value))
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
