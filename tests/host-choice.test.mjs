// 多份安装时"该改哪一份"的选择
//
// 真机场景：官方装在 /Applications（归 root、受 macOS「App 管理」保护），
// 用户按提示复制了一份到 ~/Applications（可写）。按"第一个命中的路径"选，
// 就会对着不能写的那份反复失败 —— 而且失败信息看起来像权限问题，不像选错目标。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { chooseHost, describeHostChoice } from '../src/util/paths.mjs'

const A = '/Applications/Antigravity.app'
const B = '/Users/u/Applications/Antigravity.app'

test('只有一份：用它，且不提示', () => {
  const c = chooseHost(A, [A])
  assert.equal(c.root, A)
  assert.equal(c.why, 'single')
  assert.equal(c.many, false)
  assert.equal(describeHostChoice({ hostChoice: c }), null)
})

test('已经装过的那份优先（存在 .armor-orig）', () => {
  const isWritable = () => true
  isWritable.armed = (p) => p === A
  const c = chooseHost(B, [A, B], { isWritable })
  assert.equal(c.root, A, '不该把已装的丢下去改另一份')
  assert.equal(c.why, 'already-armed')
})

test('只有一份可写：选它（对着不能写的那份反复失败最没意义）', () => {
  const isWritable = (p) => p === B
  isWritable.armed = () => false
  const c = chooseHost(A, [A, B], { isWritable })
  assert.equal(c.root, B)
  assert.equal(c.why, 'only-writable')
  const msg = describeHostChoice({ hostChoice: c })
  assert.match(msg, /2 份/)
  assert.match(msg, /→.*Applications\/Antigravity\.app/)
  assert.match(msg, /App 管理/)
  assert.match(msg, /--app=/)
})

test('两份都可写：不猜，用探测到的那份并提示可换', () => {
  const isWritable = () => true
  isWritable.armed = () => false
  const c = chooseHost(A, [A, B], { isWritable })
  assert.equal(c.root, A)
  assert.equal(c.why, 'first')
  assert.match(describeHostChoice({ hostChoice: c }), /默认顺序/)
})

test('两份都不可写：仍然给结论，并把两份都列出来', () => {
  const isWritable = () => false
  isWritable.armed = () => false
  const c = chooseHost(A, [A, B], { isWritable })
  assert.equal(c.root, A)
  const msg = describeHostChoice({ hostChoice: c })
  assert.match(msg, /A.*Antigravity\.app/)
  assert.match(msg, /Applications/)
})

test('显式指定且不在候选里：尊重显式（调用方已判过它像宿主）', () => {
  const isWritable = () => true
  isWritable.armed = () => false
  const C = '/Volumes/Ext/Antigravity.app'
  const c = chooseHost(C, [A, B], { isWritable })
  assert.equal(c.root, C)
  assert.equal(c.why, 'explicit')
})

test('候选为空：返回偏好/空，不编造路径', () => {
  assert.equal(chooseHost(null, []).root, null)
  assert.equal(chooseHost(A, []).root, A)
  assert.equal(chooseHost(null, []).why, 'none')
})

test('describeHostChoice 的路径用真分隔符（Windows 上也不串）', () => {
  const winA = join('C:\\', 'Programs', 'antigravity')
  const winB = join('D:\\', 'apps', 'antigravity')
  const isWritable = (p) => p === winB
  isWritable.armed = () => false
  const c = chooseHost(winA, [winA, winB], { isWritable })
  const msg = describeHostChoice({ hostChoice: c })
  assert.ok(msg.includes(winA) && msg.includes(winB), msg)
})
