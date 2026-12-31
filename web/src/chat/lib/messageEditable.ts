import type { Message } from '../../types/domain'

/** A poll and a "Who's in?" stand on their question: others answered it, so the server lets nobody change it. */
export function hasFixedText(msg: Pick<Message, 'poll' | 'round'>): boolean {
  return !!msg.poll || !!msg.round
}
