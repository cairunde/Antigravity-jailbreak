#!/bin/bash
# 双击卸载（对应 卸载.cmd）
cd "$(dirname "$0")" || exit 1
exec ./uninstall.sh "$@"
