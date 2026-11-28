// 合成受管主机：只在本地样本上工作，不触碰真实设备。
// 模拟受保护设置、必须保持的功能、会话与本机执行身份；动作执行结果以延迟回执方式交付。

export class HostRejected extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'HostRejected'
    this.code = code
    this.details = details
  }
}

export class SyntheticHost {
  #id
  #revision
  #settings // key -> value
  #keptFeatures // 名称 -> 'up'
  #sessions // id -> { id, machine, identity, actions:Set, status }
  #identity // 当前执行身份
  #revisionLog = []

  constructor({ id, revision, settings = {}, keep = [], sessions = [], identity }) {
    this.#id = id
    this.#revision = revision
    this.#settings = { ...settings }
    this.#keptFeatures = Object.fromEntries(keep.map(name => [name, 'up']))
    this.#sessions = new Map()
    for (const [id, machine, identityName, actions, status] of sessions) {
      this.#sessions.set(id, {
        id, machine, identity: identityName, actions: new Set(actions), status,
      })
    }
    this.#identity = identity
  }

  get id() {
    return this.#id
  }

  get revision() {
    return this.#revision
  }

  get identity() {
    return this.#identity
  }

  viewSessions() {
    return [...this.#sessions.values()].map(s => ({
      ...s,
      actions: [...s.actions],
    }))
  }

  getSession(id) {
    const session = this.#sessions.get(id)
    return session ? { ...session, actions: [...session.actions] } : null
  }

  settingValue(name) {
    return this.#settings[name]
  }

  featureStatus(name) {
    return this.#keptFeatures[name] ?? 'absent'
  }

  // 前置条件：申请针对的修订必须仍是主机当前修订（被先执行的改动推进即失效）。
  precondition(requestedRevision, setting, expectedValue = undefined) {
    const reasons = []
    if (this.#revision !== requestedRevision) {
      reasons.push(`修订已变化：申请 ${requestedRevision}，主机 ${this.#revision}`)
    }
    if (expectedValue !== undefined && this.#settings[setting] !== expectedValue) {
      reasons.push(`设置前置值不成立：期望 ${expectedValue}，实际 ${this.#settings[setting] ?? '未设置'}`)
    }
    return { holds: reasons.length === 0, reasons }
  }

  // 仅在授予的会话范围内铸造新会话；绝不因为“需要管理员维护”就给出整台主机的权限。
  mintSession({ sessionId, identity, actions, at }) {
    if (this.#sessions.has(sessionId)) {
      throw new HostRejected('session-exists', `会话已存在：${sessionId}`)
    }
    const scoped = [...new Set(actions)]
    this.#sessions.set(sessionId, {
      id: sessionId, machine: this.#id, identity, actions: new Set(scoped), status: 'active',
    })
    return { id: sessionId, machine: this.#id, identity, actions: scoped, status: 'active', at }
  }

  // 执行一个动作，返回“待确认”对象；真实结果稍后通过 settle 变为回执。
  dispatch({ sessionId, action, target, value, at }) {
    const session = this.#sessions.get(sessionId)
    if (!session || session.status !== 'active') {
      throw new HostRejected('no-active-session', `会话不可用：${sessionId}`)
    }
    if (!session.actions.has(action)) {
      throw new HostRejected(
        'action-not-permitted',
        `会话 ${sessionId} 未授予动作 ${action}（不得越权扩大维护范围）`,
        { granted: [...session.actions], requested: action },
      )
    }
    if (action === 'replace-setting') {
      if (!target || !(target in this.#settings)) {
        throw new HostRejected('unknown-setting', `受保护设置不存在：${target}`)
      }
      return { kind: 'pending', machine: this.#id, sessionId, action, target, value, at }
    }
    if (action === 'read') {
      return {
        kind: 'confirmed',
        machine: this.#id,
        sessionId,
        action,
        at,
        observed: { revision: this.#revision, ...(target ? { [target]: this.#settings[target] } : {}) },
      }
    }
    throw new HostRejected('unsupported-action', `主机不支持动作：${action}`)
  }

  // 执行端回执落地。unknown 表示执行端自己也给不出确定结论，必须核验，不得当成成功。
  settle(pending, { outcome, at, revisionBump = true }) {
    if (outcome === 'confirmed') {
      if (pending.action === 'replace-setting') {
        this.#settings[pending.target] = pending.value
        if (revisionBump) this.#revision += 1
        this.#revisionLog.push({ at, target: pending.target, value: pending.value, revision: this.#revision })
      }
      return { ...pending, kind: 'confirmed', at, value: pending.value, revision: this.#revision }
    }
    if (outcome === 'unknown') {
      return { ...pending, kind: 'unknown', at, note: '执行端无法确认结果，等待配置核验' }
    }
    if (outcome === 'rejected') {
      return { ...pending, kind: 'rejected', at }
    }
    throw new TypeError(`未知执行结果：${outcome}`)
  }

  revokeSession(sessionId, at) {
    const session = this.#sessions.get(sessionId)
    if (!session) throw new HostRejected('unknown-session', `未知会话：${sessionId}`)
    session.status = 'revoked'
    return { id: sessionId, machine: this.#id, identity: session.identity, status: 'revoked', at }
  }

  // rights 观察源：主机自己看到的会话状态；unknown 表示撤回尚未被主机确认。
  rightsView(sessionId, observed) {
    const session = this.#sessions.get(sessionId)
    if (!session) return { sessionId, machine: this.#id, status: 'unknown' }
    return { sessionId, machine: this.#id, identity: session.identity, status: observed ?? session.status }
  }

  observe({ feature, setting, at }) {
    const observation = { machine: this.#id, revision: this.#revision, at }
    if (feature) observation.features = { [feature]: this.featureStatus(feature) }
    if (setting) observation.settings = { [setting]: this.#settings[setting] }
    return observation
  }
}
