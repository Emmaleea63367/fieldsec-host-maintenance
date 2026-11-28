// 启动本地维护代理演练服务：node tools/serve.mjs [observations.json]
// 仅绑定回环地址；启动后输出 base URL，可用 curl 投递合成管理员请求。
import { pathToFileURL } from 'node:url'
import { readFeed, sampleUrl } from './read-feed.mjs'
import { buildAgent, requestOf } from './scenario.mjs'
import { createAgentServer } from '../lib/server.mjs'

const feedUrl = process.argv[2] ? pathToFileURL(process.argv[2]) : sampleUrl
const feed = await readFeed(feedUrl)
const env = buildAgent(feed)
const { agent } = env

// 默认把三份合成申请预载为可查看状态，但不自动执行，便于逐个人工投递。
const listening = await createAgentServer(agent, { bind: '127.0.0.1', port: Number(process.env.PORT ?? 8791) })
const base = `http://${listening.address.address}:${listening.address.port}`
process.stdout.write(JSON.stringify({
  service: 'local-maintenance-agent-drill',
  base,
  routes: [
    'GET /health', 'GET /review-desk', 'GET /jobs/:requestId',
    'POST /requests {request}', 'POST /sessions/reconcile {requestId}',
    'POST /pump {requestId}', 'POST /receipts {requestId,action,receipt}',
    'POST /witness-results {requestId,action,ok}', 'POST /observations {requestId,action,observation}',
    'POST /rights {requestId,observation}', 'POST /revocations {requestId}',
    'POST /evidence/recover {requestId}', 'POST /reapply {requestId,reapply}',
    'POST /closeouts {requestId}',
  ],
  sampleRequests: Object.keys(feed.requests).map(id => requestOf(feed, id)),
}) + '\n')

const shutdown = async () => {
  await listening.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
