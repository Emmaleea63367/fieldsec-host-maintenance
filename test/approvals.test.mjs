import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ManualClock } from '../lib/clock.mjs'
import { ApprovalRegistry } from '../lib/approvals.mjs'

function registry() {
  const clock = new ManualClock(0)
  // a1 只有 read；a2 有 read + replace-setting，22 时刻失效。
  const reg = new ApprovalRegistry(clock, [
    ['a1', ['read'], 22],
    ['a2', ['read', 'replace-setting'], 24],
  ])
  return { clock, reg }
}

test('批准按设备修订动作和时限匹配，过期与未批准动作都被拒绝', () => {
  const { clock, reg } = registry()
  clock.set(20)
  assert.equal(reg.permit({ requestId: 'a1', machine: 'm', revision: 1, action: 'read', at: 20 }).ok, true)
  const expired = reg.permit({ requestId: 'a1', machine: 'm', revision: 1, action: 'read', at: 23 })
  assert.equal(expired.ok, false)
  assert.equal(expired.reason, 'approval-expired')
  assert.equal(reg.permit({ requestId: 'nope', action: 'read', at: 20 }).reason, 'no-approval')
})

test('查看许可不能升级成改动：replace-setting 必须命中单独的改动许可', () => {
  const { reg } = registry()
  const upgrade = reg.permit({ requestId: 'a1', machine: 'm', revision: 1, action: 'replace-setting', at: 5 })
  assert.equal(upgrade.ok, false)
  assert.equal(upgrade.reason, 'mutation-requires-change-permit')
  assert.deepEqual(upgrade.approved, ['read'])
  // 同样的改动在持有改动许可的 a2 上放行。
  assert.equal(reg.permit({ requestId: 'a2', machine: 'm', revision: 1, action: 'replace-setting', at: 5 }).ok, true)
})

test('撤销后许可立即失效，且撤销状态不可被后续事件恢复', () => {
  const { reg } = registry()
  assert.equal(reg.revoke('a2'), true)
  assert.equal(reg.permit({ requestId: 'a2', action: 'read', at: 5 }).reason, 'approval-revoked')
  // 再次 ingest 同号批准也不会让已撤销申请复活。
  reg.ingest('a2', ['read'], 40)
  assert.equal(reg.permit({ requestId: 'a2', action: 'read', at: 5 }).reason, 'approval-revoked')
})
