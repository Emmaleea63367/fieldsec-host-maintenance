// 远程审查批准：按设备、修订、动作和失效时刻限定。
// 核心规则——批准过的“查看”不能自动升级成“改动”，改动必须命中单独的改动类许可。

export const MUTATION_ACTIONS = new Set(['replace-setting'])

export class ApprovalRegistry {
  #approvals = new Map() // requestId -> 原始批准
  #revoked = new Set()
  #clock

  constructor(clock, reviews = []) {
    this.#clock = clock
    for (const [requestId, actions, expiresAt] of reviews) {
      this.ingest(requestId, actions, expiresAt)
    }
  }

  ingest(requestId, actions, expiresAt) {
    this.#approvals.set(requestId, {
      requestId,
      actions: new Set(actions),
      expiresAt,
    })
  }

  revoke(requestId, at) {
    if (!this.#approvals.has(requestId)) return false
    this.#revoked.add(requestId)
    return true
  }

  isRevoked(requestId) {
    return this.#revoked.has(requestId)
  }

  // 返回有效许可，或说明拒绝原因。
  permit({ requestId, machine, revision, action, at }) {
    const approval = this.#approvals.get(requestId)
    if (!approval) {
      return { ok: false, reason: 'no-approval' }
    }
    if (this.#revoked.has(requestId)) {
      return { ok: false, reason: 'approval-revoked' }
    }
    if (at > approval.expiresAt) {
      return { ok: false, reason: 'approval-expired', expiresAt: approval.expiresAt }
    }
    if (!approval.actions.has(action)) {
      // 查看许可不覆盖改动：布展人员不能借只读批准获得维护权限。
      const reason = MUTATION_ACTIONS.has(action) ? 'mutation-requires-change-permit' : 'action-not-approved'
      return { ok: false, reason, approved: [...approval.actions] }
    }
    return {
      ok: true,
      permit: { requestId, machine, revision, action, scope: approval.actions, expiresAt: approval.expiresAt },
    }
  }

  view() {
    return [...this.#approvals.values()].map(a => ({
      requestId: a.requestId,
      actions: [...a.actions],
      expiresAt: a.expiresAt,
      revoked: this.#revoked.has(a.requestId),
    }))
  }
}
