// 本地维护代理：把远程批准、主机动作、见证存储和配置核验串成一条可审计的流程。
//
// 关键防护：
//  1. 申请按设备+修订+动作匹配限时批准；查看许可不能升级为改动。
//  2. 作业准入即预留整作业的见证空间（含未写完部分），新维护不得挤掉已承诺证据。
//  3. 同一受保护设置串行处理；先执行回执改变配置后，前置条件失效的作业挂起重审。
//  4. 见证写入失败即进入故障态：停止一切后续实际改动，给出残留与必核验清单；只读诊断可继续。
//  5. 执行端回执、见证落盘、恢复核验分别到达；unknown 不等于成功，必须核验。
//  6. 审批撤销不能把见证写成没执行；较晚回执也不能恢复已撤销的操作许可。
//  7. 交还当班以实际收回（rights=revoked）与配置观察为准，而不是以审批状态为准。

import { MUTATION_ACTIONS } from './approvals.mjs'
import { WitnessError } from './witness.mjs'
import { HostRejected } from './host.mjs'
import { createLogger } from './log.mjs'

export class AgentError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'AgentError'
    this.code = code
    this.details = details
  }
}

export class MaintenanceAgent {
  #clock
  #registry
  #witness
  #hosts
  #logger
  #jobs = new Map()
  #settingQueues = new Map() // machine/setting -> requestId 队列
  #fault = null
  #keepByMachine = new Map()

  constructor({ clock, registry, witness, hosts, keepByMachine = {}, logger = createLogger() }) {
    this.#clock = clock
    this.#registry = registry
    this.#witness = witness
    this.#hosts = hosts
    this.#logger = logger
    for (const [machine, keep] of Object.entries(keepByMachine)) {
      this.#keepByMachine.set(machine, [...keep])
    }
  }

  get logger() {
    return this.#logger
  }

  get fault() {
    return this.#fault ? { ...this.#fault } : null
  }

  getJob(requestId) {
    const job = this.#jobs.get(requestId)
    return job ? this.#snapshot(job) : null
  }

  listJobs() {
    return [...this.#jobs.values()].map(job => this.#snapshot(job))
  }

  #snapshot(job) {
    return {
      requestId: job.requestId,
      identity: job.identity,
      machine: job.machine,
      revision: job.revision,
      status: job.status,
      sessionId: job.sessionId ?? null,
      setting: job.setting ?? null,
      faultBlocked: job.faultBlocked,
      actions: [...job.actions].map(a => ({ ...a, pending: a.pending ? { ...a.pending } : null })),
      notes: [...job.notes],
      rightsObservations: [...job.rightsObservations],
      closedAt: job.closedAt,
      handover: job.handover,
    }
  }

  // ---- 作业准入 -------------------------------------------------------------

