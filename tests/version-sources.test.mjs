// 版本来源与画像查找
//
// 真机现场（macOS）：app.asar 是 2.38.0、Info.plist 还写着 2.35.0、二进制是更早的构建。
// 结果
//   · hostVersion 只取到 plist 的 2.35.0（asarVersion 因某些原因返回 null）
//   · 于是画像命名 2.35.0，但 ide 层拿画像版本去核对 asar → 假报 version-changed:2.38.0
// 这组用例钉住三条：asarVersion 要健壮、版本冲突要可见、画像查找要两个版本都试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { buildAsar } from './_helpers.mjs'
import { asarVersion, profileCandidates } from '../src/util/paths.mjs'

const cfg = { profileDir: join('/x', 'profiles', 'hosts') }

function asarWith({ version, bom = false, unpackedPkg = false } = {}) {
  const body = Buffer.from((bom ? '\uFEFF' : '') + JSON.stringify({ name: 'antigravity', version }))
  const packed = { '/dist/main.js': Buffer.from('console.log(1)\n') }
  if (!unpackedPkg) packed['/package.json'] = body
  return buildAsar({ packed, unpacked: unpackedPkg ? [{ path: '/package.json', body }] : [] })
}

test('asarVersion：常规 package.json 读得出', () => {
  const d = mkdtempSync(join(tmpdir(), 'agarmor-ver-'))
  try {
    const p = join(d, 'app.asar')
    writeFileSync(p, asarWith({ version: '2.38.0' }))
    assert.equal(asarVersion(p), '2.38.0')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('asarVersion：package.json 带 BOM 也要读得出（裸 JSON.parse 会抛→全链路退回 null）', () => {
  const d = mkdtempSync(join(tmpdir(), 'agarmor-ver-bom-'))
  try {
    const p = join(d, 'app.asar')
    writeFileSync(p, asarWith({ version: '2.38.0', bom: true }))
    assert.equal(asarVersion(p), '2.38.0')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('asarVersion：package.json 是 unpacked 时从 app.asar.unpacked 读', () => {
  const d = mkdtempSync(join(tmpdir(), 'agarmor-ver-un-'))
  try {
    const p = join(d, 'app.asar')
    writeFileSync(p, asarWith({ version: '2.38.0', unpackedPkg: true }))
    const up = join(d, 'app.asar.unpacked', 'package.json')
    mkdirSync(dirname(up), { recursive: true })
    writeFileSync(up, JSON.stringify({ name: 'antigravity', version: '2.38.0' }))
    assert.equal(asarVersion(p), '2.38.0')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('asarVersion：真读不出就返回 null，不编版本号', () => {
  const d = mkdtempSync(join(tmpdir(), 'agarmor-ver-bad-'))
  try {
    const p = join(d, 'app.asar')
    writeFileSync(p, Buffer.from('not an asar at all'))
    assert.equal(asarVersion(p), null)
    assert.equal(asarVersion(join(d, 'nope.asar')), null)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('profileCandidates：平台专属优先，且多个版本来源都试（asar 2.38 + plist 2.35）', () => {
  const list = profileCandidates(cfg, '2.38.0', { versions: ['2.38.0', '2.35.0'] })
  assert.deepEqual(list, [...new Set(list)], '不许重复')
  // 主版本在前
  assert.ok(list[0].includes('2.38.0'), '主版本应排第一：' + list[0])
  // plist 那份兜底也在候选里 —— 用户手上能用的画像不该因为版本来源挑错而 no-profile
  assert.ok(list.some((p) => p.includes('2.35.0')), 'plist 那份必须也被尝试：' + list.join(' | '))
  // mac 上每个版本有「平台专属 + 裸版本号」两种形态，其他平台只有一种
  assert.equal(list.length, process.platform === 'darwin' ? 4 : 2, list.join(' | '))
})

test('profileCandidates：没有额外版本时只给该版本的两条', () => {
  const list = profileCandidates(cfg, '2.36.0')
  assert.equal(list.length, process.platform === 'darwin' ? 2 : 1)
  assert.ok(list[0].includes('2.36.0'))
})
