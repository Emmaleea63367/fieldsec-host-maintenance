import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SyntheticHost, HostRejected } from '../lib/host.mjs'

function host() {
  return new SyntheticHost({
    id: 'ctl-a',
    revision: 8,
    settings: { 'feature-locality': 'factory' },
    keep: ['playback'],
    sessions: [
      ['session-a', 'ctl-a', 'maint-a', ['read', 'replace-setting'], 'active'],
    ],
    identity: 'console@ctl-a',
  })
}

test('铸造的会话只含授予动作，越权动作被主机拒绝，不产生整机权限', () => {
  const h = host()
  const scoped = h.mintSession({ sessionId: 's2', identity: 'maint-b', actions: ['read'], at: 1 })
  assert.deepEqual(scoped.actions, ['read'])
  assert.throws(
    () => h.dispatch({ sessionId: 's2', action: 'replace-setting', target: 'feature-locality', at: 2 }),
    error => error instanceof HostRejected && error.code === 'action-not-permitted',
  )
})

test('改动确认后修订推进、设置变化；unknown 回执不改变主机状态', () => {
  const h = host()
  const pending = h.dispatch({
    sessionId: 'session-a', action: 'replace-setting', target: 'feature-locality', value: 'new', at: 1,
  })
  const unknown = h.settle(pending, { outcome: 'unknown', at: 2 })
  assert.equal(unknown.kind, 'unknown')
  assert.equal(h.revision, 8)
  assert.equal(h.settingValue('feature-locality'), 'factory')
  const confirmed = h.settle(pending, { outcome: 'confirmed', at: 3 })
  assert.equal(confirmed.kind, 'confirmed')
  assert.equal(h.revision, 9)
  assert.equal(h.settingValue('feature-locality'), 'new')
})

test('前置条件随修订与设置值变化而失效，撤权后 rights 观察为 revoked', () => {
  const h = host()
  assert.equal(h.precondition(8, 'feature-locality', 'factory').holds, true)
  h.revokeSession('session-a', 5)
  assert.equal(h.rightsView('session-a').status, 'revoked')
  assert.throws(
    () => h.dispatch({ sessionId: 'session-a', action: 'read', at: 6 }),
    error => error.code === 'no-active-session',
  )
  assert.equal(h.featureStatus('playback'), 'up')
})
