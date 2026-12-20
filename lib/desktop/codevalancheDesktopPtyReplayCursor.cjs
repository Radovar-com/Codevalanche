/**
 * Codevalanche Desktop - canonical replay cursor for interactive PTY sessions.
 *
 * A terminal that reattaches has exactly two ways to lie to the user, and both
 * of them look like a working terminal:
 *
 *   - it replays bytes the user has already seen (duplication), so a build log
 *     appears to have run twice;
 *   - it replays from wherever its ring happens to start (loss), so the head of
 *     the session vanishes with no marker and the user reads a truncated
 *     transcript as if it were complete.
 *
 * Both were measured on the pre-cursor path: a 1 MiB overflow silently ate the
 * head, and the reattach handler re-rendered the whole scrollback on top of
 * bytes already written. Neither left a trace the renderer could detect.
 *
 * The cure is to stop treating replay as "give me the buffer" and treat it as a
 * position in a monotonic byte stream. This leaf owns that stream:
 *
 *   - `producedBytes` only ever grows. It is the absolute offset just past the
 *     last byte the session has ever emitted, retained or not.
 *   - `retainedFromOffset` is the absolute offset of the oldest byte still
 *     replayable. Eviction advances it; nothing else does.
 *
 * A replay request carries the offset the caller has already rendered, and the
 * answer is one of a small closed set of typed outcomes. The two that serve
 * bytes serve exactly the unseen ones. The two that cannot serve bytes serve
 * NONE - a refusal, not a best-effort blob - because a caller that cannot tell
 * a resume from a restart will silently duplicate a session.
 *
 * The invariant every caller may rely on, and which the tests pin:
 *
 *     requestedFromOffset + missingBytes + byteLength(data) === producedBytes
 *
 * for every outcome that serves bytes. There is no arrangement of eviction,
 * cursor and stream length that satisfies it while losing or duplicating a
 * byte, which is what makes loss arithmetic rather than opinion.
 *
 * CommonJS and dependency-free on purpose - not even a Node builtin - so the
 * Electron main-process host and the renderer share ONE implementation. Two
 * ports of an offset model is exactly how an off-by-one becomes a duplicated
 * screen in production and a green test in CI.
 */

/** The caller's cursor is current: `data` is precisely the unseen tail. */
const CODEVALANCHE_DESKTOP_PTY_REPLAY_EXACT = 'exact';

/**
 * The caller's cursor points at bytes that have been evicted. `data` is
 * everything still retained and `missingBytes` counts what is gone for good.
 * Serving without the count is the silent-truncation bug this replaces.
 */
const CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP = 'gap';

/**
 * The caller claims to have rendered more than the session ever produced - a
 * cursor from another session, another run, or a corrupted store. Refused:
 * serving from a stale cursor is how a replay duplicates a whole screen.
 */
const CODEVALANCHE_DESKTOP_PTY_REPLAY_AHEAD_OF_PRODUCTION = 'ahead_of_production';

/**
 * The cursor falls inside a retained chunk rather than on a boundary this host
 * issued. Slicing there would cut a multi-byte character in half, so it is
 * refused rather than guessed.
 */
const CODEVALANCHE_DESKTOP_PTY_REPLAY_UNALIGNED_CURSOR = 'unaligned_cursor';

/** There is no live session with that id; nothing can be replayed. */
const CODEVALANCHE_DESKTOP_PTY_REPLAY_UNKNOWN_SESSION = 'unknown_session';

const CODEVALANCHE_DESKTOP_PTY_REPLAY_STATUSES = Object.freeze({
  exact: CODEVALANCHE_DESKTOP_PTY_REPLAY_EXACT,
  gap: CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP,
  aheadOfProduction: CODEVALANCHE_DESKTOP_PTY_REPLAY_AHEAD_OF_PRODUCTION,
  unalignedCursor: CODEVALANCHE_DESKTOP_PTY_REPLAY_UNALIGNED_CURSOR,
  unknownSession: CODEVALANCHE_DESKTOP_PTY_REPLAY_UNKNOWN_SESSION,
});

/** Statuses that are allowed to carry bytes. Everything else must serve none. */
const CODEVALANCHE_DESKTOP_PTY_REPLAY_SERVING_STATUSES = Object.freeze([
  CODEVALANCHE_DESKTOP_PTY_REPLAY_EXACT,
  CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP,
]);

