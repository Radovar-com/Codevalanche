// The interface texts are flat JSON, and the long keys ("studio.composer.…")
// are almost half of the English files. The browser build writes a key once:
// each one keeps the number of letters shared with the key before it, plus the
// rest. The module returns the same object, with the keys in the same order.
const BASE = 35
const MOST = 85

function pack(texts) {
  let before = ''
  return Object.keys(texts).map((key) => {
    let shared = 0
    while (shared < MOST && shared < key.length && key[shared] === before[shared]) shared += 1
    before = key
    return String.fromCharCode(BASE + shared) + key.slice(shared)
  }).join(' ')
}

/** Shipped as text inside every packed module, so it stands on its own. */
function unpack(keys, values, base) {
  const texts = {}
  let key = ''
  keys.split(' ').forEach((part, index) => {
    key = key.slice(0, part.charCodeAt(0) - base) + part.slice(1)
    texts[key] = values[index]
  })
  return texts
}

module.exports = function browserTexts(source) {
  const texts = JSON.parse(source)
  const keys = pack(texts)
  const values = Object.values(texts)
  if (JSON.stringify(unpack(keys, values, BASE)) !== JSON.stringify(texts)) {
    throw new Error('Review the packing of the interface texts: a text would be lost')
  }
  const literal = (value) => JSON.stringify(value).replace(/\u2028/gu, '\\u2028').replace(/\u2029/gu, '\\u2029')
  return `${unpack}\nexport default unpack(${literal(keys)}, JSON.parse(${literal(JSON.stringify(values))}), ${BASE})\n`
}
