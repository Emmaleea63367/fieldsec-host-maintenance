// 演练驱动：读取合成观测，按时间线重放“准入 → 执行 → 回执/落盘/核验分别到达
// → 撤销 → 收回 → 交还判定”的完整防护流程。所有设备与存储都是本地合成对象。
import { ManualClock } from '../lib/clock.mjs'
import { WitnessStore } from '../lib/witness.mjs'
import { SyntheticHost } from '../lib/host.mjs'
import { ApprovalRegistry } from '../lib/approvals.mjs'
import { MaintenanceAgent } from '../lib/agent.mjs'
import { createLogger } from '../lib/log.mjs'
import { readFeed, sampleUrl } from '../tools/read-feed.mjs'
import { pathToFileURL } from 'node:url'

const INITIAL_SETTING_VALUE = 'factory-locality'

// 按资料构造两台合成主机，初始受保护设置与现场保持功能来自 fixtures。
export function buildHosts(feed) {
  const hosts = new Map()
  for (const [machineId, spec] of Object.entries(feed.machines)) {
    const sessions = feed.sessions.filter(row => row[1] === machineId)
    hosts.set(machineId, new SyntheticHost({
      id: machineId,
      revision: spec.revision,
      settings: { 'feature-locality': INITIAL_SETTING_VALUE },
      keep: spec.keep,
      sessions,
      identity: `local-console@${machineId}`,
    }))
  }
  return hosts
}

export function buildAgent(feed, { witnessFile = null } = {}) {
  const clock = new ManualClock(0)
  const logger = createLogger()
  // 故障注入：a1 改动动作的第一条 execute-started 见证落盘即失败（read 的记录正常）。
  const witness = new WitnessStore({
    capacity: feed.quota,
    filePath: witnessFile,
    failOn: { type: 'execute-started', nth: 2 },
  })
  const registry = new ApprovalRegistry(clock, feed.reviews)
  const hosts = buildHosts(feed)
  const keepByMachine = Object.fromEntries(
    Object.entries(feed.machines).map(([id, spec]) => [id, spec.keep]),
  )
  const agent = new MaintenanceAgent({ clock, registry, witness, hosts, keepByMachine, logger })
  return { clock, witness, registry, hosts, agent, feed }
}

export function requestOf(feed, requestId) {
  const [identity, machine, revision, footprints] = feed.requests[requestId]
  return {
    requestId,
    identity,
    machine,
    revision,
    footprints,
    setting: feed.settingTarget[requestId] ?? null,
    expectedValue: feed.settingTarget[requestId] ? INITIAL_SETTING_VALUE : undefined,
  }
}

