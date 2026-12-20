import { parseCodevalancheLocalBrowserReachabilityTarget } from "@/lib/codevalanche/browser/codevalancheLocalBrowserReachability.ts"
import type { CodevalancheAgentRunStepsSnapshot } from "@/lib/agent/codevalancheAgentRunSteps"

/**
 * DRUM-ZI 28 Nov 2026, "the agent started a server, I want to see it": the
 * local addresses one agent turn printed -- in its commands' output (a dev
 * server's "Local: http://localhost:5173/") or in what it wrote while working.
 * Only candidates: the Browser's local-servers list shows one only after the
 * port answers (`browser-reachability`), exactly like a terminal's server.
 * Before, a server the agent started with its own command was invisible there,
 * because only the integrated terminal's output and `.claude/launch.json` were read.
 */
const LOOPBACK_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):\d{1,5}(?![\d.])/giu

export function readCodevalancheAgentRunServerUrls(snapshot: CodevalancheAgentRunStepsSnapshot | null, limit: number): string[] {
  if (!snapshot || limit <= 0) return []
  const texts: string[] = []
  for (const step of snapshot.steps) {
    if (step.outputHidden || !step.output) continue
    texts.push(step.output.lines.join("\n"))
  }
  for (const item of snapshot.narration) if (item.kind === "message") texts.push(item.text)
  const urls: string[] = []
  // Newest words first: the server the turn started last is the one it is about.
  for (const text of texts.reverse()) {
    const found = [...text.matchAll(LOOPBACK_URL)].map((match) => match[0]).reverse()
    for (const raw of found) {
      // A server bound to every interface answers on loopback.
      const target = parseCodevalancheLocalBrowserReachabilityTarget(raw.replace("//0.0.0.0:", "//localhost:"))
      if (!target) continue
      const url = `${target.origin}/`
      if (!urls.includes(url)) urls.push(url)
      if (urls.length === limit) return urls
    }
  }
  return urls
}
