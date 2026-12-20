"use client"

export function scheduleBrowserTask(callback: () => void, delayMs: number) {
  const timer = window.setTimeout(callback, delayMs)
  return () => window.clearTimeout(timer)
}
