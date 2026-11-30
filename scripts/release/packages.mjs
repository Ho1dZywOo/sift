// 发布面的包清单:2 个主包(双品牌)+ 5 个平台包(中性名,两个品牌共用同一套二进制)。

import { TARGETS, platformPackage } from '../../lib/targets.mjs'

export const MAIN_PACKAGES = ['context-sift', 'cannbot-sift']
export const PLATFORM_PACKAGES = TARGETS.map((target) => platformPackage(target))
export const ALL_PACKAGES = [...MAIN_PACKAGES, ...PLATFORM_PACKAGES]

// 平台包里的二进制在主包 optionalDependencies 中按精确版本锁定:主包与平台包版本永不错配
export function optionalDependencies(version) {
  return Object.fromEntries(PLATFORM_PACKAGES.map((name) => [name, version]))
}
