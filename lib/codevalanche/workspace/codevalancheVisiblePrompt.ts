import { stripCodevalancheVoiceTurnInstruction } from "../voice/codevalancheVoiceSpokenReply.ts"

const CODEVALANCHE_TYPED_MEMORY_OPEN = "<codevalanche_typed_memory>"
const CODEVALANCHE_TYPED_MEMORY_CLOSE = "</codevalanche_typed_memory>"
const CODEVALANCHE_COMPACTED_CONTEXT_OPEN = "<codevalanche_compacted_context>"
const CODEVALANCHE_COMPACTED_CONTEXT_CLOSE = "</codevalanche_compacted_context>"

export function projectCodevalancheVisiblePrompt(input: {
  displayPrompt?: string | null
  prompt?: string | null
  visibleFallback?: string | null
}): string | null {
  // A hands-free turn's harness copy ends with the hidden voice instruction;
  // the person only ever sees the words they said.
  const visible = projectVisiblePrompt(input)
  return visible === null ? null : stripCodevalancheVoiceTurnInstruction(visible).trim() || null
}

function projectVisiblePrompt(input: {
  displayPrompt?: string | null
  prompt?: string | null
  visibleFallback?: string | null
}): string | null {
  const displayPrompt = input.displayPrompt?.trim()
  if (displayPrompt) return displayPrompt

  const fallback = input.visibleFallback?.trim() || null
  const prompt = input.prompt?.trim()
  if (!prompt) return fallback

  // A Projects agent's prompt is its context envelope (JSON). The person sees the task it was given.
  const projectsTask = projectProjectsContextTask(prompt)
  if (projectsTask !== undefined) return projectsTask || fallback

  const typedMemory = projectWrappedCodevalanchePromptTail({
    prompt,
    open: CODEVALANCHE_TYPED_MEMORY_OPEN,
    close: CODEVALANCHE_TYPED_MEMORY_CLOSE,
  })
  if (typedMemory.detected) return typedMemory.tail || fallback

  const compactedContext = projectWrappedCodevalanchePromptTail({
    prompt,
    open: CODEVALANCHE_COMPACTED_CONTEXT_OPEN,
    close: CODEVALANCHE_COMPACTED_CONTEXT_CLOSE,
  })
  if (compactedContext.detected) return compactedContext.tail || fallback

  if (
    /##\s+Context compacted/iu.test(prompt) ||
    /Use the compacted context above as prior conversation state/iu.test(prompt)
  ) {
    return fallback
  }
  if (/^Conversation so far\b/iu.test(prompt)) return fallback
  return prompt
}

function projectWrappedCodevalanchePromptTail(input: {
  prompt: string
  open: string
  close: string
}): { detected: boolean; tail: string | null } {
  const hasOpen = input.prompt.includes(input.open)
  const hasClose = input.prompt.includes(input.close)
  if (!hasOpen && !hasClose) return { detected: false, tail: null }
  if (!hasOpen || !hasClose) return { detected: true, tail: null }

  const openIndex = input.prompt.lastIndexOf(input.open)
  const closeIndex = input.prompt.indexOf(input.close, openIndex + input.open.length)
  if (closeIndex < 0) return { detected: true, tail: null }

  const tail = input.prompt
    .slice(closeIndex + input.close.length)
    .replace(/^\s*Use the compacted context above as prior conversation state for this run\.\s*/iu, "")
    .replace(/^\s*Continue from the current user request below\.\s*/iu, "")
    .replace(/^\s*---\s*/u, "")
    .trim()
  if (
    !tail ||
    tail.includes(CODEVALANCHE_TYPED_MEMORY_OPEN) ||
    tail.includes(CODEVALANCHE_TYPED_MEMORY_CLOSE) ||
    tail.includes(CODEVALANCHE_COMPACTED_CONTEXT_OPEN) ||
    tail.includes(CODEVALANCHE_COMPACTED_CONTEXT_CLOSE)
  ) {
    return { detected: true, tail: null }
  }
  return { detected: true, tail }
}

function projectProjectsContextTask(prompt: string): string | null | undefined {
  if (!prompt.startsWith("{") || !prompt.includes('"projects_context"')) return undefined
  try {
    const envelope: unknown = JSON.parse(prompt)
    if (!envelope || typeof envelope !== "object" || (envelope as { origin?: unknown }).origin !== "projects_context") return undefined
    const brief = (envelope as { segments?: { brief?: { assignment?: { instructions?: unknown }; goal?: unknown } } }).segments?.brief
    const task = typeof brief?.assignment?.instructions === "string" ? brief.assignment.instructions
      : typeof brief?.goal === "string" ? brief.goal : ""
    return task.trim() || null
  } catch {
    return undefined
  }
}
