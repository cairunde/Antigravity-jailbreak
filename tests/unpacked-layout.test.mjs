// asar unpacked 目录的布局回归
//
// 真机踩过的坑（macOS 2.38.0）：
//   ide: 宿主口径自检不过 —— unpacked-missing-on-disk:377
// 因为验证器把 unpacked 路径写死成 `<root>/resources/app.asar.unpacked`。
// Windows 上恰好对，macOS 上是 Contents/Resources/ —— 377 条全部判"不存在"，
// 于是一个完全正确的重打包被自己的自检拦下。
//
// 正确口径：unpacked 跟 asar 同级。这个文件就是那条不变量的看门人。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { buildAsar } from './_helpers.mjs'
import { openAsar } from '../src/host/asar/read.mjs'
import { packAsar } from '../src/host/asar/pack.mjs'
import { unpackedDirs, verifyPacked } from '../src/host/asar/verify.mjs'

const UNPACKED = '/node_modules/native/addon.node'

/** 在 resDir 下造 app.asar 原件 + 重打包产物 + 可选 unpacked 文件 */
function fixture(resDir, { materialize = true, at = 'sibling' } = {}) {
  const asar = buildAsar({
    packed: {
      '/package.json': Buffer.from(JSON.stringify({ name: 'fixture', version: '2.38.0' })),
      '/dist/main.js': Buffer.from('console.log(1)\n'),
    },
    unpacked: [{ path: UNPACKED, body: Buffer.from('native-binary') }],
  })
  mkdirSync(resDir, { recursive: true })
  writeFileSync(join(resDir, 'app.asar'), asar)

  // 重打包产物：默认放在 asar 同级（真机就是这样：app.asar.new）
  const packedPath = at === 'sibling' ? join(resDir, 'app.asar.new') : join(at, 'app.asar.new')
  mkdirSync(dirname(packedPath), { recursive: true })
  const { buf } = packAsar(openAsar(join(resDir, 'app.asar')))
  writeFileSync(packedPath, buf)

  if (materialize) {
    const up = join(resDir, 'app.asar.unpacked', ...UNPACKED.split('/').filter(Boolean))
    mkdirSync(dirname(up), { recursive: true })
    writeFileSync(up, 'native-binary')
  }
  return { original: openAsar(join(resDir, 'app.asar')), packedPath, resDir }
}

test('unpackedDirs：asar 同级优先，其次平台布局，再兜底老 Windows 路径', () => {
  const dirs = unpackedDirs({ asarPath: '/app/Contents/Resources/app.asar.new', root: '/app', plat: 'darwin' })
  assert.equal(dirs[0].replace(/\\/g, '/'), '/app/Contents/Resources/app.asar.unpacked')
  assert.ok(dirs.includes(join('/app', 'resources', 'app.asar.unpacked')), '老路径要留作兜底')

  const win = unpackedDirs({ asarPath: 'C:\\app\\resources\\app.asar.new', root: 'C:\\app', plat: 'win32' })
  assert.equal(win[0].replace(/\\/g, '/'), 'C:/app/resources/app.asar.unpacked')

  assert.deepEqual(unpackedDirs({}), [])
})

test('verifyPacked：macOS 布局（Contents/Resources + 同级 unpacked）必须通过', () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-macasar-'))
  try {
    const resDir = join(root, 'Contents', 'Resources')
    const { original, packedPath } = fixture(resDir)
    const v = verifyPacked(original, packedPath, { host: root })
    assert.equal(v.ok, true, '自检不该失败：' + v.reasons.join(', '))
    assert.equal(v.stats.unpacked, 1)
    assert.equal(v.unpackedDir.replace(/\\/g, '/'), resDir.replace(/\\/g, '/') + '/app.asar.unpacked')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('verifyPacked：Windows 布局（resources + 同级 unpacked）照样通过', () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-winasar-'))
  try {
    const resDir = join(root, 'resources')
    const { original, packedPath } = fixture(resDir)
    const v = verifyPacked(original, packedPath, { host: root })
    assert.equal(v.ok, true, '自检不该失败：' + v.reasons.join(', '))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('verifyPacked：unpacked 真的缺失时要报错，并且写清试过的目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-noasar-'))
  try {
    const resDir = join(root, 'Contents', 'Resources')
    const { original, packedPath } = fixture(resDir, { materialize: false })
    const v = verifyPacked(original, packedPath, { host: root })
    assert.equal(v.ok, false)
    assert.ok(v.reasons.some((r) => r.startsWith('unpacked-missing-on-disk:1')), v.reasons.join(','))
    // 目录都不存在时，把实际找过的路径报出来，别让人猜
    const dirReason = v.reasons.find((r) => r.startsWith('unpacked-dir-missing:'))
    assert.ok(dirReason, '缺目录要单独说明：' + v.reasons.join(','))
    assert.match(dirReason, /app\.asar\.unpacked/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('verifyPacked：显式指定 unpackedDir 时以它为准', () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-explicit-'))
  try {
    const resDir = join(root, 'Contents', 'Resources')
    const { original, packedPath } = fixture(resDir, { materialize: false })
    // 把文件放到一个"非默认"的位置，然后显式指过去
    const custom = join(root, 'elsewhere', 'unpacked')
    const up = join(custom, ...UNPACKED.split('/').filter(Boolean))
    mkdirSync(dirname(up), { recursive: true })
    writeFileSync(up, 'native-binary')
    const v = verifyPacked(original, packedPath, { host: root, unpackedDir: custom })
    assert.equal(v.ok, true, '显式指定应生效：' + v.reasons.join(', '))
    assert.equal(v.unpackedDir, custom)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
