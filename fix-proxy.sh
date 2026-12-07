#!/bin/bash
# 无限N代-反重力 · 修正代理（对应 修正代理.cmd）
#
# 什么时候用：界面报账号错 / 一直转圈 / 「登录无网络」。
# 成因几乎总是 asar 已经指向 127.0.0.1:50100，但本地代理没起来。
# 这里做三件事：清掉占着端口的旧副本 → 起代理 → 探活。
set -o pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$KIT" || exit 1
exec node "$KIT/scripts/macos-setup.mjs" fix-proxy
