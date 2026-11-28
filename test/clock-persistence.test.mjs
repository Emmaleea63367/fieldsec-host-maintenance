import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ManualClock, ManualScheduler } from '../lib/clock.mjs'
import { WitnessStore } from '../lib/witness.mjs'

test('调度器按时刻与登记顺序投递，时钟只能前进', () => {
  const clock = new ManualClock(5)
  const scheduler = new ManualScheduler(clock)
  const order = []
  scheduler.scheduleAt(8, () => order.push('a'))
  scheduler.scheduleAt(7, () => order.push('b'))
  scheduler.scheduleAt(8, () => order.push('c'))
  scheduler.advanceTo(8)
  assert.deepEqual(order, ['b', 'a', 'c'])
  assert.equal(clock.now(), 8)
  assert.throws(() => clock.set(7), /只能向前/)
})

test('见证条目可落盘到本地文件，重放文件内容与内存链哈希一致', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'witness-'))
  const file = join(dir, 'witness.ndjson')
  try {
    const store = new WitnessStore({ capacity: 4, filePath: file })
    store.reserve('j1', 'read', 1, 0)
    store.append({ type: 'execute-started', at: 1, requestId: 'j1', action: 'read' })
    const head = store.entries().at(-1).hash
    const raw = await readFile(file, 'utf8')
    const lines = raw.trim().split('\n').map(JSON.parse)
    assert.equal(lines.length, 2)
    assert.equal(lines.at(-1).hash, head)
    assert.equal(lines[0].prevHash, 'GENESIS')
    assert.equal(store.verifyChain().ok, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
