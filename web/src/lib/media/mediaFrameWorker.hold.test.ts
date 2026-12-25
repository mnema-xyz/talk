import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { requireValue } from '../../test-fixtures.fixture'

// Chromium itself holds a transformer only weakly until it is attached to its line (see mediaFrameWorker.ts), so what
// this worker does with the reference decides whether the line ever starts. Tested with the real garbage collector.
setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

interface Scope { onrtctransform: ((event: { transformer: unknown }) => void) | null, postMessage(): void }
let scope: Scope

beforeEach(async () => {
  vi.resetModules()
  scope = { onrtctransform: null, postMessage() {} }
  vi.stubGlobal('self', scope)
  await import('./mediaFrameWorker')
})
afterEach(() => { vi.unstubAllGlobals() })

/** Hands the worker a new line, as the browser does, and keeps nothing of it but a weak reference, a way to bring a frame and what the worker says. */
function newLine(direction: 'send' | 'recv') {
  let bring = (_frame: { data: ArrayBuffer }) => {}
  const said: unknown[] = []
  const transformer = {
    readable: new ReadableStream<{ data: ArrayBuffer }>({ start(controller) { bring = frame => controller.enqueue(frame) } }),
    writable: new WritableStream(),
    options: { port: { onmessage: null, postMessage: (data: unknown) => said.push(data) }, direction, channelId: 'channel', senderId: 'alice', source: 0 },
  }
  requireValue(scope.onrtctransform)({ transformer })
  return { line: new WeakRef(transformer), said, frame: () => bring({ data: new ArrayBuffer(3) }) }
}

/** A weak reference keeps its target until the running task is over. */
async function collect() {
  await new Promise(resolve => { setTimeout(resolve, 0) })
  collectGarbage()
}

it.each(['send', 'recv'] as const)('keeps a %s line that has not carried a frame yet through a garbage collection', async (direction) => {
  const { line } = newLine(direction)
  await collect()
  await collect()
  expect(line.deref()).toBeDefined()
})

it('keeps nothing of a line that works, however many connections a long call builds', async () => {
  const lines = Array.from({ length: 20 }, () => newLine('recv'))
  for (const { frame } of lines) frame()
  await collect()
  await collect()
  expect(lines.filter(({ line }) => line.deref())).toHaveLength(0)
})

it('says once that a line has carried a frame, also one it cannot open', async () => {
  const { said, frame } = newLine('recv')
  expect(said).toEqual([])
  frame()
  frame()
  await new Promise(resolve => { setTimeout(resolve, 0) })
  expect(said).toEqual([{ type: 'carried' }])
})