const CODEVALANCHE_DESKTOP_PTY_REPLAY_DEFAULT_MAX_RETAINED_BYTES = 1024 * 1024;

/**
 * Measures a chunk in UTF-8 bytes without touching `Buffer`, because this leaf
 * also runs in the renderer. Offsets are a wire contract between two processes:
 * they must not be UTF-16 code units on one side and bytes on the other.
 */
function measureCodevalancheDesktopPtyReplayBytes(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index);
    if (code > 0xffff) {
      bytes += 4;
      index += 1;
    } else if (code > 0x7ff) {
      bytes += 3;
    } else if (code > 0x7f) {
      bytes += 2;
    } else {
      bytes += 1;
    }
  }
  return bytes;
}

function positiveIntegerOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

/**
 * Creates the retained-output log for one session.
 *
 * `entries` is a ring of `{ text, bytes, startOffset, endOffset }`. Keeping the
 * absolute offsets on the entries - rather than deriving them - is what lets a
 * replay answer "where does the caller's cursor land" without rescanning, and
 * what makes an unaligned cursor detectable instead of mis-sliced.
 */
function createCodevalancheDesktopPtyReplayLog(input) {
  return {
    maxRetainedBytes: positiveIntegerOr(
      input && input.maxRetainedBytes,
      CODEVALANCHE_DESKTOP_PTY_REPLAY_DEFAULT_MAX_RETAINED_BYTES,
    ),
    entries: [],
    retainedBytes: 0,
    /** Offset of the oldest replayable byte. Only eviction moves it. */
    retainedFromOffset: 0,
    /** Offset just past the newest byte ever produced. Only append moves it. */
    producedBytes: 0,
    /** Lifetime total of bytes that fell out of the ring. Never cleared. */
    evictedBytes: 0,
  };
}

/**
 * Appends output and evicts from the head until the budget is met.
 *
 * The newest entry is never evicted, even if it alone exceeds the budget:
 * emptying the ring to honour a byte budget throws away the only bytes the user
 * is actually looking at. The overshoot is therefore bounded by one chunk, and
 * is the deliberate trade.
 */
function appendCodevalancheDesktopPtyReplayLog(log, text) {
  const value = typeof text === 'string' ? text : '';
  const startOffset = log.producedBytes;
  if (!value) {
    return { startOffset, endOffset: startOffset, bytes: 0, evictedBytes: 0 };
  }

  const bytes = measureCodevalancheDesktopPtyReplayBytes(value);
  const endOffset = startOffset + bytes;
  log.entries.push({ text: value, bytes, startOffset, endOffset });
  log.retainedBytes += bytes;
  log.producedBytes = endOffset;

  let evictedBytes = 0;
  while (log.retainedBytes > log.maxRetainedBytes && log.entries.length > 1) {
    const oldest = log.entries.shift();
    log.retainedBytes -= oldest.bytes;
    // The head is gone: say so in the offset, so a later replay from before
    // this point resolves to `gap` instead of quietly starting mid-stream.
    log.retainedFromOffset = oldest.endOffset;
    evictedBytes += oldest.bytes;
  }
  log.evictedBytes += evictedBytes;

  return { startOffset, endOffset, bytes, evictedBytes };
}

function refusal(log, status, requestedFromOffset) {
  return {
    status,
    requestedFromOffset,
    // A refusal points nowhere and serves nothing. Handing back a usable
    // offset would invite the caller to treat a refusal as a resume.
    fromOffset: null,
    toOffset: null,
    data: '',
    missingBytes: 0,
    producedBytes: log.producedBytes,
    retainedFromOffset: log.retainedFromOffset,
  };
}

/**
 * Resolves a replay request against the log.
 *
 * Fail-closed: an offset that is not a non-negative integer, that runs past
 * production, or that lands inside a chunk is refused before any byte is
 * selected. Only the two serving statuses ever carry data.
 */
