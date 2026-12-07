#!/bin/bash
# 无限N代-反重力 · macOS 卸载入口（对应 卸载.cmd / uninstall.ps1）
#
# 逆放顺序由 agarmor uninstall 负责：
#   binary → asar → rules → hooks → baseline → 停代理 → 撤自启 → 清戳
set -o pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$KIT" || exit 1
exec node "$KIT/scripts/macos-setup.mjs" uninstall "$@"
