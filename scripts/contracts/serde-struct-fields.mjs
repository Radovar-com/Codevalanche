// Reads the supported Serde subset for the offline wire type generators.
export function readSerdeStructFields(source, name, { context, renderType }, ancestors = []) {
  if (ancestors.includes(name)) throw new Error(`Recursive ${context} serde flatten: ${name}`)
  const declaration = new RegExp(`^((?:#\\[[^\\n]+\\]\\n)+)pub(?:\\((?:crate|super)\\))? struct ${name} \\{\\n([\\s\\S]*?)^\\}`, "m")
  const match = declaration.exec(source)
  if (!match) throw new Error(`Missing ${context} Rust struct: ${name}`)
  const [, attributes, body] = match
  const [derive, serde, ...other] = attributes.trimEnd().split("\n")
  if (!/^#\[derive\((?:\w+, )*Serialize(?:, \w+)*\)\]$/.test(derive) || other.length ||
      (serde && !/^#\[serde\(rename_all = "camelCase"(?:, deny_unknown_fields)?\)\]$/.test(serde))) {
    throw new Error(`Unsupported ${context} ${name} serde attributes`)
  }

  const fields = []
  const member = /(?:    (#\[[^\n]+\])\n)?    pub (\w+): ([\w<>]+),\n/gy
  while (member.lastIndex < body.length) {
    const field = member.exec(body)
    if (!field) throw new Error(`Unsupported ${context} ${name} serde field`)
    const [, attribute, rustKey, rustType] = field
    if (attribute === "#[serde(flatten)]") {
      fields.push(...readSerdeStructFields(source, rustType, { context, renderType }, [...ancestors, name]))
    } else {
      if (attribute) throw new Error(`Unsupported ${context} ${name}.${rustKey} serde attribute`)
      const key = serde ? rustKey.replace(/_([a-z])/g, (_, char) => char.toUpperCase()) : rustKey
      fields.push([key, renderType(rustType)])
    }
  }
  if (!fields.length || fields.length !== new Set(fields.map(([key]) => key)).size) {
    throw new Error(`Missing or duplicate ${context} ${name} wire fields`)
  }
  return fields
}