function resolveCodevalancheDesktopPtyReplay(log, fromOffset) {
  const requested = typeof fromOffset === 'number' && Number.isInteger(fromOffset) && fromOffset >= 0
    ? fromOffset
    : null;
  if (requested === null) {
    return refusal(log, CODEVALANCHE_DESKTOP_PTY_REPLAY_UNALIGNED_CURSOR, 0);
  }
  if (requested > log.producedBytes) {
    return refusal(log, CODEVALANCHE_DESKTOP_PTY_REPLAY_AHEAD_OF_PRODUCTION, requested);
  }

  if (requested < log.retainedFromOffset) {
    let data = '';
    for (const entry of log.entries) data += entry.text;
    return {
      status: CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP,
      requestedFromOffset: requested,
      // Where the served bytes actually start - deliberately not the request,
      // so a caller cannot mistake the answer for a contiguous resume.
      fromOffset: log.retainedFromOffset,
      toOffset: log.producedBytes,
      data,
      missingBytes: log.retainedFromOffset - requested,
      producedBytes: log.producedBytes,
      retainedFromOffset: log.retainedFromOffset,
    };
  }

  let data = '';
  if (requested !== log.producedBytes) {
    let index = -1;
    for (let position = 0; position < log.entries.length; position += 1) {
      if (log.entries[position].startOffset === requested) {
        index = position;
        break;
      }
    }
    if (index < 0) {
      return refusal(log, CODEVALANCHE_DESKTOP_PTY_REPLAY_UNALIGNED_CURSOR, requested);
    }
    for (let position = index; position < log.entries.length; position += 1) {
      data += log.entries[position].text;
    }
  }

  return {
    status: CODEVALANCHE_DESKTOP_PTY_REPLAY_EXACT,
    requestedFromOffset: requested,
    fromOffset: requested,
    toOffset: log.producedBytes,
    data,
    missingBytes: 0,
    producedBytes: log.producedBytes,
    retainedFromOffset: log.retainedFromOffset,
  };
}

/**
 * Applies one live frame against a cursor.
 *
 * Frames and replays are two delivery channels for the same byte stream, so a
 * client that blindly writes both duplicates output. Every outcome here is
 * named, and every outcome that is not a clean continuation is reported rather
 * than stitched:
 *
 *   - `empty`      - a bookkeeping frame (drops only); the cursor is untouched.
 *   - `duplicate`  - entirely behind the cursor; discarded, never rewritten.
 *   - `contiguous` - starts exactly at the cursor; the only silent case.
 *   - `gap`        - starts past the cursor: frames went missing between the
 *                    host and this window. The frame is WITHHELD and a resync
 *                    is demanded, because the missing span normally still
 *                    exists in the host's retained log and a replay recovers
 *                    it. Writing this frame here would stamp a permanent-loss
 *                    notice over bytes the architecture can still serve; only
 *                    the host's replay answer knows whether they are gone.
 *   - `overlap`    - straddles the cursor; slicing it could cut a character, so
 *                    it is withheld and a resync is demanded instead.
 */
function applyCodevalancheDesktopPtyFrameCursor(cursor, frame) {
  const current = typeof cursor === 'number' && Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
  const from = frame && typeof frame.fromOffset === 'number' && Number.isInteger(frame.fromOffset)
    ? frame.fromOffset
    : null;
  const to = frame && typeof frame.toOffset === 'number' && Number.isInteger(frame.toOffset)
    ? frame.toOffset
    : null;
  const data = frame && typeof frame.data === 'string' ? frame.data : '';

  // A frame without offsets cannot be positioned. Withhold it and resync
  // rather than write bytes at an unknown position.
  if (from === null || to === null || to < from) {
    return { status: 'overlap', write: '', nextCursor: current, missingBytes: 0, resyncRequired: true };
  }
  if (from === to) {
    // A bookkeeping frame carries no bytes, but its position still testifies:
    // stamped past the cursor it proves the stream holds a span this window
    // never received, and only a replay can recover it.
    return { status: 'empty', write: '', nextCursor: current, missingBytes: 0, resyncRequired: from > current };
  }
  if (to <= current) {
    return { status: 'duplicate', write: '', nextCursor: current, missingBytes: 0, resyncRequired: false };
  }
  if (from === current) {
    return { status: 'contiguous', write: data, nextCursor: to, missingBytes: 0, resyncRequired: false };
  }
  if (from > current) {
    return {
      status: 'gap',
      write: '',
      nextCursor: current,
      missingBytes: from - current,
      resyncRequired: true,
    };
  }
  return { status: 'overlap', write: '', nextCursor: current, missingBytes: 0, resyncRequired: true };
}

