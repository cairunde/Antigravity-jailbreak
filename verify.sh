#!/bin/bash
# 无限N代-反重力 · macOS 自检入口（对应 验证.cmd / verify.ps1）
set -o pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$KIT" || exit 1
exec node "$KIT/scripts/macos-setup.mjs" verify "$@"
