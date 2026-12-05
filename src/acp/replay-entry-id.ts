/**
 * The retained history entry a replayed chunk belongs to, attached by the
 * load replay to each chunk update it emits. It travels as a symbol-keyed
 * property: JSON serialization drops symbol keys, so the v1 wire stays
 * byte-identical, and only the v2 chain reads it — to deliver one message per
 * retained entry instead of one per chunk.
 */
export const replayEntryId = Symbol('pi-acp.replayEntryId')

/**
 * Marks any session update emitted by history replay (chunks, tool calls,
 * replayed display terminals). Like {@link replayEntryId}, JSON drops symbol
 * keys so the v1 wire is unaffected; the v2 chain uses it to distinguish
 * replayed history from live updates that must be buffered until after
 * `replay_complete`.
 */
export const replayUpdate = Symbol('pi-acp.replayUpdate')

/**
 * Identifies the monotonic {@link PiAcpSession} instance that emitted a live
 * session update. Like {@link replayEntryId}, JSON drops symbol keys so the
 * v1 wire is unaffected; the v2 chain drops updates whose source session
 * predates the current replay's restored session instead of buffering them
 * across a replacement session's replay window or post-replay flush.
 */
export const sessionSourceSeq = Symbol('pi-acp.sessionSourceSeq')
