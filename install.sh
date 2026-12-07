#!/bin/bash
# 无限N代-反重力 · macOS 安装入口
#
# 真正的流程在 scripts/macos-setup.mjs（有分支、要解析 JSON、要问确认，
# 放 bash 里在 macOS 自带的 bash 3.2 上有一堆坑，也测不了）。
# 这里只负责把当前目录钉住、把参数原样传下去。
#
# 用法：
#   ./install.sh                         # 自动探测 /Applications/Antigravity.app
#   ./install.sh --app=/path/Antigravity.app
#   AGARMOR_YES=1 ./install.sh           # 非交互（CI）：不问确认
set -o pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$KIT" || exit 1
exec node "$KIT/scripts/macos-setup.mjs" install "$@"
