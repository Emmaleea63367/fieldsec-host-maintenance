// 见证存储：只追加、哈希链、配额预留。任何处置动作都不提供删除或改写接口。
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'

export class WitnessError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'WitnessError'
    this.code = code
    this.details = details
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  return `{${Object.keys(value).sort()
    .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(',')}}`
}

function digest(prevHash, body) {
  return createHash('sha256').update(prevHash).update(stableStringify(body)).digest('hex')
}

export class WitnessStore {
  #capacity
  #used = 0
  #entries = []
  #failRule = null // 故障注入：{ type, nth } 或 { physical }
  #typeCounts = new Map()
  #physicalCount = 0
  #filePath
  #reservations = new Map() // key: jobId/action -> footprint

  constructor({ capacity, filePath = null, failWritesAt = null, failOn = null } = {}) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new TypeError('见证配额必须是正整数')
    }
    this.#capacity = capacity
    this.#filePath = filePath
    // 兼容旧参数：failWritesAt=N 表示第 N 次物理写入失败。
    this.#failRule = failOn ?? (failWritesAt === null ? null : { physical: failWritesAt })
    this.#physicalCount = 0
  }

  get capacity() {
    return this.#capacity
  }

  // 已承诺（含尚未写完）的见证单位。
  get used() {
    return this.#used
  }

  get available() {
    return this.#capacity - this.#used
  }

  get length() {
    return this.#entries.length
  }

  // 申请时一次性预留整作业的证据空间，防止新维护挤掉已承诺的证据。
  reserve(jobId, action, footprint, at) {
    if (!Number.isInteger(footprint) || footprint <= 0) {
      throw new TypeError('证据占用必须是正整数')
    }
    const key = `${jobId}/${action}`
    if (this.#reservations.has(key)) {
      throw new WitnessError('duplicate-reservation', `重复预留见证空间：${key}`)
    }
    if (this.#used + footprint > this.#capacity) {
      throw new WitnessError(
        'quota-exhausted',
        `见证空间不足：需要 ${footprint}，剩余 ${this.available}`,
        { jobId, action, footprint, available: this.available },
      )
    }
    this.#used += footprint
    this.#reservations.set(key, footprint)
    try {
      return this.#append({ type: 'reserve', at, jobId, action, footprint })
    } catch (error) {
      // 预留本身也要落盘：落盘失败时回滚配额，故障交由调用方熔断。
      if (error instanceof WitnessError && error.code === 'write-failed') {
        this.#used -= footprint
        this.#reservations.delete(key)
      }
      throw error
    }
  }

  release(jobId, action, at, reason = 'closed') {
    const key = `${jobId}/${action}`
    const footprint = this.#reservations.get(key)
    if (footprint === undefined) {
      throw new WitnessError('unknown-reservation', `找不到预留：${key}`)
    }
    this.#used -= footprint
    this.#reservations.delete(key)
    // 释放只归还配额，链上留下释放记录，物理证据一条不删。
    return this.#append({ type: 'release', at, jobId, action, footprint, reason })
  }

  // 追加一条见证。返回带哈希的条目；写入失败抛 WitnessError，调用方必须转入故障流程。
  append(body) {
    return this.#append(body)
  }

  #append(body) {
    this.#physicalCount += 1
    const typeCount = (this.#typeCounts.get(body.type) ?? 0) + 1
    this.#typeCounts.set(body.type, typeCount)
    const rule = this.#failRule
    const shouldFail = rule !== null && (
      (rule.physical !== undefined && this.#physicalCount >= rule.physical)
      || (rule.type !== undefined && body.type === rule.type && typeCount === (rule.nth ?? 1))
    )
    if (shouldFail) {
      // 计数已发生但条目未入链；故障持续到 recover()。
      throw new WitnessError(
        'write-failed',
        `见证写入失败（类型 ${body.type}，第 ${this.#physicalCount} 次落盘）`,
        { seq: this.#entries.length + 1, body },
      )
    }
    const seq = this.#entries.length
    const prevHash = seq === 0 ? 'GENESIS' : this.#entries[seq - 1].hash
    const hash = digest(prevHash, body)
    const entry = { seq, ...body, prevHash, hash }
    this.#entries.push(entry)
    if (this.#filePath) {
      appendFileSync(this.#filePath, `${JSON.stringify(entry)}\n`)
    }
    return entry
  }

  // 故障恢复后重新开放写入；已产生的失败事实不会被抹掉。
  recover() {
    this.#failRule = null
  }

  isFaulted() {
    return this.#failRule !== null
  }

  entries() {
    return this.#entries.map(entry => ({ ...entry }))
  }

  // 仅供演练测试：模拟外部对已落盘证据的篡改，正常流程没有任何调用入口。
  _tamperForDrill(seq, patch) {
    const entry = this.#entries[seq]
    if (!entry) throw new RangeError(`未知条目序号：${seq}`)
    Object.assign(entry, patch)
    return { ...entry }
  }

  // 全链重算，审查台据此发现任何断链或改写。
  verifyChain() {
    let prevHash = 'GENESIS'
    for (const [index, entry] of this.#entries.entries()) {
      if (entry.seq !== index) return { ok: false, reason: 'seq-gap', at: index }
      if (entry.prevHash !== prevHash) return { ok: false, reason: 'prev-hash-mismatch', at: index }
      const { seq: _seq, prevHash: _prev, hash, ...body } = entry
      if (digest(prevHash, body) !== hash) return { ok: false, reason: 'hash-mismatch', at: index }
      prevHash = hash
    }
    return { ok: true, entries: this.#entries.length, head: prevHash }
  }
}
