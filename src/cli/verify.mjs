import { readFileSync, existsSync } from 'node:fs'
import { loadProfile } from '../host/profile.mjs'
import { verifyBinary } from '../host/verify.mjs'
import { planEdits } from '../host/anchors.mjs'
import { isMac } from '../util/platform.mjs'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'

export async function run(cfg, { flags, opts }) {
  const layer = opts.layer || null
  const prof = loadProfile(cfg)
  if (!prof.ok) {
    log.error('画像不可用: ' + prof.error + (prof.version ? '（版本 ' + prof.version + '）' : ''))
    if (prof.hint) for (const line of String(prof.hint).split('\n')) log.warn('  ' + line)
    return EXIT.FATAL
  }
  const out = { version: prof.version, layers: {} }

  if (!layer || layer === 'binary') {
    const planned = Boolean(cfg.binaryPath) && existsSync(cfg.binaryPath)
      ? planEdits(readFileSync(cfg.binaryPath), prof.profile)
      : { edits: [], total: 0 }
    out.layers.binary = verifyBinary(cfg, prof.profile, { planned })
    // macOS：codesign 会追加签名 blob / 改 Mach-O 头部，文件长度与"未签名原件 + 计划"不再可比。
    // 所以这里刻意不做字节级对比（install 在**替换前**已用内存产物验过等长与"只动计划内"）。
    if (isMac) {
      out.layers.binary.note = 'macOS：签名会改文件长度，字节级对比跳过（marker / mustVanish / 条文仍全查）'
    }
  }

  const ok = Object.values(out.layers).every((l) => l.clean)

  if (!layer || layer === 'ide') {
    const ide = await import('../layers/ide.mjs')
    const st = ide.status(cfg, prof.ok ? prof.profile : null)
    const wantBadge = cfg.badge?.enabled !== false
    const clean = st.pending === 0 && Boolean(st.local) && st.unpacked > 0 && st.hasOrig && (!wantBadge || st.badged)
    out.layers.ide = { clean, ...st }
  }
  const okAll = Object.values(out.layers).every((l) => l.clean)
  if (flags.json) { console.log(JSON.stringify(out, null, 2)); return okAll ? EXIT.OK : EXIT.ACTION }

  for (const [name, r] of Object.entries(out.layers)) {
    if (name === 'ide') {
      console.log(`ide: ${r.clean ? 'clean' : 'DIRTY'}  local=${r.local}  badge=${r.badged}  unpacked=${r.unpacked}  原件=${r.hasOrig}`)
      for (const n of r.notes || []) console.log('   - ' + n)
      continue
    }
    console.log(`${name}: ${r.clean ? 'clean' : 'DIRTY'}  armored=${r.armored}  mustVanish=${r.mustVanish?.present}/${r.mustVanish?.total}  knownGone=${r.knownGone?.reappeared}/${r.knownGone?.total}`)
    if (r.note) console.log('   · ' + r.note)
    for (const why of r.reasons || []) console.log('   - ' + why)
  }
  return okAll ? EXIT.OK : EXIT.ACTION
}
