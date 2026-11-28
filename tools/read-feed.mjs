import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

export const sampleUrl = new URL('../fixtures/observations.json', import.meta.url)

export async function readFeed(location = sampleUrl) {
  const data = JSON.parse(await readFile(location, 'utf8'))
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new TypeError('观测资料必须是 JSON 对象')
  }
  return data
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const data = await readFeed(process.argv[2] || sampleUrl)
    const counts = Object.fromEntries(Object.entries(data).map(([key, value]) => [
      key, Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 1,
    ]))
    process.stdout.write(JSON.stringify(counts) + '\n')
  } catch (error) {
    process.stderr.write(`无法读取观测资料：${error.message}\n`)
    process.exitCode = 1
  }
}
