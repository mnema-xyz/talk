// Serves the page and writes down what it reports. node server.mjs <out> [port]
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

const [out = 'out', port = '8090'] = process.argv.slice(2)
mkdirSync(out, { recursive: true })
const file = (name) => readFileSync(join(import.meta.dirname, name))
createServer(async (question, answer) => {
  const path = question.url.split('?')[0]
  if (path === '/say') {
    let body = ''
    for await (const part of question) body += part
    appendFileSync(join(out, 'pages.jsonl'), `${JSON.stringify({ t: Date.now(), ...JSON.parse(body) })}\n`)
    return answer.writeHead(204).end()
  }
  const [name, type] = path === '/page.js' ? ['page.js', 'text/javascript'] : ['page.html', 'text/html; charset=utf-8']
  if (path !== '/phone' && path !== '/page.js') return answer.writeHead(path === '/' ? 200 : 404).end()
  appendFileSync(join(out, 'pages.jsonl'), `${JSON.stringify({ t: Date.now(), kind: 'request', path: question.url, agent: question.headers['user-agent'] })}\n`)
  answer.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(file(name))
}).listen(Number(port), '127.0.0.1', () => console.log(`page on ${port}`))
