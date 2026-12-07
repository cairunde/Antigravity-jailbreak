#!/bin/bash
# 双击修正代理（对应 修正代理.cmd）
cd "$(dirname "$0")" || exit 1
exec ./fix-proxy.sh "$@"
