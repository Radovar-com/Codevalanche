const perechi = new Map([['(', ')'], ['[', ']'], ['{', '}']])

export function delimitatoriRust(cod) {
  const sfarsituri = new Map(), inceputuri = new Map(), deschise = []
  for (const [i, token] of cod.entries()) {
    if (perechi.has(token)) deschise.push(i)
    else if (perechi.get(cod[deschise.at(-1)]) === token) {
      const start = deschise.pop()
      sfarsituri.set(start, i)
      inceputuri.set(i, start)
    }
  }
  return { sfarsituri, inceputuri }
}

export function capatDeclaratie(cod, limite, start, bloc) {
  for (let i = start; i < cod.length; i++) {
    if (cod[i] === ';' || (bloc && cod[i] === '{')) return i
    i = limite.get(i) ?? i
  }
  return cod.length
}

/** A cfg predicate requires test mode if a false test flag makes it false. */
export function cereTest(cod, limite, i) {
  if (cod[i] === 'test') return cod[i + 1] === ')' || cod[i + 1] === ','
  if ((cod[i] !== 'all' && cod[i] !== 'any') || cod[i + 1] !== '(') return false
  const conditii = [], capat = limite.get(i + 1)
  for (let j = i + 2; j < capat; j++) {
    conditii.push(cereTest(cod, limite, j))
    while (j < capat && cod[j] !== ',') j = (limite.get(j) ?? j) + 1
  }
  return cod[i] === 'all' ? conditii.some(Boolean) : conditii.length > 0 && conditii.every(Boolean)
}

export function sfarsitTest(cod, limite, i) {
  // A test field can end at a comma or at the enclosing brace. Leave the
  // closing brace to the caller so the next item gets its real scope.
  const camp = cod[i + 1] === ':' || cod[i + 1] === ','
  let tipuri = 0
  for (; i < cod.length; i++) {
    if (cod[i] === '}') return i - 1
    if (camp) {
      // Only ::<...> introduces generic arguments in an expression. A normal
      // comparison such as a < b must not hide the rest of the struct.
      if (cod[i] === '<' && (tipuri || cod[i - 1] === '::')) tipuri++
      if (cod[i] === '>' && tipuri) tipuri--
      if (cod[i] === ',' && !tipuri) return i
      if (cod[i] === '[') i = limite.get(i) ?? i
    }
    if (cod[i] === '#' && cod[i + 1] === '[') i = limite.get(i + 1) ?? i
    else if (cod[i] === '(') i = limite.get(i) ?? i
    else if (!camp && cod[i - 1] !== "'" && ['use', 'type', 'static'].includes(cod[i])) return capatDeclaratie(cod, limite, i, false)
    else if (cod[i] === ';') return i
    else if (cod[i] === '{') return limite.get(i) ?? i
  }
  return cod.length
}
