/** Names a generated file needs only for its own readers stay inside it. */
export function keepInternal(text, names) {
  return names.reduce((result, name) => {
    const inside = result.replace(new RegExp("^export (?=(?:type|const|function) " + name + "\\b)", "m"), "")
    if (inside === result) throw Error("No exported " + name + " to keep inside")
    return inside
  }, text)
}
