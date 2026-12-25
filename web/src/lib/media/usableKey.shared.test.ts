// The server takes a key package only with keys that all members can use. It has the rule of usableKey.ts in Go
// (internal/ws/groupline/usablekey.go), whose tests write these examples and are held to them as well.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isUsableKey, isUsableSignatureKey } from './usableKey'

interface Example { what: string; key: string; encryption: boolean; signature: boolean }

const file = join(import.meta.dirname, '..', '..', '..', '..', 'internal/ws/groupline/testdata/keys.json')
const examples = JSON.parse(readFileSync(file, 'utf8')) as Example[]

describe('the rule for keys that the server has too', () => {
  it.each(examples)('says the same of $what ($key)', ({ key, encryption, signature }) => {
    const bytes = Uint8Array.from(Buffer.from(key, 'hex'))
    expect({ encryption: isUsableKey(bytes), signature: isUsableSignatureKey(bytes) }).toEqual({ encryption, signature })
  })

  it('has examples for every answer', () => {
    expect(new Set(examples.map(({ encryption, signature }) => `${encryption} ${signature}`)).size).toBe(4)
  })
})
