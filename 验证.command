#!/bin/bash
# 双击自检（对应 验证.cmd）
cd "$(dirname "$0")" || exit 1
exec ./verify.sh "$@"
