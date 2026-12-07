#!/bin/bash
# 双击安装（对应 安装.cmd）：Finder 里双击会在「终端」里执行本脚本
cd "$(dirname "$0")" || exit 1
exec ./install.sh "$@"
