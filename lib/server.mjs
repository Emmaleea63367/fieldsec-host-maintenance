// 本地维护代理的 HTTP 外壳：只监听 127.0.0.1，仅用于本机演练，不面向网络暴露。
// 所有处置都委托给 MaintenanceAgent；接口只做 JSON 编解码与错误映射。
import { createServer } from 'node:http'
import { AgentError } from './agent.mjs'
import { WitnessError } from './witness.mjs'
import { HostRejected } from './host.mjs'

function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', chunk => {
      raw += chunk
      if (raw.length > 1_000_000) {
        reject(new Error('请求体超过演练上限 1MB'))
        req.destroy()
      }
    })
    req.on('end', () => {
      try {
        resolve(raw === '' ? {} : JSON.parse(raw))
      } catch (error) {
        reject(new Error(`JSON 无法解析：${error.message}`))
      }
    })
    req.on('error', reject)
  })
}

export function createAgentServer(agent, { bind = '127.0.0.1', port = 0 } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${bind}`)
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { ok: true, fault: agent.fault })
      }
      if (req.method === 'GET' && url.pathname === '/review-desk') {
        return send(res, 200, agent.reviewDesk())
      }
      if (req.method === 'GET' && url.pathname.startsWith('/jobs/')) {
        const requestId = decodeURIComponent(url.pathname.split('/').at(-1))
        const job = agent.getJob(requestId)
        if (!job) return send(res, 404, { error: 'unknown-request', requestId })
        return send(res, 200, job)
      }
      const body = await readJson(req)
      const when = body.at
      const route = `${req.method} ${url.pathname}`
      switch (route) {
        case 'POST /requests':
          return send(res, 202, agent.admit(body.request))
        case 'POST /sessions/reconcile':
          return send(res, 200, agent.reconcileSession(body.requestId, { at: when }))
        case 'POST /pump':
          return send(res, 200, agent.pump(body.requestId))
        case 'POST /receipts':
          return send(res, 200, agent.deliverReceipt(body.requestId, body.action, body.receipt, { at: when }))
        case 'POST /witness-results':
          return send(res, 200, agent.deliverWitnessResult(
            body.requestId, body.action, body.ok, { at: when, errorCode: body.errorCode },
          ))
        case 'POST /observations':
          return send(res, 200, agent.deliverObserve(body.requestId, body.action, body.observation, { at: when }))
        case 'POST /rights':
          return send(res, 200, agent.deliverRights(body.requestId, body.observation, { at: when }))
        case 'POST /revocations':
          return send(res, 200, agent.revokeApproval(body.requestId, { at: when }))
        case 'POST /evidence/recover':
          return send(res, 200, agent.recoverEvidence({ at: when }))
        case 'POST /reapply':
          return send(res, 200, agent.reapply(body.requestId, body.reapply ?? {}))
        case 'POST /closeouts':
          return send(res, 200, agent.closeout(body.requestId, { at: when }))
        default:
          return send(res, 404, { error: 'no-such-route', route })
      }
    } catch (error) {
      const code = error instanceof AgentError ? 409
        : error instanceof WitnessError ? 507
          : error instanceof HostRejected ? 409
            : 400
      return send(res, code, { error: error.code ?? 'bad-request', message: error.message })
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, bind, () => resolve({
      server,
      address: server.address(),
      async close() {
        await new Promise(done => server.close(done))
      },
    }))
  })
}
