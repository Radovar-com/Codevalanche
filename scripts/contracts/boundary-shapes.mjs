// Compare fields independently of declaration order, spelling of aliases and
// the local name given to a DTO. A generated type reference is not a copy.
import { ts, routesFile, repliesFile } from "./boundary-program.mjs"

const maps = new Map([
  [routesFile, ["AgentMessageRequests", "request"]],
  [repliesFile, ["AgentMessageResponses", "reply"]],
  ["lib/generated/contracts/agent-screen/index.ts", ["AgentScreenReads", "data"]],
  ["lib/generated/contracts/desktop-host/index.ts", ["DesktopHostCommands", "result"]],
])
function names(type) {
  return type.getProperties().map(field => field.name).sort().join("|")
}
function optional(type) {
  return type.getProperties().filter(field => field.flags & ts.SymbolFlags.Optional).map(field => field.name).sort().join("|")
}
export function boundaryShapes(model) {
  const { checker, path, pos, symbol } = model
  const known = new Map(), unresolved = [], copies = []
  function register(decl, type, id, role) {
    if (!type || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
      unresolved.push({ ...pos(decl), id, role, reason: "no concrete type" })
      return
    }
    if (type.flags & ts.TypeFlags.UnionOrIntersection && type.isUnion()) {
      for (const piece of type.types) if (piece.flags & ts.TypeFlags.Object) register(decl, piece, id, role)
      return
    }
    if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || checker.isArrayType(type)) return
    const key = names(type)
    if (!key) return
    if (!known.has(key)) known.set(key, [])
    known.get(key).push({ type, id, role, decl })
  }
  for (const decl of model.types) {
    const file = path(decl), entry = maps.get(file)
    if (entry?.[0] === decl.name.text) {
      const root = checker.getDeclaredTypeOfSymbol(symbol(decl.name))
      for (const prop of root.getProperties()) {
        const owner = prop.declarations?.[0] ?? decl
        const type = checker.getTypeOfSymbolAtLocation(prop, owner)
        const role = entry[1]
        if (role === "result") {
          const args = checker.getTypeOfPropertyOfType(type, "args")
          const request = args && checker.getTypeOfPropertyOfType(args, "request")
          if (request) register(owner, request, prop.name, "command-request")
        }
        const nested = role === "data" || role === "result"
        register(owner, nested ? checker.getTypeOfPropertyOfType(type, role) : type, prop.name, role)
      }
    } else if (file.startsWith("lib/generated/contracts/") && !entry && decl.name
      && decl.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      register(decl, checker.getDeclaredTypeOfSymbol(symbol(decl.name)), decl.name.text, "generated-type")
    }
  }
  for (const node of model.shapes) {
    const fields = node.members
    if (fields && !fields.length) continue
    if (fields && fields.every(field => ts.isPropertySignature(field) && field.name && !ts.isComputedPropertyName(field.name))
      && !(ts.isInterfaceDeclaration(node) && node.heritageClauses?.length)
      && !known.has(fields.map(field => field.name.text).sort().join("|"))) continue
    const type = ts.isInterfaceDeclaration(node)
      ? checker.getDeclaredTypeOfSymbol(symbol(node.name)) : checker.getTypeFromTypeNode(node)
    const candidates = known.get(names(type)) || []
    const owners = []
    for (const { type: target, id, role, decl } of candidates) {
      if (node.getSourceFile() === decl.getSourceFile() || type === target || target.symbol?.declarations?.includes(node) || target.aliasSymbol?.declarations?.includes(node.parent)) continue
      const identical = optional(type) === optional(target) &&
        checker.isTypeAssignableTo(type, target) && checker.isTypeAssignableTo(target, type)
      owners.push({ id, role, comparison: identical ? "same-fields-assignable" : "same-fields-different-types", ...pos(decl) })
    }
    if (owners.length) copies.push({ ...pos(node), fields: names(type).split("|"), owners })
  }
  return { copies, unresolved, knownShapes: known.size }
}
