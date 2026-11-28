// 演练日志：分级收集，落盘由演练脚本决定；代理本身不依赖控制台。
export function createLogger() {
  const lines = []
  return {
    lines,
    log(level, event, fields = {}) {
      const entry = { level, event, ...fields }
      lines.push(entry)
      return entry
    },
    info(event, fields) { return this.log('info', event, fields) },
    warn(event, fields) { return this.log('warn', event, fields) },
    error(event, fields) { return this.log('error', event, fields) },
  }
}
