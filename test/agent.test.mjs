import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'
import { runScenario, buildAgent, requestOf } from '../tools/scenario.mjs'

const INITIAL = 'factory-locality'

test('完整剧情：熔断、撤销、重审、收回与交还判定全部符合防护规则', async () => {
  const feed = await readFeed()
  const result = await runScenario(feed)
  const { trace, agent, hosts, review } = result

  const byPhase = name => trace.find(e => e.phase === name).detail
  // 同设置的 a2 在 a1 未完成前只能排队挂起。
  assert.equal(byPhase('admit:a2').status, 'held')
  assert.deepEqual(byPhase('admit:a2').ahead, ['a1'])
  // 见证写失败进入故障态，并给出已试操作、残留与必核验清单。
  const incident = byPhase('record:a1:write-failed').incident
  assert.equal(incident.code, 'write-failed')
  assert.ok(incident.attempted.some(op => op.action === 'replace-setting'))
  assert.ok(incident.residual.leftovers.some(op => op.action === 'replace-setting'))
  // 故障期间新改动被熔断，纯只读 a3 仍可诊断。
  assert.equal(byPhase('pump:a2:blocked').reason, 'held-for-review')
  assert.equal(byPhase('pump:a3:read-allowed').progressed, true)
  // 撤销后迟到的 confirmed 回执不能恢复许可；再次泵取仍被挡下。
  assert.equal(byPhase('receipt:a1:late-confirmed').state, 'receipt-confirmed')
  assert.equal(byPhase('pump:a1:after-revoke').reason, 'evidence-fault')
  // rights 先 unknown 后 revoked：只有实际收回被主机确认（经独立 rights 观察送达）。
  assert.equal(byPhase('rights:session-a:unknown').latest.status, 'unknown')
  assert.equal(byPhase('rights:session-a:revoked').latest.status, 'revoked')
  // 旧修订重审被前置条件挡住，新修订重审才放行。
  assert.equal(byPhase('a2:reapply-with-stale-revision').reason, 'precondition-stale')
  assert.equal(byPhase('a2:reapply-after-rereview').status, 'admitted')
  // 配置观察确认 a1 落盘时修订推进到 9、现场功能保持 up；a2 之后会再次推进。
  const observe = byPhase('observe:a1:config')
  assert.equal(observe.status, 'verified')
  assert.equal(observe.hostRevision, 9)
  assert.equal(hosts.get('ctl-a').featureStatus('playback'), 'up')
  assert.equal(hosts.get('ctl-a').revision, 10)
  // 审查台：哈希链完整、配额全部归还、无未关闭故障。
  assert.equal(review.chain.ok, true)
  assert.equal(review.quota.used, 0)
  assert.equal(review.fault, null)
  // 三个作业最终都关闭；a1 虽被撤销，证据仍如实保留且可交还。
  for (const job of review.jobs) {
    assert.equal(job.status, 'closed')
    assert.equal(job.handover.decision, 'release-to-shift')
  }
  // 撤销没有把见证写成“没执行”：链上同时留有故障、撤销、迟到回执与核验记录。
  const types = review.evidence.map(e => e.type)
  for (const required of ['evidence-fault', 'approval-revoked', 'execute-receipt', 'observe-verified', 'evidence-recovered']) {
    assert.ok(types.includes(required), `见证链缺少 ${required}`)
  }
  assert.equal(agent.logger.lines.some(l => l.event === 'witness-append-deferred'), true)
})

test('见证空间准入估算：两个改动申请的承诺之和超过配额时，后到者不得占用', async () => {
  const feed = await readFeed()
  const env = buildAgent(feed)
  const { agent } = env
  // a1 承诺 6（read 1 + 改动 5），a2 改动需要 4；容量 8，a1 预留后只剩 2。
  const a1 = agent.admit(requestOf(feed, 'a1'))
  assert.equal(a1.admitted, true)
  const a2 = agent.admit(requestOf(feed, 'a2'))
  // a2 先因同设置排队；直接验证配额：在已承诺 6 的存储上再预留 4 必然被拒。
  assert.throws(
    () => env.witness.reserve('probe', 'replace-setting', 4, 1),
    error => error.code === 'quota-exhausted',
  )
  assert.equal(env.witness.used, 6)
})

