/**
 * Lot G — G3 (TR-13, trace audit): THE EVENTS OF THE RUN THIS WINDOW DRIVES,
 * kept as they arrive.
 *
 * Lot C — C7 stopped the watching view from reading the whole run every 5 s.
 * The window's OWN run still read it whole at its end (awaited before the turn
 * could settle) and at every approval: 14.8 MB per read at the end of a
 * 2,669-event run. The events were already here -- the run's first read (Lot G
 * — G1, TR-01) and then its stream delivered every one of them -- so those
 * reads now ask only for what came after this ledger.
 *
 * Two things make the ledger hold what a read of the whole run would have
 * answered, event for event:
 *  - the stream can deliver events before the first read has landed (it starts
 *    after the durable head, the read starts at seq 1): an event above the hole
 *    waits here, bounded, until the events below it arrive;
 *  - the server's `/events` answer passes every event's text through its
 *    redaction (`sanitizeCodevalancheAgentApiResponse` ->
 *    `redactCodevalancheAgentApiText`, codevalancheAgentApiTextRedaction.ts),
 *    and the run's stream sends events as stored. A streamed event gets the same
 *    pass here before it is kept (the same function, pinned by
 *    tests/codevalanche-studio-run-end-reads-after-cursor.test.mts), so the
 *    projection built from the ledger is the one the whole read built.
 */

/**
 * The server's `/events` text pass, applied to one streamed event: the same
 * function (Lot G — G3, TR-13e: one source). The unified-diff bytes the server
 * restores afterwards live in the run STATE, which always comes from a read,
 * never in an event.
 */
export { redactCodevalancheAgentApiStructure as redactCodevalancheAgentStudioStreamedEvent } from "./codevalancheAgentApiTextRedaction.ts"
