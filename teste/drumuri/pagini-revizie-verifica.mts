/** Read three captured artifacts offline. A successful comparison alone never proves that an agent ran. */
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { indexEditablePage } from "../../lib/desktop/codevalanchePageEdits.ts"

function inspect(source: string) {
  const page = indexEditablePage(source)
  const nodes = [...page.targets.values()]
  const anchor = (selector: string) => page.targets.get(selector)?.node.attrs.find(a => a.name === "data-cv-anchor")?.value
  const frames = (page.board?.frames ?? []).map(({selector,x,y,w,h,label}) => [anchor(selector) ?? label,x,y,w,h])
  const text = nodes.filter(t => t.text?.trim()).map(t => [anchor(t.selector) ?? t.selector,t.text])
  const colors = nodes.flatMap(t => {
    const css = t.node.attrs.find(a => a.name === "style")?.value
    return (css?.split(";") ?? []).filter(s => /^\s*(?:color|background-color|--page-accent)\s*:/iu.test(s))
      .map(value => [anchor(t.selector) ?? t.selector,value.trim()])
  })
  return { frames, text, colors }
}
export function compareRevision(initial: string, manual: string, revised: string) {
  const [a,b,c] = [initial,manual,revised].map(inspect)
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
  function changes(key: keyof typeof b) {
    return b[key].filter(row => !a[key].some(old => same(old,row))).map(row => ({
      manual: row, retained: c[key].some(next => same(next,row)),
    }))
  }
  const frames = changes("frames"), text = changes("text"), colors = changes("colors")
  return {
    frames, text, colors, revised: revised !== manual,
    retained: frames.length >= 2 && text.length > 0 && [...frames,...text,...colors].every(change => change.retained),
    legendCandidates: c.text.filter(row => !b.text.some(old => same(old,row))),
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 5) throw Error("Expected initial.html manual.html revised.html")
  const [initial, manual, revised] = process.argv.slice(2).map(file => readFileSync(file, "utf8"))
  const result = compareRevision(initial, manual, revised)
  console.log(JSON.stringify(result, null, 2))
  if (!result.retained || !result.revised) process.exitCode = 1
}
