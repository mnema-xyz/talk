/**
 * Whether this browser is WebKit: Safari, every browser on iOS, the desktop app's window on a Mac. Chrome and its
 * relatives say AppleWebKit too, and have said version 537 ever since they went their own way.
 */
export function isWebKit(userAgent: string): boolean {
  return /AppleWebKit\/(?!537\.)/.test(userAgent)
}
