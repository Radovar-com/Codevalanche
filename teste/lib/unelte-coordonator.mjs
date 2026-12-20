const restricted = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell'])

/** A model may request an unavailable tool. Match the provider's actual result on this run before attributing execution. */
export function observeCoordinatorTools(lines, runId) {
  const calls = new Map()
  const results = new Map()
  let providerBlocks = 0
  for (const line of lines) {
    if (!line.trim() || !line.includes(runId)) continue
    const event = JSON.parse(line)
    if (event.runId !== runId || event.kind !== 'evidence.added' || typeof event.payload?.content !== 'string') continue
    let receipt
    try { receipt = JSON.parse(event.payload.content) } catch { continue }
    if (receipt.parent_tool_use_id) continue
    const blocks = receipt.message?.content
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (['text', 'tool_use', 'tool_result'].includes(block.type)) providerBlocks++
      if (block.type === 'tool_use' && restricted.has(block.name)) calls.set(block.id, block.name)
      if (block.type === 'tool_result') {
        const unavailable = block.is_error === true && typeof block.content === 'string' && /No such tool available|disabled for this session/i.test(block.content)
        results.set(block.tool_use_id, unavailable ? 'refuzat' : block.is_error === true ? 'efect-necunoscut' : 'executat')
      }
    }
  }
  return { providerBlocks, tools: [...calls].map(([id, name]) => ({ name, status: results.get(id) ?? 'efect-necunoscut' })) }
}
