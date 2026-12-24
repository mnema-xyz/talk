// The way in to the server: hands everything on, and puts the test script (page.ts) in front of the app's own, for every
// browser alike. Safari's driver cannot add a script to a page before the page's own ones run.
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import { installAuto, installDevices, installProbe, labPage, plainPage, type Look } from './page.ts'

export interface Reading extends Partial<Look> { who: string | null, t: number, notes: string[] }

const SCRIPT = `;(${installDevices.toString()})();(${installProbe.toString()})();(${installAuto.toString()})();`
const PLAIN = `localStorage.setItem('__who', new URL(location.href).searchParams.get('who') ?? '');void (${plainPage.toString()})();`

async function bodyOf(message: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const part of message) parts.push(part as Buffer)
  return Buffer.concat(parts)
}

export function openGate(port: number, target: number, onReading: (reading: Reading) => void, onFacts: (facts: Record<string, unknown>) => void): Server {
  const own = async (path: string, message: IncomingMessage, answer: ServerResponse): Promise<boolean> => {
    const send = (type: string, body: string) => { answer.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(body) }
    if (path === '/__probe.js') send('text/javascript', SCRIPT)
    else if (path === '/__lab.js') send('text/javascript', `void (${labPage.toString()})().catch(error => fetch('/__facts', { method: 'POST', body: JSON.stringify({ who: 'lab hidden', broke: String(error) }) }));`)
    else if (path === '/__lab') send('text/html', '<!doctype html><title>lab</title><p>lab</p><body><script src="/__lab.js"></script>')
    else if (path === '/__plain.js') send('text/javascript', PLAIN)
    else if (path === '/__plain') send('text/html', '<!doctype html><title>plain</title><p>plain page</p><script src="/__plain.js"></script>')
    else if (path === '/__look') { onReading(JSON.parse(String(await bodyOf(message))) as Reading); send('text/plain', '') }
    else if (path === '/__facts') { onFacts(JSON.parse(String(await bodyOf(message))) as Record<string, unknown>); send('text/plain', '') }
    else return false
    return true
  }
  const forward = (message: IncomingMessage, answer: ServerResponse) => {
    const headers: IncomingHttpHeaders = { ...message.headers }
    const page = message.method === 'GET' && (headers.accept ?? '').includes('text/html')
    // A page has to come whole and readable, so that the script can be put in.
    if (page) for (const name of ['accept-encoding', 'if-none-match', 'if-modified-since']) delete headers[name]
    const onward = request({ host: '127.0.0.1', port: target, method: message.method, path: message.url, headers }, (reply) => {
      if (!page || !(reply.headers['content-type'] ?? '').includes('text/html')) {
        answer.writeHead(reply.statusCode ?? 502, reply.headers)
        reply.pipe(answer)
        return
      }
      void bodyOf(reply).then((body) => {
        const text = String(body).replace(/<head[^>]*>/, head => `${head}<script src="/__probe.js"></script>`)
        const { etag: _etag, 'content-length': _length, ...rest } = reply.headers
        answer.writeHead(reply.statusCode ?? 502, { ...rest, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) }).end(text)
      })
    })
    onward.on('error', () => { if (!answer.headersSent) answer.writeHead(502); answer.end() })
    message.pipe(onward)
  }
  const gate = createServer((message, answer) => {
    void own((message.url ?? '/').split('?')[0] as string, message, answer).then((done) => { if (!done) forward(message, answer) }, () => { answer.writeHead(400).end() })
  })
  gate.on('upgrade', (message, socket, head) => {
    const onward = connect(target, '127.0.0.1', () => {
      const lines = [`${message.method} ${message.url} HTTP/1.1`]
      for (let i = 0; i < message.rawHeaders.length; i += 2) lines.push(`${message.rawHeaders[i]}: ${message.rawHeaders[i + 1]}`)
      onward.write(`${lines.join('\r\n')}\r\n\r\n`)
      onward.write(head)
      onward.pipe(socket).pipe(onward)
    })
    onward.on('error', () => socket.destroy())
    socket.on('error', () => onward.destroy())
    onward.on('close', () => socket.destroy())
    socket.on('close', () => onward.destroy())
  })
  return gate.listen(port, '127.0.0.1')
}
