/** Compare CSS pixels at device scale 1. Keep subpixel coordinates intact. */
export function checkRelations(samples, sheet) {
  const issues = []
  for (const rule of sheet.rules) {
    const items = samples[rule.id] ?? []
    const report = (item, expected, measured) => issues.push({ rule: rule.id, item, expected, measured })
    if (items.length !== rule.count) {
      report('count', rule.count, items.length)
      continue
    }
    let baseline
    for (const [i, box] of items.entries()) {
      const label = 'row ' + (i + 1)
      if (!(box.width > 0 && box.height > 0)) { report(label, 'visible box', box); continue }
      if (rule.kind === 'full' || rule.kind === 'ellipsis') {
        if (box.text !== rule.text && rule.text) report(label, rule.text, box.text)
        if (rule.kind === 'full' && !box.contained) report(label, 'all text inside visible bounds', box.textBounds)
        if (rule.kind === 'ellipsis' && !box.contained && !(box.ellipsis && box.fullName === box.text)) report(label, 'ellipsis and complete title', box)
        continue
      }
      if (rule.kind === 'gap' && i === 0) continue
      const value = rule.kind === 'gap' ? box.top - items[i - 1].bottom : box[rule.edge]
      if (!Number.isFinite(value)) { report(label, 'finite CSS pixels', value); continue }
      baseline ??= value
      if (value !== baseline) report(label, baseline, value)
    }
  }
  return issues
}
