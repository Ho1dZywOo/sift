// 要发布的包:2 个主包(context-sift / cannbot-sift)。没有平台包——Python 源码形态的产物与平台无关,
// npm 包里的 wheel 是纯 Python 的,首次运行时由启动器在用户机器上装进独立环境。

export const MAIN_PACKAGES = ['context-sift', 'cannbot-sift']
export const ALL_PACKAGES = MAIN_PACKAGES
