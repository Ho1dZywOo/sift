// npm registry 读取(只读;发布本身由 workflow 里的 npm publish + Trusted Publishing 完成)。

import { fail } from './util.mjs'

export const REGISTRY = 'https://registry.npmjs.org/'

// 直接打 registry 的 dist-tags 端点:带 cache-buster,绕开 CDN 读延迟(npm 发布后读延迟实测
// 可达 5 分钟);包尚未发布(404)返回 {} 而不是报错——首次发布时 7 个包都是 404。
export async function fetchDistTags(name) {
  const url = `${REGISTRY}-/package/${encodeURIComponent(name)}/dist-tags?t=${Date.now()}`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'cache-control': 'no-cache', pragma: 'no-cache' },
  })
  if (response.status === 404) return {}
  if (!response.ok) fail(`GET ${url} returned ${response.status}`)
  return response.json()
}

export function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
