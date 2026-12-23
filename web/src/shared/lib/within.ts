/**
 * The promise's value, or `otherwise` when it has not settled after `ms`: a browser, a device or a server that never
 * answers must not hold back for ever what comes after it. The promise itself goes on; a late value is for the caller
 * to use or to drop.
 */
export function within<T, F>(promise: Promise<T>, ms: number, otherwise: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<F>(resolve => { timer = setTimeout(() => resolve(otherwise), ms) })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}
