// The architecture page must not credit the server with a check it does not make
// (H-L2-01): it orders the commits and says whose turn it is, the members check what is in them.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const root = join(import.meta.dirname, '..', '..')

it('doc/architecture.md: the server does not look into a commit, the members do', () => {
  const text = readFileSync(join(root, 'doc/architecture.md'), 'utf8').replace(/\s+/g, ' ')
  expect(text).not.toContain('The server validates who may commit')
  expect(text).toContain('does not look into the commits: what one really does only the members check')
})