/**
 * Finds the UTF-16 index that splits `text` after exactly `targetBytes` UTF-8
 * bytes, or null when the target does not land on a code-point boundary (or
 * lies beyond the text). Splitting on a code point can never tear a surrogate
 * pair, so a successful answer is always a safe string slice.
 */
function findCodevalancheDesktopPtyReplaySliceIndex(text, targetBytes) {
  if (targetBytes === 0) return 0;
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index);
    let width = 1;
    if (code > 0xffff) {
      width = 4;
      index += 1;
    } else if (code > 0x7ff) {
      width = 3;
    } else if (code > 0x7f) {
      width = 2;
    }
    bytes += width;
    if (bytes === targetBytes) return index + 1;
    if (bytes > targetBytes) return null;
  }
  return null;
}

/**
 * Applies a replay ANSWER against the cursor the screen has NOW.
 *
 * The request and the answer are separated by an IPC round trip, and live
 * frames land in between: the measured pre-fix defect was a replay answer for
 * span [0,3) written onto a screen whose cursor had already advanced to 3,
 * rendering "AAAAAA" for a stream of "AAA". Positioning is therefore decided
 * on the ANSWER, against the current cursor - never against the offset the
 * request happened to carry.
 *
 *   - `duplicate`    - the whole answer is behind the cursor; nothing written.
 *   - `exact`        - starts precisely at the cursor; the clean resume.
 *   - `sliced`       - starts behind and ends past the cursor; the part the
 *                      screen already shows is trimmed off, on a code-point
 *                      boundary, and only the unseen tail is written.
 *   - `gap`          - starts past the cursor AND the host says everything
 *                      before that point is evicted: the span [cursor, from)
 *                      is genuinely unrecoverable, and is counted.
 *   - `stale`        - starts past the cursor for any other reason (a reset
 *                      raced the round trip): the answer was built for a
 *                      different screen. Discarded; ask again from the current
 *                      cursor.
 *   - `unresolvable` - the cursor falls mid-character inside the answer, which
 *                      only a corrupted cursor can produce. Nothing is written
 *                      and no resync is requested: the host would refuse the
 *                      same cursor again, and a notice beats a refusal loop.
 *
 * For every serving outcome the arithmetic is pinned by tests:
 *     cursor + missingBytes + byteLength(write) === answer.toOffset
 */
function applyCodevalancheDesktopPtyReplayCursor(cursor, replay) {
  const result = positionCodevalancheDesktopPtyReplay(cursor, replay);
  // Astra's reverification (4 Dec 2026): a session that ended after its last
  // frame was lost answers with the saved prefix and a lost TAIL - the answer
  // ends at what was produced, past what it carries. That tail is a gap too,
  // counted, so the screen says so instead of reporting a clean resume.
  if (replay && replay.status === CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP
    && (result.status === 'exact' || result.status === 'sliced' || result.status === 'gap')) {
    const start = typeof cursor === 'number' && Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
    const tail = result.nextCursor - start - result.missingBytes - measureCodevalancheDesktopPtyReplayBytes(result.write);
    if (tail > 0) return { ...result, status: 'gap', missingBytes: result.missingBytes + tail };
  }
  return result;
}

