/** JSON files may carry the UTF-8 signature written by Windows editors. */
export function parseCodevalancheJsonText(source: string): unknown {
  return JSON.parse(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source)
}
