"use client"

/**
 * Streaming is paced by the transport, never by a second UI queue. Returning the
 * current snapshot also makes thread switches, rewrites and terminal states
 * atomic. Keep this binding for existing consumers; it owns no timer, frame,
 * media-query listener or extra React render.
 */
export function useCodevalancheStudioSmoothStreamedText(input: {
  text: string
  isStreaming?: boolean
  resetKey: string
}): string {
  return input.text
}
