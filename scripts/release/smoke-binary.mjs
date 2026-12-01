// 对一个打好的二进制做行为冒烟——不依赖 LLM、不依赖 claude / opencode 在 PATH,任何 runner 都能跑。
//
//   node scripts/release/smoke-binary.mjs <path-to-sift> --version X.Y.Z[.pre]
//
// 每一项都对应一个曾经(或差点)在二进制形态下坏掉的真实路径:
//   --version        版本字符串来自二进制内嵌的 __version__(beta 改写是否生效)
//   vet              静态扫描主链路(typer / rich / yaml 解析 / 子扫描器调度)
//   report           模板随包(viewer.html;缺了会写出「not found」存根且返回 0)
//   guide install    sift-guide 的 SKILL.md 随包,「装完即用」的前提
//   audit --help     audit 子命令可加载(insight 直接调用的入口)

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

// 用法固定为 <path-to-sift> --version X,位置参数只有一个
const binary = process.argv[2]
const expectedVersion = readArg('--version')

if (!binary || !expectedVersion || process.argv.includes('--help')) {
  console.error('Usage: node scripts/release/smoke-binary.mjs <path-to-sift> --version X.Y.Z')
  process.exit(2)
}
const binaryPath = path.resolve(binary)
if (!fs.existsSync(binaryPath)) {
  console.error(`[smoke-binary] not found: ${binaryPath}`)
  process.exit(2)
}

// 隔离 HOME:构建机 / 开发机上跑冒烟不碰真实 home
const home = process.env.SIFT_SMOKE_HOME ? path.resolve(process.env.SIFT_SMOKE_HOME) : fs.mkdtempSync(path.join(os.tmpdir(), 'sift-smoke-home-'))
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-smoke-work-'))
// COLUMNS 固定:帮助文本由 rich 按控制台宽度排版,窄终端下长选项名会被截成「--transcr…」;
// 冒烟断言的是选项存在,不是排版。runner 上没有 tty,宽度取自 os.get_terminal_size(),不可控。
const SMOKE_COLUMNS = '120'
const env = { ...process.env, HOME: home, USERPROFILE: home, PYTHONDONTWRITEBYTECODE: '1', COLUMNS: SMOKE_COLUMNS }
const failures = []

function exec(args, { cwd = workspace } = {}) {
  return spawnSync(binaryPath, args, { cwd, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })
}

// 去掉 ANSI 转义后的纯文本 + 最长行字符数(= 实际渲染宽度),写进失败详情
function plain(result) {
  const text = `${result.stdout}${result.stderr}`.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  const width = text.split(/\r?\n/).reduce((max, line) => Math.max(max, line.length), 0)
  return { text, width }
}

function check(label, condition, detail) {
  if (condition) {
    console.log(`[smoke-binary] ${label}: OK`)
  } else {
    failures.push(`${label}: ${detail}`)
    console.error(`[smoke-binary] ${label}: FAIL — ${detail}`)
  }
}

try {
  // 1. --version
  const version = exec(['--version'])
  const versionOut = `${version.stdout}${version.stderr}`.trim()
  check('--version', version.status === 0 && versionOut === `sift ${expectedVersion}`, `exit ${version.status}, output ${JSON.stringify(versionOut)}`)

  // 2. vet(静态扫描,零 LLM)
  const vet = exec(['vet', path.join(root, 'fixtures', 'example-skills', 'code-review-auditor')])
  const vetOut = `${vet.stdout}${vet.stderr}`
  check('vet', vet.status === 0 && vetOut.includes('VERDICT'), `exit ${vet.status}, tail ${JSON.stringify(vetOut.slice(-300))}`)

  // 3. report(模板随包)
  const reportDir = path.join(workspace, 'report-out')
  fs.mkdirSync(reportDir, { recursive: true }) // workspace 须已存在(与 eval 产出目录的真实用法一致)
  const report = exec(['report', reportDir])
  const reportHtml = path.join(reportDir, 'report.html')
  const reportSize = fs.existsSync(reportHtml) ? fs.statSync(reportHtml).size : 0
  const reportText = reportSize > 0 ? fs.readFileSync(reportHtml, 'utf8') : ''
  check(
    'report',
    report.status === 0 && reportSize > 100_000 && reportText.includes('<html') && !reportText.includes('not found'),
    `exit ${report.status}, ${reportSize} bytes`,
  )

  // 4. guide install(SKILL.md 随包)
  const guide = exec(['guide', 'install'])
  const skillFiles = [path.join(home, '.claude', 'skills', 'sift-guide', 'SKILL.md'), path.join(home, '.config', 'opencode', 'skills', 'sift-guide', 'SKILL.md')]
  const guideOk = guide.status === 0 && skillFiles.every((file) => fs.existsSync(file) && fs.statSync(file).size > 1000)
  check('guide install', guideOk, `exit ${guide.status}, files ${skillFiles.map((file) => (fs.existsSync(file) ? 'present' : 'missing')).join('/')}`)

  // 5. audit 子命令可加载(insight 直接调用的入口)。失败详情带实际输出和渲染宽度:退出 0 但断言不过时,
  //    多半是排版把选项名截掉了,没有输出就无从判断
  const auditHelp = exec(['audit', '--help'])
  const auditOut = plain(auditHelp)
  check(
    'audit --help',
    auditHelp.status === 0 && auditOut.text.includes('--transcript'),
    `exit ${auditHelp.status}, rendered width ${auditOut.width} (COLUMNS=${env.COLUMNS ?? 'unset'}), output ${JSON.stringify(auditOut.text.slice(0, 600))}`,
  )
} finally {
  fs.rmSync(workspace, { recursive: true, force: true })
  if (!process.env.SIFT_SMOKE_HOME) fs.rmSync(home, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`[smoke-binary] ${failures.length} check(s) failed for ${binaryPath}`)
  process.exit(1)
}
console.log(`[smoke-binary] ${binaryPath}: all checks passed`)