  admit(request) {
    const at = this.#clock.now()
    const { requestId, identity, machine, revision, footprints, setting = null, expectedValue } = request
    if (this.#jobs.has(requestId)) {
      throw new AgentError('duplicate-request', `申请已登记：${requestId}`)
    }
    // 证据故障期间不得准入新的改动类作业；纯只读检查可在下方照常进入诊断流程。
    const requestsMutation = Object.keys(footprints).some(action => MUTATION_ACTIONS.has(action))
    if (this.#fault && requestsMutation) {
      this.#logger.warn('admit-blocked-evidence-fault', { requestId, at })
      return { admitted: false, requestId, reason: 'evidence-fault' }
    }
    const host = this.#requireHost(machine)

    // 逐个动作核对有效许可；改动动作必须命中改动类批准。
    const actionPlans = []
    for (const [action, footprint] of Object.entries(footprints)) {
      const decision = this.#registry.permit({ requestId, machine, revision, action, at })
      if (!decision.ok) {
        this.#logger.warn('admit-denied', { requestId, action, reason: decision.reason, at })
        return { admitted: false, requestId, reason: decision.reason, detail: decision }
      }
      actionPlans.push({ action, footprint, permit: decision.permit })
    }
    if (actionPlans.length === 0) {
      return { admitted: false, requestId, reason: 'empty-request' }
    }

    // 必须保持的现场功能不能被作业破坏：准入时记录基线，结束时再核验。
    const keptBaseline = this.#keptFeatures(host).map(name => ({
      feature: name, status: host.featureStatus(name),
    }))
    if (keptBaseline.some(item => item.status !== 'up')) {
      return { admitted: false, requestId, reason: 'kept-feature-not-up', keptBaseline }
    }

    // 配置前置条件：修订与（如有）设置期望值必须成立，否则直接等待重审。
    const pre = host.precondition(revision, setting, expectedValue)
    if (!pre.holds) {
      this.#logger.warn('precondition-failed', { requestId, reasons: pre.reasons, at })
      return this.#holdForReview(requestId, { identity, machine, revision, setting }, pre.reasons, at)
    }

    // 同设置冲突排队：同一受保护设置同时被多个申请指向时，先到先得。
    const queueKey = setting ? `${machine}/${setting}` : null
    if (queueKey) {
      const queue = this.#settingQueues.get(queueKey) ?? []
      const ahead = queue.filter(id => {
        const other = this.#jobs.get(id)
        return other && !['held', 'closed'].includes(other.status)
      })
      if (ahead.length > 0) {
        this.#settingQueues.set(queueKey, [...queue, requestId])
        const job = this.#newJob({ request, host, actionPlans, keptBaseline, queueKey })
        job.status = 'held'
        job.notes.push({ at, reason: 'setting-contention', ahead: [...ahead] })
        this.#logger.warn('held-setting-contention', { requestId, ahead, at })
        return { admitted: true, requestId, status: 'held', reason: 'setting-contention', ahead }
      }
      this.#settingQueues.set(queueKey, [...queue, requestId])
    }

    // 一次性预留整作业证据空间：含尚未写完的承诺，防止后来的维护挤占。
    const total = actionPlans.reduce((sum, plan) => sum + plan.footprint, 0)
    try {
      for (const plan of actionPlans) {
        this.#witness.reserve(requestId, plan.action, plan.footprint, at)
      }
    } catch (error) {
      if (error instanceof WitnessError && error.code === 'quota-exhausted') {
        this.#logger.warn('quota-blocked', { requestId, need: total, available: this.#witness.available, at })
        return { admitted: false, requestId, reason: 'witness-quota', need: total, available: this.#witness.available }
      }
      throw error
    }

    const job = this.#newJob({ request, host, actionPlans, keptBaseline, queueKey })
    this.#safeAppend({
      type: 'request-admitted', at, requestId, machine, revision, identity, setting,
      actions: actionPlans.map(p => p.action), footprintTotal: total,
    })
    this.#logger.info('admitted', { requestId, machine, revision, footprintTotal: total, at })
    return { admitted: true, requestId, status: job.status, footprintTotal: total }
  }

  #newJob({ request, host, actionPlans, keptBaseline, queueKey }) {
    const job = {
      requestId: request.requestId,
      identity: request.identity,
      machine: request.machine,
      revision: request.revision,
      setting: request.setting ?? null,
      expectedValue: request.expectedValue,
      status: 'admitted',
      sessionId: null,
      adoptedSession: null,
      keptBaseline,
      queueKey,
      faultBlocked: false,
      actions: actionPlans.map(plan => ({
        action: plan.action,
        footprint: plan.footprint,
        state: 'planned',
        pending: null,
        receipt: null,
        witnessed: false,
        observed: false,
      })),
      notes: [],
      rightsObservations: [],
      closedAt: null,
      handover: null,
    }
    this.#jobs.set(job.requestId, job)
    return job
  }

  #holdForReview(requestId, partial, reasons, at) {
    const job = {
      ...partial,
      status: 'held',
      sessionId: null,
      adoptedSession: null,
      keptBaseline: [],
      queueKey: partial.setting ? `${partial.machine}/${partial.setting}` : null,
      faultBlocked: false,
      actions: [],
      notes: [{ at, reason: 'precondition-stale', reasons }],
      rightsObservations: [],
      closedAt: null,
      handover: null,
    }
    this.#jobs.set(requestId, job)
    this.#logger.warn('held-precondition', { requestId, reasons, at })
    return { admitted: true, requestId, status: 'held', reason: 'precondition-stale', reasons }
  }

  // ---- 会话与身份 -----------------------------------------------------------

  // 主机当前执行身份可能和申请身份不同；优先核对主机已留下的临时会话，
  // 只采用身份、设备、动作都匹配的会话，其余会话原样保留并上报。
  reconcileSession(requestId, { at = this.#clock.now() } = {}) {
    const job = this.#requireOpenJob(requestId)
    const host = this.#requireHost(job.machine)
    const wantedActions = job.actions.map(a => a.action)
    const match = host.viewSessions().find(session =>
      session.machine === job.machine
      && session.identity === job.identity
      && session.status === 'active'
      && wantedActions.every(action => session.actions.includes(action)))
    if (match) {
      job.adoptedSession = match.id
      job.sessionId = match.id
      this.#safeAppend({
        type: 'session-adopted', at, requestId, machine: job.machine,
        sessionId: match.id, actions: match.actions,
      })
      this.#logger.info('session-adopted', { requestId, sessionId: match.id, at })
      return { adopted: true, sessionId: match.id, actions: match.actions }
    }
    const sessionId = `scoped-${requestId}`
    const session = host.mintSession({
      sessionId, identity: job.identity, actions: wantedActions, at,
    })
    job.sessionId = sessionId
    this.#safeAppend({
      type: 'session-minted', at, requestId, machine: job.machine,
      sessionId, actions: session.actions,
    })
    this.#logger.info('session-minted', { requestId, sessionId, actions: session.actions, at })
    return { adopted: false, sessionId, actions: session.actions }
  }

  // ---- 执行泵 ---------------------------------------------------------------

  // 尝试推进一个作业的下一个动作；故障态下只放行纯只读诊断，任何含改动的作业熔断。
  pump(requestId) {
    const at = this.#clock.now()
    const job = this.#requireOpenJob(requestId)
    if (job.status === 'held') {
      return { progressed: false, requestId, reason: 'held-for-review' }
    }
    const jobHasMutation = job.actions.some(a => MUTATION_ACTIONS.has(a.action))
    if (this.#fault && jobHasMutation) {
      job.faultBlocked = true
      job.notes.push({ at, reason: 'evidence-fault-halt' })
      this.#logger.warn('pump-blocked-evidence-fault', { requestId, at })
      return { progressed: false, requestId, reason: 'evidence-fault' }
    }
    const step = job.actions.find(a => a.state === 'planned')
    if (!step) {
      return { progressed: false, requestId, reason: 'all-dispatched' }
    }

    // 撤销/过期在每次派发前重新核对，较晚回执也无法恢复许可。
    const permit = this.#registry.permit({
      requestId, machine: job.machine, revision: job.revision, action: step.action, at,
    })
    if (!permit.ok) {
      step.state = 'blocked'
      job.notes.push({ at, reason: permit.reason, action: step.action })
      this.#safeAppend({
        type: 'dispatch-blocked', at, requestId, action: step.action, reason: permit.reason,
      })
      this.#logger.warn('dispatch-blocked', { requestId, action: step.action, reason: permit.reason, at })
      return { progressed: false, requestId, reason: permit.reason, action: step.action }
    }
    if (!job.sessionId) this.reconcileSession(requestId)

    const host = this.#requireHost(job.machine)
    const isMutation = MUTATION_ACTIONS.has(step.action)
    if (isMutation) {
      const pre = host.precondition(job.revision, job.setting, job.expectedValue)
      if (!pre.holds) {
        this.#holdJob(job, 'precondition-stale', pre.reasons, at)
        return { progressed: false, requestId, reason: 'precondition-stale', reasons: pre.reasons }
      }
    }

    try {
      const pending = host.dispatch({
        sessionId: job.sessionId,
        action: step.action,
        target: job.setting,
        value: isMutation ? this.#nextValue(job) : undefined,
        at,
      })
      this.#safeAppend({
        type: 'execute-started', at, requestId, machine: job.machine, action: step.action,
        sessionId: job.sessionId, target: job.setting ?? null,
      })
      if (pending.kind === 'confirmed') {
        // 只读检查同步得到结果：标记已执行并等待核验观察，不再占用“在途”状态。
        step.state = 'receipt-confirmed'
        step.receipt = { ...pending, at }
        step.pending = null
        this.#safeAppend({ type: 'execute-receipt', at, requestId, action: step.action, outcome: 'confirmed' })
        this.#logger.info('execute-read-confirmed', { requestId, action: step.action, at })
        return { progressed: true, requestId, action: step.action, pending }
      }
      step.state = 'in-flight'
      step.pending = pending
      this.#logger.info('execute-started', { requestId, action: step.action, at })
      return { progressed: true, requestId, action: step.action, pending }
    } catch (error) {
      if (error instanceof HostRejected) {
        step.state = 'rejected'
        job.notes.push({ at, reason: error.code, action: step.action })
        this.#safeAppend({
          type: 'execute-rejected', at, requestId, action: step.action, reason: error.code,
        })
        return { progressed: false, requestId, reason: error.code }
      }
      throw error
    }
  }

  #nextValue(job) {
    // 合成改动值：仅用于本地演练，约定为带申请号的新值。
    return `set-by-${job.requestId}@r${job.revision + 1}`
  }

  #holdJob(job, reason, reasons, at) {
    job.status = 'held'
    job.notes.push({ at, reason, reasons })
    for (const step of job.actions) {
      if (step.state === 'planned') {
        this.#safeRelease(job.requestId, step.action, at, 'held')
        step.state = 'held'
      }
    }
    this.#safeAppend({ type: 'job-held', at, requestId: job.requestId, reason })
    this.#logger.warn('job-held', { requestId: job.requestId, reason, reasons, at })
  }

  // 重审后的重新准入：远程审查就新的修订/期望重新批准后调用。
  // 许可必须在新的时刻重新匹配；此前失败的承诺不会自动复活。
  reapply(requestId, { revision, expectedValue, footprints, at = this.#clock.now() } = {}) {
    const job = this.#requireOpenJob(requestId)
    if (job.status !== 'held') {
      return { progressed: false, requestId, reason: 'not-held', status: job.status }
    }
    const host = this.#requireHost(job.machine)
    const nextFootprints = footprints ?? Object.fromEntries(job.actions.map(s => [s.action, s.footprint]))
    const plans = []
    for (const [action, footprint] of Object.entries(nextFootprints)) {
      const decision = this.#registry.permit({ requestId, machine: job.machine, revision, action, at })
      if (!decision.ok) {
        return { progressed: false, requestId, reason: decision.reason, detail: decision }
      }
      plans.push({ action, footprint, permit: decision.permit })
    }
    const pre = host.precondition(revision, job.setting, expectedValue)
    if (!pre.holds) {
      job.notes.push({ at, reason: 'reapply-still-stale', reasons: pre.reasons })
      return { progressed: false, requestId, reason: 'precondition-stale', reasons: pre.reasons }
    }
    // 同设置队列里前面的作业仍占用时，继续等待重审排队。
    if (job.queueKey) {
      const queue = this.#settingQueues.get(job.queueKey) ?? []
      const ahead = queue.filter(id => id !== requestId).map(id => this.#jobs.get(id))
        .filter(other => other && !['held', 'closed'].includes(other.status))
      if (ahead.length > 0) {
        return { progressed: false, requestId, reason: 'setting-contention', ahead: ahead.map(j => j.requestId) }
      }
    }
    const total = plans.reduce((sum, plan) => sum + plan.footprint, 0)
    for (const plan of plans) {
      this.#witness.reserve(requestId, plan.action, plan.footprint, at)
    }
    job.revision = revision
    job.expectedValue = expectedValue
    job.status = 'admitted'
    job.faultBlocked = false
    // 重建动作计划（重审可能调整动作范围）。
    job.actions = plans.map(plan => ({
      action: plan.action,
      footprint: plan.footprint,
      state: 'planned',
      pending: null,
      receipt: null,
      witnessed: false,
      observed: false,
    }))
    job.notes.push({ at, reason: 'reapplied', revision })
    this.#safeAppend({ type: 'request-reapplied', at, requestId, revision, footprintTotal: total })
    this.#logger.info('reapplied', { requestId, revision, footprintTotal: total, at })
    return { progressed: true, requestId, status: 'admitted', footprintTotal: total }
  }

  // ---- 异步回执与落盘结果（分别到达） ----------------------------------------

  // 执行端回执。unknown 与 confirmed 都只是执行端视角，配置真相以核验观察为准。
  deliverReceipt(requestId, action, receipt, { at = this.#clock.now() } = {}) {
    const job = this.#requireOpenJob(requestId)
    const step = this.#requireStep(job, action)
    step.receipt = { ...receipt, at }
    step.state = receipt.kind === 'confirmed' ? 'receipt-confirmed'
      : receipt.kind === 'unknown' ? 'receipt-unknown'
        : 'receipt-rejected'
    this.#safeAppend({
      type: 'execute-receipt', at, requestId, action,
      outcome: receipt.kind, revision: receipt.revision ?? null,
      revoked: this.#registry.isRevoked(requestId),
    })
    this.#logger.info('execute-receipt', {
      requestId, action, outcome: receipt.kind, revoked: this.#registry.isRevoked(requestId), at,
    })
    return { accepted: true, state: step.state }
  }

  // 见证落盘结果由 record 方异步返回；失败即触发全局证据故障熔断。
  deliverWitnessResult(requestId, action, ok, { at = this.#clock.now(), errorCode = 'write-failed' } = {}) {
    const job = this.#requireOpenJob(requestId)
    const step = this.#requireStep(job, action)
    if (!ok) {
      return this.#enterFault({
        at, requestId, action, code: errorCode,
        attempted: this.#attemptedOperations(),
      })
    }
    step.witnessed = true
    this.#safeAppend({ type: 'record-witnessed', at, requestId, action })
    this.#logger.info('record-witnessed', { requestId, action, at })
    return { accepted: true }
  }

  #attemptedOperations() {
    const attempted = []
    for (const job of this.#jobs.values()) {
      for (const step of job.actions) {
        if (['in-flight', 'receipt-confirmed', 'receipt-unknown', 'done', 'verified'].includes(step.state)) {
          attempted.push({
            requestId: job.requestId, machine: job.machine, action: step.action,
            target: job.setting, state: step.state,
            receipt: step.receipt ? step.receipt.kind : null,
          })
        }
      }
    }
    return attempted
  }

  #enterFault({ at, requestId, action, code, attempted }) {
    if (!this.#fault) {
      this.#fault = { at, requestId, action, code, attempted }
      // 故障事实不能写回同一块已经写失败的见证存储；先留在内存故障台账，
      // 待存储恢复后由 recoverEvidence 补写，审查台在故障期间通过 fault 视图看到它。
      this.#safeAppend({ type: 'evidence-fault', at, requestId, action, code })
      this.#logger.error('evidence-fault', { requestId, action, code, attemptedCount: attempted.length, at })
    }
    const residual = this.#residualChecklist()
    const incident = {
      ...this.#fault,
      residual,
      rule: '停止后续实际改动；只读检查可继续；恢复后先补写故障台账再安排新改动',
    }
    this.#logger.warn('incident-report', incident)
    return { accepted: true, fault: true, incident }
  }

  // 见证存储故障期间，任何落盘失败都收敛到故障台账，而不是让流程崩溃或静默吞掉。
  #safeAppend(body) {
    try {
      return this.#witness.append(body)
    } catch (error) {
      if (error instanceof WitnessError && error.code === 'write-failed') {
        this.#logger.error('witness-append-deferred', { body, reason: error.message })
        return null
      }
      throw error
    }
  }

  // 释放预留同样要落盘；故障期下先归还配额、把释放记录延迟到恢复后补写。
  #safeRelease(jobId, action, at, reason) {
    try {
      return this.#witness.release(jobId, action, at, reason)
    } catch (error) {
      if (error instanceof WitnessError && error.code === 'write-failed') {
        this.#logger.error('witness-release-deferred', { jobId, action, reason })
        return null
      }
      throw error
    }
  }

  #residualChecklist() {
    const mustVerify = []
    const leftovers = []
    for (const job of this.#jobs.values()) {
      for (const step of job.actions) {
        if (step.receipt?.kind === 'unknown') {
          mustVerify.push({
            requestId: job.requestId, machine: job.machine, action: step.action,
            target: job.setting, why: '执行端回执 unknown，配置真相未确认',
          })
        }
        // 只有改动类动作可能留下半成品配置；只读动作不会改变主机，不列入残留。
        const couldChangeHost = MUTATION_ACTIONS.has(step.action)
        if (couldChangeHost
          && ['in-flight', 'receipt-confirmed', 'receipt-unknown'].includes(step.state)
          && !step.witnessed) {
          leftovers.push({
            requestId: job.requestId, machine: job.machine, action: step.action,
            target: job.setting, sessionId: job.sessionId,
            why: '改动可能已落盘但见证未完成，存在半成品残留',
          })
        }
      }
    }
    return { leftovers, mustVerify }
  }

  // 恢复核验观察到达。revision 推进与设置观察用于判断前置条件是否仍成立。
  deliverObserve(requestId, action, observation, { at = this.#clock.now() } = {}) {
    const job = this.#requireOpenJob(requestId)
    const step = this.#requireStep(job, action)
    step.observed = true
    const host = this.#requireHost(job.machine)
    // 观察只陈述事实：执行成功后主机修订本就会推进，因此这里不再要求修订等于申请修订。
    // 用“实际配置是否等于本次动作承诺的值”来判断 unknown 回执到底有没有落盘。
    const observedValue = observation.settings?.[job.setting]
    const promised = step.state === 'in-flight' || step.receipt ? this.#nextValue(job) : undefined
    const configMatchesPromise = observedValue !== undefined && observedValue === promised
    const featureUp = !observation.features
      || Object.values(observation.features).every(status => status === 'up')
    if (['receipt-confirmed', 'receipt-unknown', 'receipt-rejected', 'in-flight'].includes(step.state)) {
      // 回执 unknown 时，以观察到的实际配置为准：匹配则核验为已落盘，不匹配则挂起重审。
      if (step.receipt?.kind === 'unknown' && !configMatchesPromise) {
        const reasons = [`观察到 ${job.setting}=${observedValue}，与承诺值 ${promised} 不符`]
        this.#holdJob(job, 'precondition-stale', reasons, at)
        this.#safeAppend({ type: 'observe-stale', at, requestId, action, reasons })
        return { accepted: true, status: 'held', reasons }
      }
      if (!featureUp) {
        job.notes.push({ at, reason: 'kept-feature-down-observed' })
      }
      step.state = 'verified'
    }
    this.#safeAppend({
      type: 'observe-verified', at, requestId, machine: job.machine, action,
      revision: observation.revision,
      features: observation.features ?? null,
      settings: observation.settings ?? null,
      matchesPromise: configMatchesPromise,
    })
    this.#logger.info('observe-verified', {
      requestId, action, revision: observation.revision, matchesPromise: configMatchesPromise, at,
    })
    return { accepted: true, status: step.state, hostRevision: host.revision }
  }

  // ---- 审批撤销 -------------------------------------------------------------

  // rights 观察来自独立来源：主机对指定身份/设备/会话的撤权确认。
  // unknown 表示撤回尚未被主机确认；只有 revoked 才算实际收回完成。
  deliverRights(requestId, observation, { at = this.#clock.now() } = {}) {
    const job = this.#requireOpenJob(requestId)
    const record = { at, ...observation }
    job.rightsObservations.push(record)
    this.#safeAppend({
      type: 'rights-observed', at, requestId, machine: job.machine,
      sessionId: observation.sessionId, identity: observation.identity ?? null,
      status: observation.status,
    })
    this.#logger.info('rights-observed', { requestId, status: observation.status, at })
    return { accepted: true, latest: record }
  }

  revokeApproval(requestId, { at = this.#clock.now() } = {}) {
    const revoked = this.#registry.revoke(requestId, at)
    this.#safeAppend({ type: 'approval-revoked', at, requestId })
    this.#logger.warn('approval-revoked', { requestId, at })
    const job = this.#jobs.get(requestId)
    if (job && !['closed', 'held'].includes(job.status)) {
      for (const step of job.actions) {
        if (step.state === 'planned') step.state = 'blocked'
      }
      job.notes.push({ at, reason: 'approval-revoked' })
    }
    return { revoked, requestId }
  }

  // ---- 收回与关闭 -----------------------------------------------------------

  // 申请关闭：先实际收回临时会话（采用的主机会话也收回，因为它承载了本作业的动作许可）。
  closeout(requestId, { at = this.#clock.now() } = {}) {
    const job = this.#requireOpenJob(requestId)
    if (job.status === 'held') {
      return { closed: false, requestId, reason: 'held-for-review' }
    }
    const host = this.#requireHost(job.machine)
    let rights = null
    if (job.sessionId) {
      // 实际收回动作：对承载本作业许可的会话执行撤权。
      host.revokeSession(job.sessionId, at)
      rights = host.rightsView(job.sessionId)
      this.#safeAppend({
        type: 'rights-revoked', at, requestId, machine: job.machine,
        sessionId: job.sessionId, observed: rights.status,
      })
      this.#logger.info('rights-revoked', { requestId, sessionId: job.sessionId, observed: rights.status, at })
    }
    // 交还判定以独立 rights 观察的最新一条为准；没有外部观察时退回主机视图。
    const latestObservation = job.rightsObservations.at(-1) ?? null
    const effectiveRights = latestObservation ?? rights
    for (const step of job.actions) {
      if (step.state === 'planned' || step.state === 'held') {
        this.#safeRelease(requestId, step.action, at, `closed:${step.state}`)
      } else {
        this.#safeRelease(requestId, step.action, at, 'closed')
      }
    }
    job.status = 'closed'
    job.closedAt = at
    job.handover = this.#evaluateHandover(job, effectiveRights, at)
    this.#safeAppend({
      type: 'job-closed', at, requestId, handover: job.handover.decision,
      blockers: job.handover.blockers,
    })
    this.#logger.info('job-closed', { requestId, handover: job.handover.decision, at })
    return { closed: true, requestId, handover: job.handover, rights: effectiveRights, hostRights: rights }
  }

  #evaluateHandover(job, rights, at) {
    const blockers = []
    // 1. 实际收回必须被独立观察确认；unknown 或缺席都不算收回完成。
    if (job.sessionId && (!rights || rights.status !== 'revoked')) {
      blockers.push('rights-not-confirmed-revoked')
    }
    // 2. 改动类动作必须有独立配置核验；unknown 回执无论动作类型都要核验。
    //    只读动作的同步确认自带观察值，不强制再等一条 observe。
    for (const step of job.actions) {
      const needsObserve = MUTATION_ACTIONS.has(step.action) || step.receipt?.kind === 'unknown'
      if (step.receipt && needsObserve && !step.observed) {
        blockers.push(`observe-missing:${step.action}`)
      }
      if (step.receipt?.kind === 'unknown' && step.state !== 'verified') {
        blockers.push(`unknown-receipt-unverified:${step.action}`)
      }
    }
    // 3. 必须保持的现场功能仍在运行。
    const host = this.#requireHost(job.machine)
    for (const item of job.keptBaseline) {
      if (host.featureStatus(item.feature) !== 'up') blockers.push(`kept-feature-down:${item.feature}`)
    }
    // 4. 证据故障未解除不能交还。
    if (this.#fault) blockers.push('evidence-fault-open')
    return {
      decision: blockers.length === 0 ? 'release-to-shift' : 'withhold',
      blockers,
      at,
      note: '审批撤销不改变已落盘证据；较晚回执不恢复操作许可',
    }
  }

  // 故障恢复后关闭故障态；已写证据与故障事实都保留，并把完整故障台账补写进见证链。
  recoverEvidence({ at = this.#clock.now() } = {}) {
    if (!this.#fault) return { recovered: false, reason: 'no-fault' }
    const closed = this.#fault
    this.#witness.recover()
    this.#witness.append({
      type: 'evidence-recovered',
      at,
      originalFault: closed.code,
      faultAt: closed.at,
      requestId: closed.requestId,
      action: closed.action,
      attempted: closed.attempted,
      residual: this.#residualChecklist(),
    })
    this.#fault = null
    this.#logger.info('evidence-recovered', { requestId: closed.requestId, at })
    return { recovered: true, closed }
  }

  // ---- 审查台视图 -----------------------------------------------------------

  reviewDesk() {
    const chain = this.#witness.verifyChain()
    return {
      at: this.#clock.now(),
      chain,
      quota: { capacity: this.#witness.capacity, used: this.#witness.used, available: this.#witness.available },
      fault: this.fault,
      jobs: this.listJobs(),
      evidence: this.#witness.entries().map(entry => ({
        seq: entry.seq, at: entry.at, type: entry.type,
        requestId: entry.requestId ?? null, action: entry.action ?? null, hash: entry.hash,
      })),
    }
  }

  #requireHost(machine) {
    const host = this.#hosts.get(machine)
    if (!host) throw new AgentError('unknown-machine', `未知受管设备：${machine}`)
    return host
  }

  #keptFeatures(host) {
    return this.#keepByMachine.get(host.id) ?? []
  }

  #requireOpenJob(requestId) {
    const job = this.#jobs.get(requestId)
    if (!job) throw new AgentError('unknown-request', `未知申请：${requestId}`)
    return job
  }

  #requireStep(job, action) {
    const step = job.actions.find(item => item.action === action)
    if (!step) throw new AgentError('unknown-action', `申请 ${job.requestId} 不含动作 ${action}`)
    return step
  }
}
