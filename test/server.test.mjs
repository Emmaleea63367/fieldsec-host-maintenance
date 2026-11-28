import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'
import { buildAgent, requestOf } from '../tools/scenario.mjs'
import { createAgentServer } from '../lib/server.mjs'

async function jsonRpc(base, method, path, body) {
  const res = await fetch(new URL(path, base), {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const payload = await res.json()
  return { status: res.status, payload }
}

test('HTTP 代理端到端：准入、越权拒绝、熔断与审查台都可经本机接口驱动', async () => {
  const feed = await readFeed()
  const env = buildAgent(feed)
  const { server, address, close } = await createAgentServer(env.agent)
  const base = `http://127.0.0.1:${address.port}`
  try {
    const health = await jsonRpc(base, 'GET', '/health')
    assert.equal(health.status, 200)
    assert.equal(health.payload.fault, null)

    const admitted = await jsonRpc(base, 'POST', '/requests', { request: requestOf(feed, 'a1') })
    assert.equal(admitted.payload.admitted, true)

    // 未批准的申请被拒（a 合成的越权请求没有对应 review）。
    const denied = await jsonRpc(base, 'POST', '/requests', {
      request: {
        requestId: 'rogue', identity: 'maint-a', machine: 'ctl-a', revision: 8,
        footprints: { 'replace-setting': 1 }, setting: 'feature-locality',
      },
    })
    assert.equal(denied.payload.admitted, false)
    assert.equal(denied.payload.reason, 'no-approval')

    await jsonRpc(base, 'POST', '/sessions/reconcile', { requestId: 'a1', at: 2 })
    const read = await jsonRpc(base, 'POST', '/pump', { requestId: 'a1', at: 3 })
    assert.equal(read.payload.progressed, true)
    const mutation = await jsonRpc(base, 'POST', '/pump', { requestId: 'a1', at: 6 })
    assert.equal(mutation.payload.progressed, true)

    const failed = await jsonRpc(base, 'POST', '/witness-results', {
      requestId: 'a1', action: 'replace-setting', ok: false, at: 7,
    })
    assert.equal(failed.payload.fault, true)
    assert.ok(failed.payload.incident.residual.leftovers.length >= 1)

    const desk = await jsonRpc(base, 'GET', '/review-desk')
    assert.equal(desk.payload.chain.ok, true)
    assert.equal(desk.payload.fault.code, 'write-failed')

    const job = await jsonRpc(base, 'GET', '/jobs/a1')
    assert.equal(job.payload.requestId, 'a1')
    const missing = await jsonRpc(base, 'GET', '/jobs/nope')
    assert.equal(missing.status, 404)
  } finally {
    await close()
  }
})
