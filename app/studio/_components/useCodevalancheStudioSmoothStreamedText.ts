"use client"

import { useDeferredValue } from "react"

/** From this length on, drawing an answer again takes long enough to be felt while typing. */
const DEFERRED_TEXT_MIN_CHARS = 2000

/**
 * The part of an answer to draw now. Every received snapshot is drawn at once:
 * streaming is paced by the transport, with no timer, frame or reveal queue.
 *
 * Only a long answer is deferred while it streams, so that typing goes first. A
 * deferred render waits for every urgent one, and the screen has many as a turn
 * starts: a short answer stayed blank until they ended.
 *
 * A finished message never reads the deferred value, which can miss its last
 * characters for one pass. While streaming, that value counts only as a prefix
 * of the current text: a reused slot can still hold another message's.
 */
export function useCodevalancheStudioSmoothStreamedText({ text, isStreaming }: { text: string; isStreaming?: boolean }): string {
  const deferred = useDeferredValue(text.length < DEFERRED_TEXT_MIN_CHARS ? "" : text)
  return isStreaming && deferred && text.startsWith(deferred) ? deferred : text
}