function positionCodevalancheDesktopPtyReplay(cursor, replay) {
  const current = typeof cursor === 'number' && Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
  const from = replay && typeof replay.fromOffset === 'number' && Number.isInteger(replay.fromOffset)
    ? replay.fromOffset
    : null;
  const to = replay && typeof replay.toOffset === 'number' && Number.isInteger(replay.toOffset)
    ? replay.toOffset
    : null;
  if (from === null || to === null || to < from) {
    // A refusal (or a malformed answer): nothing to position, nothing moves.
    const status = replay && typeof replay.status === 'string'
      ? replay.status
      : CODEVALANCHE_DESKTOP_PTY_REPLAY_UNKNOWN_SESSION;
    return { status, write: '', nextCursor: current, missingBytes: 0, resyncRequired: false };
  }
  const data = typeof replay.data === 'string' ? replay.data : '';
  // Live output can advance the screen into the missing tail while replay is in flight.
  if (replay.status === CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP && current > from && current < to
    && current >= from + measureCodevalancheDesktopPtyReplayBytes(data)) {
    return { status: 'gap', write: '', nextCursor: to, missingBytes: to - current, resyncRequired: false };
  }

  // Order matters for the zero-byte confirmation (from === to === cursor): it
  // is an exact resume that happens to carry nothing new, not a duplicate -
  // nothing the screen shows was re-served.
  if (from === current) {
    return { status: 'exact', write: data, nextCursor: to, missingBytes: 0, resyncRequired: false };
  }
  if (to <= current) {
    return { status: 'duplicate', write: '', nextCursor: current, missingBytes: 0, resyncRequired: false };
  }
  if (from > current) {
    // Only the host's own eviction mark makes the missing span a true loss.
    if (replay.status === CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP && replay.retainedFromOffset === from) {
      return {
        status: 'gap',
        write: data,
        nextCursor: to,
        missingBytes: from - current,
        resyncRequired: false,
      };
    }
    return { status: 'stale', write: '', nextCursor: current, missingBytes: 0, resyncRequired: true };
  }
  const sliceIndex = findCodevalancheDesktopPtyReplaySliceIndex(data, current - from);
  if (sliceIndex === null) {
    return { status: 'unresolvable', write: '', nextCursor: current, missingBytes: 0, resyncRequired: false };
  }
  return {
    status: 'sliced',
    write: data.slice(sliceIndex),
    nextCursor: to,
    missingBytes: 0,
    resyncRequired: false,
  };
}

function formatReplayBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The user-visible marker for a replay that is not a clean resume.
 *
 * Returns the empty string only for `exact`, so "no notice" means "nothing was
 * lost" rather than "we did not check".
 */
function formatCodevalancheDesktopPtyReplayNotice(result) {
  if (!result || typeof result !== 'object') return '';
  if (result.status === CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP && result.missingBytes > 0) {
    return `\r\n[Codevalanche: ${formatReplayBytes(result.missingBytes)} of earlier output is no longer retained and cannot be replayed]\r\n`;
  }
  if (result.status === CODEVALANCHE_DESKTOP_PTY_REPLAY_AHEAD_OF_PRODUCTION) {
    return '\r\n[Codevalanche: this terminal could not be resumed - the saved position is ahead of what the session produced. Nothing was replayed.]\r\n';
  }
  if (result.status === CODEVALANCHE_DESKTOP_PTY_REPLAY_UNALIGNED_CURSOR) {
    return '\r\n[Codevalanche: this terminal could not be resumed - the saved position does not match this session. Nothing was replayed.]\r\n';
  }
  if (result.status === CODEVALANCHE_DESKTOP_PTY_REPLAY_UNKNOWN_SESSION) {
    return '\r\n[Codevalanche: this terminal session is no longer running, so its output could not be replayed.]\r\n';
  }
  return '';
}

module.exports = {
  CODEVALANCHE_DESKTOP_PTY_REPLAY_EXACT,
  CODEVALANCHE_DESKTOP_PTY_REPLAY_GAP,
  CODEVALANCHE_DESKTOP_PTY_REPLAY_AHEAD_OF_PRODUCTION,
  CODEVALANCHE_DESKTOP_PTY_REPLAY_UNALIGNED_CURSOR,
  CODEVALANCHE_DESKTOP_PTY_REPLAY_UNKNOWN_SESSION,
  CODEVALANCHE_DESKTOP_PTY_REPLAY_STATUSES,
  CODEVALANCHE_DESKTOP_PTY_REPLAY_SERVING_STATUSES,
  CODEVALANCHE_DESKTOP_PTY_REPLAY_DEFAULT_MAX_RETAINED_BYTES,
  measureCodevalancheDesktopPtyReplayBytes,
  createCodevalancheDesktopPtyReplayLog,
  appendCodevalancheDesktopPtyReplayLog,
  resolveCodevalancheDesktopPtyReplay,
  applyCodevalancheDesktopPtyFrameCursor,
  applyCodevalancheDesktopPtyReplayCursor,
  formatCodevalancheDesktopPtyReplayNotice,
};
