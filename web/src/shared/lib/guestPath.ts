// Guest link addresses: /j/{code}. The code is 1 to 64 URL-safe characters
// (the server issues 8-char codes from its alphabet). Never log or store the
// code outside the active page flow.
const GUEST_PREFIX = /^\/j(?:\/|$)/
const GUEST_CODE = /^\/j\/([A-Za-z0-9_-]{1,64})\/?$/

/** True when pathname belongs to the standalone guest page (/j or /j/...). */
export function isGuestPath(pathname: string): boolean {
  return GUEST_PREFIX.test(pathname)
}

/** Extracts the link code from /j/{code}, or '' when missing or malformed. */
export function guestCodeFromPath(pathname: string): string {
  return GUEST_CODE.exec(pathname)?.[1] ?? ''
}
