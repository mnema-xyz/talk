// The round of a message comes from the generated types. The body of the create
// route does not yet: the API reference gets the routes of "Who's in?" together
// with the feature flag, and this type goes away then.
export type { ChatRound } from '../../types/rest'

/** The body of POST /api/channels/{id}/rounds (internal/round, CreateRequest). */
export interface RoundCreateRequest {
  text: string
  /** Between now and 7 days ahead, by the server's clock. */
  start_time: string
  /** How many besides the member who asks make it enough. */
  needed: number
  /** A Talk the member may join. */
  talk_id?: string
}
