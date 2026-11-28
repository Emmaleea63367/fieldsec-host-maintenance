import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'

test("同机两个申请指向同一设置，见证和配置来自不同记录", async () => {
  const input = await readFeed()
  assert.equal(input.settingTarget.a1, input.settingTarget.a2)
  assert.ok(input.requests.a1[3]['replace-setting'] + input.requests.a2[3]['replace-setting'] > input.quota)
  assert.ok(input.records.some(row => row[1] === 'record' && row.at(-1) === 'write-failed'))
  assert.ok(input.records.some(row => row[1] === 'observe' && row[3] > input.requests.a1[2]))
  const rights = input.records.filter(row => row[1] === 'rights')
  assert.deepEqual(rights.map(row => row.at(-1)), ['unknown', 'revoked'])
  assert.ok(rights.every(row => input.sessions.some(session => session[0] === row[4] && session[1] === row[3] && session[2] === row[2])))
  assert.equal(input.sessions.filter(row => row[2] === rights[0][2]).length, 2)
})
