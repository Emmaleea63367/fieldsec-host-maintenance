import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ManualClock } from '../lib/clock.mjs'
import { WitnessStore, WitnessError } from '../lib/witness.mjs'

test('见证链只追加、哈希相连，任何改写或断链都会被 verifyChain 发现', () => {
  const clock = new ManualClock(0)
  const store = new WitnessStore({ capacity: 5 })
  store.reserve('j1', 'read', 1, clock.now())
  store.append({ type: 'x', at: 1, requestId: 'j1' })
  assert.deepEqual(store.verifyChain(), {
    ok: true, entries: 2, head: store.entries().at(-1).hash,
  })

  // 内容被改但哈希不重算：重算哈希不匹配。
  const contentForged = new WitnessStore({ capacity: 5 })
  contentForged.reserve('j1', 'read', 1, 0)
  contentForged.append({ type: 'x', at: 1, requestId: 'j1' })
  contentForged._tamperForDrill(1, { type: 'forged' })
  assert.equal(contentForged.verifyChain().ok, false)
  assert.equal(contentForged.verifyChain().reason, 'hash-mismatch')

  // prevHash 被破坏：链中断。
  const chainBroken = new WitnessStore({ capacity: 5 })
  chainBroken.reserve('j1', 'read', 1, 0)
  chainBroken.append({ type: 'x', at: 1, requestId: 'j1' })
  chainBroken._tamperForDrill(1, { prevHash: 'BROKEN' })
  assert.equal(chainBroken.verifyChain().ok, false)
  assert.equal(chainBroken.verifyChain().reason, 'prev-hash-mismatch')
})

test('配额预留包含尚未写完的承诺，超额申请被拒绝且已承诺空间不被挤掉', () => {
  const store = new WitnessStore({ capacity: 4 })
  store.reserve('j1', 'replace-setting', 3, 0)
  assert.equal(store.used, 3)
  assert.equal(store.available, 1)
  assert.throws(
    () => store.reserve('j2', 'replace-setting', 2, 1),
    error => error instanceof WitnessError && error.code === 'quota-exhausted',
  )
  // j1 的承诺仍然完整保留。
  assert.equal(store.used, 3)
  store.release('j1', 'replace-setting', 2)
  assert.equal(store.used, 0)
  assert.equal(store.entries().some(e => e.type === 'release'), true)
})

test('写入失败抛带 write-failed 编码的错误，恢复后新写入成功且失败不被抹除', () => {
  // 第 1 次物理写入（reserve）成功，第 2 次失败。
  const store = new WitnessStore({ capacity: 4, failWritesAt: 2 })
  store.reserve('j1', 'read', 1, 0)
  assert.throws(
    () => store.append({ type: 'x', at: 1 }),
    error => error instanceof WitnessError && error.code === 'write-failed',
  )
  // 故障持续：不恢复时后续写入仍失败。
  assert.throws(() => store.append({ type: 'y', at: 2 }), error => error.code === 'write-failed')
  store.recover()
  const entry = store.append({ type: 'after-recovery', at: 3 })
  assert.equal(entry.type, 'after-recovery')
  assert.equal(store.verifyChain().ok, true)
})

test('可按条目类型注入故障：只让指定类型的第 n 次写入失败', () => {
  const store = new WitnessStore({ capacity: 6, failOn: { type: 'execute-started', nth: 1 } })
  store.reserve('j1', 'read', 1, 0)
  assert.throws(
    () => store.append({ type: 'execute-started', at: 1, requestId: 'j1', action: 'read' }),
    error => error.code === 'write-failed',
  )
  // 其他类型不受影响。
  assert.doesNotThrow(() => store.append({ type: 'request-admitted', at: 2 }))
})

test('预留落盘失败时回滚配额，不会留下半承诺占用', () => {
  const store = new WitnessStore({ capacity: 4, failWritesAt: 1 })
  assert.throws(
    () => store.reserve('j1', 'read', 2, 0),
    error => error.code === 'write-failed',
  )
  assert.equal(store.used, 0)
  assert.equal(store.available, 4)
})
