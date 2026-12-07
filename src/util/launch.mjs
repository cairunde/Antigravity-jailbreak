// 启动 / 关闭宿主：平台差异全部经 util/platform（mac 走 open(1)，win 走 WMI）
//
// 坑（Windows）：从短命控制台用 Start-Process 起的 GUI 子进程会随作业结束被杀，
// 表现为「应用静默退出、main.log 不写」。所以 Windows 那条必须经 WMI Create。
// 坑（macOS）：直接 spawn Contents/MacOS/Antigravity 能起，但绕过 LaunchServices，
// Dock / 单实例 / TCC 权限代理都会不认，所以走 open(1)，pid 靠进程表回查。
import { killHost, isAppRunning, launchApp as platformLaunch } from './platform.mjs'

export { isAppRunning }

export const launchApp = (root, extraArgs = []) => platformLaunch(root, extraArgs)

export function isRunning() {
  return isAppRunning()
}

export function killApp() {
  return killHost()
}
