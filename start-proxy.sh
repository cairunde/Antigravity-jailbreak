#!/bin/bash
# 无限N代-反重力 · 确保代理在跑（开机自启用，无窗口）
#
# 对应 start-proxy.ps1，由 LaunchAgent 在登录时调用：
#   - 代理已经在跑 → 直接退出 0（幂等，绝不重复起第二个）
#   - 没在跑       → 起一个，并把过程写进 logs/autostart.log
#
# 手动用法（代理挂了又不想重启）：./start-proxy.sh
set -o pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$KIT" || exit 1
exec node "$KIT/scripts/macos-setup.mjs" start-proxy
