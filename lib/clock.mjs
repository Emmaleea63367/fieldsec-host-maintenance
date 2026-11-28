// 演练时钟与调度器：与机器墙钟无关，全部由演练脚本显式推进，保证事件顺序可复现。

export class ManualClock {
  #now = 0

  constructor(start = 0) {
    this.#now = start
  }

  now() {
    return this.#now
  }

  set(t) {
    if (!Number.isFinite(t) || t < this.#now) {
      throw new RangeError('演练时钟只能向前推进')
    }
    this.#now = t
  }
}

export class ManualScheduler {
  #clock
  #jobs = new Map()
  #seq = 0

  constructor(clock) {
    this.#clock = clock
  }

  // 在指定演练时刻投递一个事件（执行端回执、见证落盘结果、核验观察、审批撤销等）。
  scheduleAt(at, fn, label = '') {
    const id = ++this.#seq
    this.#jobs.set(id, { id, at, fn, label })
    return id
  }

  scheduleIn(delay, fn, label = '') {
    return this.scheduleAt(this.#clock.now() + delay, fn, label)
  }

  cancel(id) {
    return this.#jobs.delete(id)
  }

  pending() {
    return [...this.#jobs.values()]
      .sort((a, b) => (a.at - b.at) || a.id - b.id)
      .map(({ id, at, label }) => ({ id, at, label }))
  }

  // 推进到目标时刻并依次触发到期作业；同一时刻按登记顺序投递，避免乱序。
  advanceTo(t) {
    this.#clock.set(t)
    let guard = 0
    for (;;) {
      const due = [...this.#jobs.values()]
        .filter(job => job.at <= this.#clock.now())
        .sort((a, b) => (a.at - b.at) || a.id - b.id)
      if (due.length === 0) return
      // 先取出再执行，作业内部新登记的同刻作业下一轮再处理，防止自循环。
      for (const job of due) {
        this.#jobs.delete(job.id)
        job.fn(this.#clock.now())
        if (++guard > 10_000) throw new Error('调度循环异常终止')
      }
    }
  }
}