test('未确认收回（rights=unknown）时不能交还当班', async () => {
  const feed = await readFeed()
  const env = buildAgent(feed)
  const { agent, clock, hosts } = env
  clock.set(1)
  agent.admit(requestOf(feed, 'a3'))
  clock.set(2)
  agent.reconcileSession('a3')
  clock.set(3)
  agent.pump('a3')
  const job = agent.getJob('a3')
  // 主机已经撤权，但独立 rights 观察源仍报告 unknown：撤回未被确认，必须扣留。
  hosts.get('ctl-b').revokeSession(job.sessionId, 4)
  const unknownView = hosts.get('ctl-b').rightsView(job.sessionId, 'unknown')
  assert.equal(unknownView.status, 'unknown')
  agent.deliverRights('a3', unknownView, { at: 4 })
  const closed = agent.closeout('a3', { at: 5 })
  assert.equal(closed.handover.decision, 'withhold')
  assert.ok(closed.handover.blockers.includes('rights-not-confirmed-revoked'))

  // 随后 revoked 观察到达：重新评估可以交还（新建一次关闭判定验证规则本身）。
  const env2 = buildAgent(feed)
  env2.clock.set(1)
  env2.agent.admit(requestOf(feed, 'a3'))
  env2.agent.reconcileSession('a3')
  env2.clock.set(3)
  env2.agent.pump('a3')
  const job2 = env2.agent.getJob('a3')
  env2.hosts.get('ctl-b').revokeSession(job2.sessionId, 4)
  env2.agent.deliverRights('a3', env2.hosts.get('ctl-b').rightsView(job2.sessionId), { at: 4 })
  const ok = env2.agent.closeout('a3', { at: 5 })
  assert.equal(ok.handover.decision, 'release-to-shift')
})

test('故障态下新改动申请被拒绝，只读申请仍可准入并执行', async () => {
  const feed = await readFeed()
  const env = buildAgent(feed)
  const { agent, clock } = env
  clock.set(1)
  agent.admit(requestOf(feed, 'a1'))
  agent.reconcileSession('a1')
  clock.set(3)
  agent.pump('a1') // read 成功
  clock.set(6)
  agent.pump('a1') // 改动派发
  clock.set(7)
  agent.deliverWitnessResult('a1', 'replace-setting', false)
  assert.equal(agent.fault.code, 'write-failed')
  // 新的改动类申请在故障期被挡。
  const mutation = agent.admit({
    requestId: 'x9', identity: 'maint-b', machine: 'ctl-b', revision: 2,
    footprints: { 'replace-setting': 1 }, setting: null,
  })
  assert.equal(mutation.admitted, false)
  assert.equal(mutation.reason, 'evidence-fault')
  // 纯只读诊断仍可进入（a3 持有 ctl-b 的 read 批准）。
  const readOnly = agent.admit(requestOf(feed, 'a3'))
  assert.equal(readOnly.admitted, true)
  agent.reconcileSession('a3')
  const pumped = agent.pump('a3')
  assert.equal(pumped.progressed, true)
  assert.equal(pumped.action, 'read')
})

test('unknown 回执与配置观察不符时挂起重审，不把执行端猜测当成事实', async () => {
  const feed = await readFeed()
  const env = buildAgent(feed)
  const { agent, clock, hosts } = env
  clock.set(1)
  agent.admit(requestOf(feed, 'a1'))
  agent.reconcileSession('a1')
  clock.set(3)
  agent.pump('a1') // read
  clock.set(6)
  agent.pump('a1') // 改动在途
  clock.set(7)
  agent.deliverWitnessResult('a1', 'replace-setting', false)
  clock.set(8)
  agent.deliverReceipt('a1', 'replace-setting', { kind: 'unknown' })
  agent.recoverEvidence({ at: 9 })
  // 主机设置实际没有变成承诺值（执行端 unknown 且未 settle confirmed）。
  const observation = hosts.get('ctl-a').observe({
    feature: 'playback', setting: 'feature-locality', at: 10,
  })
  const verdict = agent.deliverObserve('a1', 'replace-setting', observation, { at: 10 })
  assert.equal(verdict.status, 'held')
  assert.equal(agent.getJob('a1').status, 'held')
})
