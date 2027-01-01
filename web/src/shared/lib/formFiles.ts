import { platform } from './platform'

/** The forms that are on their way. */
const sending = new Set<FormData>()

function wrapFiles(form: FormData): FormData {
  const wrapped = new FormData()
  for (const [name, value] of form) {
    // WebKit bug 319985: Safari 26.5.2 to 27.2 can send a file from disk empty; a new File around it is read another way. No bytes are copied.
    wrapped.append(name, typeof value === 'string' ? value : new File([value], value.name, { type: value.type, lastModified: value.lastModified }))
  }
  return wrapped
}

/**
 * Sends a form with a new File around each of its files; every try wraps again. Only this form knows the new files, so it
 * is held until the answer: where a request is paused first (our browser tests), WebKit sends a collected file empty.
 */
export async function sendForm<T>(form: FormData, send: (form: FormData) => Promise<T>): Promise<T> {
  // The desktop app on macOS takes a file by its path and gets nothing for a wrapped one; Safari's fault is not on that way.
  if (platform.isTrustedDesktop()) return send(form)
  const wrapped = wrapFiles(form)
  sending.add(wrapped)
  try {
    return await send(wrapped)
  } finally {
    sending.delete(wrapped)
  }
}