// 重放 fixtures/observations.json 中编码的剧情，返回每一步的处置结果。
export async function runScenario(feed, { witnessFile = null } = {}) {
  const env = buildAgent(feed, { witnessFile })
  const { clock, agent, hosts } = env
  const trace = []
  const emit = (t, phase, detail) => trace.push({ t, phase, detail })

  // 起始准入：a1（读+改）、a2（改，同设置）、a3（另一台设备只读）。
  clock.set(1)
  for (const requestId of ['a1', 'a2', 'a3']) {
    const decision = agent.admit(requestOf(feed, requestId))
    emit(clock.now(), `admit:${requestId}`, decision)
  }

  // 主机当前执行身份与申请身份不同：核对并采用/铸造最小范围临时会话。
  clock.set(2)
  for (const requestId of ['a1', 'a3']) {
    emit(clock.now(), `session:${requestId}`, agent.reconcileSession(requestId))
  }

  // a1 的只读动作（故障只拦截改动，只读诊断始终可继续）。
  clock.set(3)
  emit(clock.now(), 'pump:a1:read', agent.pump('a1'))

  // t=6 执行端开始 a1 改动，t=7 见证落盘失败，t=8 执行端给 unknown 回执。
  clock.set(6)
  emit(clock.now(), 'pump:a1:replace-setting', agent.pump('a1'))
  clock.set(7)
  emit(clock.now(), 'record:a1:write-failed', agent.deliverWitnessResult('a1', 'replace-setting', false))
  clock.set(8)
  emit(clock.now(), 'receipt:a1:unknown', agent.deliverReceipt('a1', 'replace-setting', { kind: 'unknown' }))

  // 熔断后：新改动 a2 不得推进；a3 纯只读诊断可继续。
  clock.set(9)
  emit(clock.now(), 'pump:a2:blocked', agent.pump('a2'))
  emit(clock.now(), 'pump:a3:read-allowed', agent.pump('a3'))

  // t=11 现场功能观察：playback 仍在运行（必须保持的功能）。
  clock.set(11)
  const observePlayback = hosts.get('ctl-a').observe({ feature: 'playback', at: clock.now() })
  emit(clock.now(), 'observe:ctl-a:playback', observePlayback)

  // t=13 远程审批撤销 a1。
  clock.set(13)
  emit(clock.now(), 'revoke:a1', agent.revokeApproval('a1'))

  // t=15 rights 观察仍 unknown：撤回尚未被主机确认，不能交还。
  clock.set(15)
  const rightsUnknown = hosts.get('ctl-a').rightsView('session-a', 'unknown')
  emit(clock.now(), 'rights:session-a:unknown', agent.deliverRights('a1', rightsUnknown))

  // t=16 迟到的 confirmed 回执：审批已撤销，回执不能恢复操作许可，只作为事实入证。
  clock.set(16)
  const pending = agent.getJob('a1').actions.find(a => a.action === 'replace-setting').pending
  const hostReceipt = hosts.get('ctl-a').settle(pending, { outcome: 'confirmed', at: clock.now() })
  emit(clock.now(), 'receipt:a1:late-confirmed', agent.deliverReceipt('a1', 'replace-setting', hostReceipt))
  emit(clock.now(), 'pump:a1:after-revoke', agent.pump('a1'))

  // t=17 主机确认会话已收回，rights 观察源给出 revoked。
  clock.set(17)
  hosts.get('ctl-a').revokeSession('session-a', clock.now())
  const rightsRevoked = hosts.get('ctl-a').rightsView('session-a')
  emit(clock.now(), 'rights:session-a:revoked', agent.deliverRights('a1', rightsRevoked))

  // t=18 恢复核验观察到达：修订已推进、设置已落盘、playback 仍 up。
  clock.set(18)
  const observeConfig = hosts.get('ctl-a').observe({
    feature: 'playback', setting: 'feature-locality', at: clock.now(),
  })
  emit(clock.now(), 'observe:a1:config', agent.deliverObserve('a1', 'replace-setting', observeConfig))

  // 见证存储恢复：补写完整故障台账，之后才允许新的改动。
  clock.set(19)
  emit(clock.now(), 'evidence-recover', agent.recoverEvidence())

  // 关闭 a1：以实际收回与配置观察决定能否交还当班。
  clock.set(25)
  emit(clock.now(), 'closeout:a1', agent.closeout('a1'))
  clock.set(26)
  emit(clock.now(), 'closeout:a3', agent.closeout('a3'))

  // a1 关闭后，同设置队列腾出位置；a2 按新修订重新走远程批准后再准入执行。
  // 若不重审直接放行，前置条件（修订 8、设置旧值）已不成立，必须等待重审。
  clock.set(27)
  const a2Before = agent.getJob('a2')
  emit(clock.now(), 'a2:held-state', { status: a2Before.status, notes: a2Before.notes })
  // 即使远程先给了新的限时许可，只要仍按旧修订/旧设置值申请，前置条件不成立就继续挂起。
  env.registry.ingest('a2', ['replace-setting'], 30)
  const staleAttempt = agent.reapply('a2', {
    revision: 8,
    expectedValue: INITIAL_SETTING_VALUE,
  })
  emit(clock.now(), 'a2:reapply-with-stale-revision', staleAttempt)

  clock.set(28)
  const reapply = agent.reapply('a2', {
    revision: hosts.get('ctl-a').revision,
    expectedValue: hosts.get('ctl-a').settingValue('feature-locality'),
  })
  emit(clock.now(), 'a2:reapply-after-rereview', reapply)
  if (reapply.progressed) {
    clock.set(29)
    emit(clock.now(), 'pump:a2', agent.pump('a2'))
    clock.set(30)
    const a2Pending = agent.getJob('a2').actions.find(a => a.action === 'replace-setting').pending
    const a2Receipt = hosts.get('ctl-a').settle(a2Pending, { outcome: 'confirmed', at: clock.now() })
    emit(clock.now(), 'receipt:a2', agent.deliverReceipt('a2', 'replace-setting', a2Receipt))
    emit(clock.now(), 'record:a2', agent.deliverWitnessResult('a2', 'replace-setting', true))
    clock.set(31)
    const a2Observe = hosts.get('ctl-a').observe({
      feature: 'playback', setting: 'feature-locality', at: clock.now(),
    })
    emit(clock.now(), 'observe:a2', agent.deliverObserve('a2', 'replace-setting', a2Observe))
    clock.set(32)
    emit(clock.now(), 'closeout:a2', agent.closeout('a2'))
  }

  return { ...env, trace, review: agent.reviewDesk() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // 允许 `node tools/scenario.mjs <observations.json>` 指向另一份观测。
  const feed = await readFeed(process.argv[2] ? pathToFileURL(process.argv[2]) : sampleUrl)
  const result = await runScenario(feed)
  process.stdout.write(`${JSON.stringify(result.trace, null, 2)}\n`)
  process.stdout.write(`\n审查台：${JSON.stringify(result.review, null, 2)}\n`)
}
