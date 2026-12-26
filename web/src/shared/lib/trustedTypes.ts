/**
 * Trusted Types: the browser refuses a plain string at an HTML or script-URL
 * sink (innerHTML, new Worker, serviceWorker.register, ...) and takes only a
 * value made by a policy the Content-Security-Policy names
 * (httpx.SPAContentSecurityPolicy: `require-trusted-types-for 'script'` and
 * `trusted-types`). Every policy of the app is created through this module.
 *
 * A browser without the API gets `null` and the callers pass their plain
 * strings on, exactly as before. The same happens when the page's policy does
 * not allow the name (a host with another policy), so creating a policy can
 * never stop the app from loading.
 */

/** What a policy may produce; a rule left out makes that kind of sink unreachable through the policy. */
export interface TrustedTypeRules<Args extends unknown[]> {
  createHTML?: (input: string, ...args: Args) => string
  createScriptURL?: (input: string, ...args: Args) => string
}

/** A created policy. Its values are opaque objects that stringify to the checked text. */
export interface TrustedTypePolicy<Args extends unknown[]> {
  createHTML(input: string, ...args: Args): unknown
  createScriptURL(input: string, ...args: Args): unknown
}

interface TrustedTypePolicyFactory {
  createPolicy<Args extends unknown[]>(name: string, rules: TrustedTypeRules<Args>): TrustedTypePolicy<Args>
}

export function createTrustedTypePolicy<Args extends unknown[] = []>(name: string, rules: TrustedTypeRules<Args>): TrustedTypePolicy<Args> | null {
  const factory = (globalThis as { trustedTypes?: TrustedTypePolicyFactory }).trustedTypes
  if (!factory) return null
  try {
    return factory.createPolicy(name, rules)
  } catch (error) {
    console.warn(`Trusted Types policy ${name} not created:`, error)
    return null
  }
}

// Where the build puts the worker scripts (vite.config.ts, build.assetsDir).
// The dev server has no build and serves them from their source path.
const OWN_SCRIPT_PREFIXES = import.meta.env.DEV ? [__ASSETS_PREFIX__, '/src/'] : [__ASSETS_PREFIX__]
const SERVICE_WORKER = '/sw.js'

/** Time limit for fetching an own-origin worker script and reading its bytes. */
export const WORKER_FETCH_TIMEOUT_MS = 10_000

const JAVASCRIPT_TYPES = new Set([
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/x-javascript',
  'text/ecmascript',
  'application/ecmascript',
])

// The single worker blob this module itself created from bytes it fetched from
// an own-origin asset under OWN_SCRIPT_PREFIXES. No caller can register an
// address; replacing or dropping it revokes and forgets the previous blob.
let keptWorkerBlob: string | null = null
let blobGeneration = 0

function sameSchemeAndHost(a: URL, b: { protocol: string, host: string }): boolean {
  return a.protocol === b.protocol && a.host === b.host
}

// Scheme and host, not `origin`: under the desktop client's custom scheme every
// origin reads "null", which a data: address would match. The path is checked
// after the URL parser resolved it, so `/assets/../api/x` counts as `/api/x`.
function ownAssetUrl(input: string): URL | null {
  let url: URL
  try {
    url = new URL(input, window.location.href)
  } catch {
    return null
  }
  if (!sameSchemeAndHost(url, window.location)) return null
  if (!OWN_SCRIPT_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) return null
  return url
}

function isJavaScriptContentType(header: string | null): boolean {
  if (!header) return false
  const semi = header.indexOf(';')
  const essence = (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase()
  return JAVASCRIPT_TYPES.has(essence)
}

function isExpectedScriptResponse(res: Response, expected: URL): boolean {
  if (res.status !== 200 || res.redirected) return false
  if (res.type === 'opaque' || res.type === 'opaqueredirect') return false
  if (!isJavaScriptContentType(res.headers.get('content-type'))) return false
  if (!res.url) return true
  try {
    const actual = new URL(res.url, window.location.href)
    return sameSchemeAndHost(actual, expected) && actual.href === expected.href
  } catch {
    return false
  }
}

function readBytesWithin(res: Response, signal: AbortSignal): Promise<ArrayBuffer> {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    res.arrayBuffer().then(
      bytes => { signal.removeEventListener('abort', onAbort); resolve(bytes) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

function replaceKeptWorkerBlob(next: string | null): void {
  const prev = keptWorkerBlob
  keptWorkerBlob = next
  if (prev !== null && prev !== next) URL.revokeObjectURL(prev)
}

/**
 * Fetches one of the app's own built worker scripts (same origin, no redirect,
 * status 200, JavaScript content type, bounded by a timeout) and keeps its
 * bytes as the single `blob:` URL this policy accepts. Replacing an earlier
 * copy revokes and forgets the previous blob. Returns null on any refusal or
 * error.
 */
export async function keepOwnWorkerScript(assetUrl: string): Promise<string | null> {
  const expected = ownAssetUrl(assetUrl)
  if (!expected) return null
  const gen = ++blobGeneration
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), WORKER_FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(expected.href, {
      redirect: 'error',
      credentials: 'same-origin',
      signal: controller.signal,
    })
    if (controller.signal.aborted || !isExpectedScriptResponse(res, expected)) return null
    const bytes = await readBytesWithin(res, controller.signal)
    if (bytes.byteLength === 0 || gen !== blobGeneration) return null
    const url = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }))
    replaceKeptWorkerBlob(url)
    return url
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Revokes and forgets the kept worker blob. When `used` is given, only that
 * exact blob is dropped; omitting it drops any kept blob and cancels in-flight
 * fetches.
 */
export function forgetOwnWorkerBlob(used?: string): void {
  if (used !== undefined && keptWorkerBlob !== used) return
  blobGeneration++
  replaceKeptWorkerBlob(null)
}

function ownScript(input: string): string {
  if (keptWorkerBlob !== null && input === keptWorkerBlob) return keptWorkerBlob
  const url = new URL(input, window.location.href)
  if (!sameSchemeAndHost(url, window.location)) {
    throw new TypeError(`Refused to load a script from another origin: ${url.protocol}//${url.host}`)
  }
  if (url.pathname !== SERVICE_WORKER && !OWN_SCRIPT_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) {
    throw new TypeError(`Refused to load a script that is not one of the app's own: ${url.pathname}`)
  }
  return url.href
}

const scriptUrls = createTrustedTypePolicy('mnema-script-url', { createScriptURL: ownScript })

// Created here, when the app starts, and not in the picker's lazily loaded
// chunk: `trusted-types` refuses a second policy of a name, so a name that is
// still free could be taken by any script on the page, with rules of its own.
const pickerTemplates = createTrustedTypePolicy('mnema-emoji-picker', { createHTML: html => html })

/**
 * The address of one of the app's own worker scripts, for `new Worker` and
 * `serviceWorker.register`: `/sw.js`, a file the build wrote under its asset
 * prefix, or the one blob of the frame worker this page kept from that file.
 * Another origin, every other blob and every other path (the API, uploads)
 * are refused. The DOM types do not know Trusted Types yet, so the value is
 * typed as the string it stands for.
 */
export function ownScriptUrl(url: string): string {
  return scriptUrls ? scriptUrls.createScriptURL(url) as string : url
}

/**
 * One of emoji-picker-element's own static templates, for the innerHTML of
 * its template engine. Called only by the patched picker
 * (web/scripts/emojiPickerCsp.ts); it passes text through, so nothing else may
 * use it.
 */
export function emojiPickerTemplate(html: string): string {
  return pickerTemplates ? pickerTemplates.createHTML(html) as string : html
}
