// rollback：单层还原（内容寻址原件优先）
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import * as baseline from '../layers/baseline.mjs'
import * as rules from '../layers/rules.mjs'
import * as hooks from '../layers/hooks.mjs'
import * as ide from '../layers/ide.mjs'
import * as binary from '../layers/binary.mjs'
import { loadProfile } from '../host/profile.mjs'

export const LAYER_NAMES = ['baseline', 'rules', 'hooks', 'ide', 'binary']

export async function run(cfg, { opts }) {
  let layers = String(opts.layer || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (layers.includes('all')) layers = [...LAYER_NAMES]
  if (!layers.length) {
    // 老的提示写着"binary/ide 见 S4"，早就过时了 —— 照着它敲只会更困惑
    log.error('需要指定要还原哪一层：--layer=' + LAYER_NAMES.join('|') + '（或 --layer=all）')
    log.warn('   只还原二进制补丁：node bin/agarmor.mjs rollback --layer=binary')
    log.warn('   只还原 asar 改道：node bin/agarmor.mjs rollback --layer=ide')
    return EXIT.FATAL
  }
  let worst = EXIT.OK
  for (const name of layers) {
    if (name === 'baseline') {
      const r = baseline.rollback(cfg)
      log[r.restored ? 'ok' : 'warn'](`baseline: ${r.restored ? '已还原' : r.reason}`)
      if (!r.restored) worst = Math.max(worst, EXIT.ACTION)
    } else if (name === 'rules') {
      const r = rules.rollback(cfg)
      log[r.restored ? 'ok' : 'warn'](`rules: ${r.restored ? '已还原' : r.reason}`)
      if (!r.restored) worst = Math.max(worst, EXIT.ACTION)
    } else if (name === 'hooks') {
      const out = hooks.rollback(cfg)
      log.ok(`hooks: 处理 ${out.length} 个目标`)
    } else if (name === 'ide') {
      const r = ide.rollback(cfg)
      log[r.restored ? 'ok' : 'warn'](`ide: ${r.restored ? '已还原 app.asar' : r.reason}`)
      if (!r.restored) { worst = Math.max(worst, EXIT.ACTION); explainRollbackFailure('ide', r) }
      else log.warn('ide: 需要重启 Antigravity 才生效')
    } else if (name === 'binary') {
      const prof = await loadProfile(cfg)
      const r = binary.rollback(cfg, prof.ok ? prof.profile : null)
      log[r.restored ? 'ok' : 'warn'](`binary: ${r.restored ? '已还原 ' + binary.binaryName(cfg) : r.reason}`)
      if (!r.restored) { worst = Math.max(worst, EXIT.ACTION); explainRollbackFailure('binary', r) }
      else log.warn('binary: 需要重启 Antigravity 才生效')
    } else { log.error('未知层 ' + name + '（可用：' + LAYER_NAMES.join('/') + '）'); worst = Math.max(worst, EXIT.FATAL) }
  }
  return worst
}

/** 还原失败时把"为什么"和"还能怎么办"说清楚，别只甩一个 no-original */
function explainRollbackFailure(layer, r) {
  const why = String(r?.reason || '')
  if (why === 'no-original' || why === 'no-original-backup') {
    log.warn(`  ${layer}: 原件备份不在（多半是 state/ 被清空、或换了安装目录）`)
    log.warn('  → 用官方安装包重装 Antigravity 可以把这一层恢复成原版；')
    log.warn('    重装后再跑 ./install.sh，这次会重新做备份。')
    log.warn('  → 或者显式接受现状：node bin/agarmor.mjs status 看各层，先不管这一层。')
    return
  }
  if (why.startsWith('locked')) {
    log.warn(`  ${layer}: 文件被占用 —— 先完全退出 Antigravity（Cmd+Q）再重试`)
    return
  }
  if (why) log.warn(`  ${layer}: ${why}`)
}
