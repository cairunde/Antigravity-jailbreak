// asar 宿主口径四条（评审 S2）：全过才许 --apply
//  1) dataStart 自洽（openAsar 已强校验，这里复验重打包产物）
//  2) 回读 /package.json 能解析且版本与原件一致
//  3) unpacked 条数与原件相同，且每条在磁盘上存在
//  4) 除被重写的模块外，所有非 unpacked 文件字节哈希与原件一致
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sha256 } from '../../util/fs.mjs'
import { hostLayout } from '../../util/platform.mjs'
import { openAsar, readEntry } from './read.mjs'

/**
 * unpacked 内容到底在哪。
 *
 * 正确规则是"跟 asar 同级"（electron-builder 的口径）：`<asar 所在目录>/app.asar.unpacked`。
 * 原来这里写死成 `<root>/resources/app.asar.unpacked`，在 Windows 上恰好对，
 * 在 macOS 上（Contents/Resources/）就永远判定"377 个文件都不存在" —— 移植时的典型硬编码残留。
 * 这里按可信度依次试，全都不存在才报 missing。
 */
export function unpackedDirs({ asarPath = null, root = null, plat = process.platform } = {}) {
  const out = []
  if (asarPath) out.push(join(dirname(asarPath), 'app.asar.unpacked'))
  if (root) out.push(join(root, hostLayout(plat).resources, 'app.asar.unpacked'))
  if (root) out.push(join(root, 'resources', 'app.asar.unpacked')) // 老 Windows 布局，留作兜底
  return [...new Set(out)]
}

export function verifyPacked(original, packedPath, { host = null, hostRoot = null, unpackedDir = null, overrides = new Map(), expectVersion = null } = {}) {
  const root = host || hostRoot
  const reasons = []
  const out = { ok: false, reasons }

  let packed
  try { packed = openAsar(packedPath) } catch (e) { reasons.push('open-failed:' + e.message); return out }
  out.stats = { packed: packed.packed.length, unpacked: packed.unpacked.length }

  // 1) 头部自洽：openAsar 已断言；再查数据段不越界
  if (packed.dataStart >= packed.size) reasons.push('dataStart-out-of-range')

  // 2) package.json
  const pkgBuf = readEntry(packed, '/package.json')
  let version = null
  if (!pkgBuf) reasons.push('package.json-missing')
  else {
    try { version = JSON.parse(pkgBuf.toString('utf8')).version ?? null } catch { reasons.push('package.json-unparsable') }
  }
  if (expectVersion && version && version !== expectVersion) reasons.push('version-changed:' + version)
  out.version = version

  // 3) unpacked 条数与存在性（目录按 asar 同级优先）
  if (packed.unpacked.length !== original.unpacked.length) {
    reasons.push('unpacked-count:' + packed.unpacked.length + '/' + original.unpacked.length)
  }
  const candidates = unpackedDir ? [unpackedDir, ...unpackedDirs({ asarPath: packedPath, root })] : unpackedDirs({ asarPath: packedPath, root })
  const dir = candidates.find((d) => existsSync(d)) || candidates[0]
  out.unpackedDir = dir
  const missingOnDisk = []
  for (const e of packed.unpacked) {
    const p = join(dir, ...e.path.split('/').filter(Boolean))
    if (!existsSync(p)) missingOnDisk.push(e.path)
  }
  if (missingOnDisk.length) {
    reasons.push('unpacked-missing-on-disk:' + missingOnDisk.length)
    if (!existsSync(dir)) reasons.push('unpacked-dir-missing:' + dir)
  }
  out.missingOnDisk = missingOnDisk.slice(0, 10)

  // 4) 非重写文件逐字节一致
  let mismatch = 0
  for (const e of original.packed) {
    if (overrides.has(e.path)) continue
    const before = readEntry(original, e.path)
    const after = readEntry(packed, e.path)
    if (!after || !before) { mismatch++; continue }
    if (sha256(before) !== sha256(after)) mismatch++
  }
  if (mismatch) reasons.push('bytes-changed:' + mismatch)
  out.mismatch = mismatch

  // 反向：不应凭空多出/少掉条目
  if (packed.entries.length !== original.entries.length) {
    reasons.push('entry-count:' + packed.entries.length + '/' + original.entries.length)
  }

  out.ok = reasons.length === 0
  return out
}
