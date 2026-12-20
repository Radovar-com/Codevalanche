export function checkBudget(start, end, budget) {
  const failures = []
  const compare = (name, first, last, limit) => {
    if (![first, last, limit].every(Number.isFinite)) failures.push(`${name}: missing/non-finite measurement`)
    else if (last - first > limit) failures.push(`${name}: retained ${last - first}, limit ${limit}`)
  }
  compare('Chromium heap bytes', start.heapBytes, end.heapBytes, budget.heapGrowthBytes)
  compare('Node heap bytes', start.nodeHeapBytes, end.nodeHeapBytes, budget.nodeHeapGrowthBytes)
  compare('Node RSS bytes', start.nodeRssBytes, end.nodeRssBytes, budget.nodeRssGrowthBytes)
  compare('Node external bytes', start.nodeExternalBytes, end.nodeExternalBytes, budget.nodeExternalGrowthBytes)
  compare('Node array buffer bytes', start.nodeArrayBufferBytes, end.nodeArrayBufferBytes, budget.nodeArrayBufferGrowthBytes)
  compare('native RSS bytes', start.nativeRssBytes, end.nativeRssBytes, budget.nativeRssGrowthBytes)
  compare('event listeners', start.dom?.jsEventListeners, end.dom?.jsEventListeners, budget.listenerGrowth)
  compare('documents', start.dom?.documents, end.dom?.documents, 0)
  compare('DOM nodes', start.dom?.nodes, end.dom?.nodes, budget.domNodeGrowth)
  for (const [name, value] of Object.entries({ activeStreams: end.activeStreams, openReaders: end.openReaders, terminalListeners: end.terminal?.listeners, terminalSessions: end.terminal?.sessions })) if (value !== 0) failures.push(`${name}: expected 0, observed ${value}`)
  return failures
}
