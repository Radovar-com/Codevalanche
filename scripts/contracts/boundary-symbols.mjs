import { ts, access, unwrap, pilot, routesFile, clientFile } from "./boundary-program.mjs"
import { API_PREFIX } from "./workspace-routes-gen.mjs"

const unknown = "\u0000"
const branch = node => ts.isBinaryExpression(node) && [
  ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken,
].includes(node.operatorToken.kind)
const append = (a, b) => [...new Set(a.flatMap(left => b.map(right => left + right)))]
const globalName = (key, name) => key?.name === name && key.declarations?.some(decl => decl.getSourceFile().isDeclarationFile)
const protocolUrl = /\/api\/codevalanche-desktop\/agent\/runs\/[^/?#]+\/(approve|question|cancel)(?:[?#/]|$)/
const unique = values => [...new Set(values)]
const role = new Map(Object.entries(pilot).map(([id, name]) => [name, id]))

export function boundarySymbols(model) {
  const { symbol, checker, path, refs, writes, returns } = model
  const table = model.exported(routesFile, "agentMessageRoutes")
  const contracts = model.exported(clientFile, "operationContracts")
  const entries = new Map(Object.values(pilot).map(name => [model.exported(clientFile, name), role.get(name)]).filter(([s]) => s))
  const phases = new WeakMap()
  const valueCache = new WeakMap(), roleCache = new WeakMap()
  const linkedCache = new WeakMap(), localCache = new WeakMap()
  const limits = new Set()
  function incomplete(n, reason) {
    const location = model.pos(n), key = [location.file, location.line, location.column, reason].join(":")
    if (!limits.has(key)) model.issues.push({ ...location, detail: reason })
    limits.add(key)
  }
  function property(node) {
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    if (ts.isElementAccessExpression(node)) return strings(node.argumentExpression)[0]
    if (ts.isBindingElement(node)) {
      const field = node.propertyName ?? node.name
      return ts.isComputedPropertyName(field) ? strings(field.expression)[0] : field.text
    }
    return node.name?.text
  }
  function field(expr, name) {
    if (!expr || !name) return []
    const root = unwrap(expr)
    if (ts.isObjectLiteralExpression(root)) {
      return root.properties.filter(prop => prop.name?.text === name).flatMap(prop =>
        ts.isShorthandPropertyAssignment(prop) ? [prop.name] : prop.initializer ? [prop.initializer] : [])
    }
    return []
  }
  function definition(node) {
    let key = symbol(node)
    if (ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent)) key = checker.getShorthandAssignmentValueSymbol(node.parent)
    if (ts.isElementAccessExpression(node) && !key && ts.isStringLiteralLike(node.argumentExpression)) key = symbol(node.argumentExpression)
    return key
  }
  function initializers(expr) {
    const node = unwrap(expr)
    if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse]
    if (branch(node)) return [node.left, node.right]
    const key = definition(node)
    const result = [...(writes.get(key) || [])]
    for (const decl of key?.declarations || []) {
      if (decl.getSourceFile().isDeclarationFile) continue
      if (decl.initializer) result.push(decl.initializer)
      if (ts.isShorthandPropertyAssignment(decl)) result.push(decl.name)
      if (ts.isBindingElement(decl)) {
        const owner = decl.parent.parent.initializer
        if (owner) {
          const name = property(decl)
          result.push(...field(owner, name))
          if (ts.isIdentifier(owner)) {
            for (const source of definition(owner)?.declarations || []) result.push(...field(source.initializer, name))
          }
        }
      }
    }
    return result
  }
  function strings(expr, depth = 0) {
    if (!expr) return [unknown]
    const node = unwrap(expr)
    if (ts.isStringLiteralLike(node)) return [node.text]
    if (depth > 15 || valueCache.get(node) === false) return [unknown]
    if (valueCache.has(node)) return valueCache.get(node)
    valueCache.set(node, false)
    const next = n => strings(n, depth + 1)
    let values
    if (ts.isTemplateExpression(node)) {
      values = [node.head.text]
      for (const part of node.templateSpans) {
        values = append(values, next(part.expression)).map(piece => piece + part.literal.text)
        if (values.length > 32) break
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      values = append(next(node.left), next(node.right))
    } else if (ts.isIdentifier(node) || ts.isConditionalExpression(node) || branch(node) || access(node)) {
      values = unique(initializers(node).flatMap(next))
    }
    if (values?.length > 32) {
      incomplete(node, "too many string alternatives")
      values = [unknown]
    }
    const result = values?.length ? values : [unknown]
    valueCache.set(node, result)
    return result
  }
  function operationKeys(expr) {
    const all = strings(expr)
    if (!all.some(name => name.includes(unknown))) return all
    const type = checker.getTypeAtLocation(expr)
    const members = type.isUnion() ? type.types : [type]
    return members.every(member => member.isStringLiteral()) ? members.map(member => member.value) : all
  }
  const dom = (node, name) => globalName(symbol(node), name)
  function member(base, key, node) {
    const labels = []
    const literalBase = ts.isIdentifier(base) && dom(base, base.text) ? base.text : ""
    if (key === "fetch" && (["window", "globalThis", "self"].includes(literalBase)
      || ts.isIdentifier(base) && base.text === "globalThis" || dom(node, "fetch"))) labels.push("fetch")
    if (key === "json" && literalBase !== "Response") labels.push("json")
    if (key === "parse" && literalBase === "JSON") labels.push("parse")
    if (key === "bind" || key === "call" || key === "apply") labels.push(...roles(base))
    if (key === "prepare" || key === "read") labels.push(...roles(base).filter(tag => tag.startsWith("generated:")))
    if (key === "path" || key === "method") {
      for (const tag of roles(base)) {
        if (tag.startsWith("route:")) labels.push(tag)
        if (tag.startsWith("contract:")) labels.push("route:" + tag.slice(9))
      }
    }
    if (key === "json" || key === "parse" || key === "fetch") {
      const aliases = roles(base)
      if (key === "parse" && aliases.includes("JSON")) labels.push("parse")
      if (key === "fetch" && aliases.includes("global")) labels.push("fetch")
      if (key === "json" && aliases.includes("Response")) return labels.filter(label => label !== "json")
    }
    return labels
  }
  function roles(expr, depth = 0) {
    if (!expr || depth > 24) return []
    const n = unwrap(expr)
    if (roleCache.has(n)) return roleCache.get(n)
    const result = []
    roleCache.set(n, result)
    if (ts.isCallExpression(n)) {
      if (access(n.expression) && property(n.expression) === "bind") {
        result.push(...roles(n.expression.expression, depth + 1))
        if (phases.has(n.expression.expression)) phases.set(n, phases.get(n.expression.expression))
      } else if (definition(n.expression)?.name === "codevalancheRouteFetchWithin") result.push("transport")
      return result
    }
    if (ts.isObjectLiteralExpression(n)) {
      for (const part of n.properties) if (ts.isSpreadAssignment(part)) result.push(...roles(part.expression, depth + 1))
      return result
    }
    if (!(ts.isIdentifier(n) || access(n) || branch(n) || ts.isConditionalExpression(n))) return result
    const key = definition(n)
    if (key && key === table) result.push("table")
    if (key && key === contracts) result.push("contracts")
    if (entries.has(key)) result.push("generated:" + entries.get(key))
    if (globalName(key, "fetch")) result.push("fetch")
    if (globalName(key, "JSON")) result.push("JSON")
    if (globalName(key, "Response")) result.push("Response")
    if (ts.isIdentifier(n) && (n.text === "globalThis" || dom(n, "window") || dom(n, "self"))) result.push("global")
    if (access(n)) {
      const fieldName = property(n)
      result.push(...member(n.expression, fieldName, n))
      if (ts.isElementAccessExpression(n)) {
        const base = roles(n.expression, depth + 1)
        if (base.includes("table")) for (const id of operationKeys(n.argumentExpression)) result.push("route:" + id)
        if (base.includes("contracts")) for (const id of operationKeys(n.argumentExpression)) result.push("contract:" + id)
      }
      if (fieldName === "prepare" || fieldName === "read") phases.set(n, fieldName)
    }
    for (const decl of key?.declarations || []) {
      if (ts.isBindingElement(decl) && decl.parent.parent.initializer) {
        const owner = decl.parent.parent.initializer, name = property(decl)
        result.push(...member(owner, name, decl))
        const base = roles(owner, depth + 1)
        if (base.includes("table")) result.push("route:" + name)
        if (base.includes("contracts")) result.push("contract:" + name)
        if (name === "prepare" || name === "read") phases.set(n, name)
        if (ts.isIdentifier(owner) && name && name !== unknown) {
          const source = definition(owner)
          if (source?.flags & ts.SymbolFlags.Module) {
            let item = checker.getExportsOfModule(source).find(prop => prop.name === name)
            if (item?.flags & ts.SymbolFlags.Alias) item = checker.getAliasedSymbol(item)
            if (item && item === table) result.push("table")
            if (item && item === contracts) result.push("contracts")
            if (entries.has(item)) result.push("generated:" + entries.get(item))
          }
        }
      }
      if (ts.isParameter(decl) && decl.type && /(?:typeof\s+(?:(?:window|globalThis)\.)?fetch\b|\b\w*Fetch\b|\bPromise<\s*Response\s*>)/.test(decl.type.getText())) {
        result.push("transport")
      }
    }
    if (key && /(?:RouteFetch|^requestCodevalancheRoute$|^studioRequest$|^fetchImpl$|^sendDecision$|^requestCodevalancheWorkspace$)/.test(key.name)) result.push("transport")
    for (const source of initializers(n)) {
      result.push(...roles(source, depth + 1))
      if (phases.has(unwrap(source))) phases.set(n, phases.get(unwrap(source)))
    }
    const labels = unique(result)
    roleCache.set(n, labels)
    return labels
  }
  function functions(expr, depth = 0) {
    if (!expr || depth > 8) return []
    const n = unwrap(expr)
    if (ts.isFunctionLike(n)) return [n]
    const decls = definition(n)?.declarations || []
    const direct = decls.filter(d => ts.isFunctionLike(d) && d.body)
    if (direct.length) return direct
    const values = initializers(n)
    for (const param of decls) {
      if (!ts.isParameter(param) || !ts.isFunctionLike(param.parent)) continue
      const index = param.parent.parameters.indexOf(param)
      for (const call of callers(param.parent)) {
        const supplied = call.arguments[index]
        if (supplied && (ts.isFunctionLike(supplied) || ts.isIdentifier(supplied))) values.push(supplied)
      }
    }
    return unique(values.flatMap(v => functions(v, depth + 1)))
  }
  function callers(fn) {
    const key = fn.name || (ts.isVariableDeclaration(fn.parent) && fn.parent.name)
    if (!key) return []
    return refs(symbol(key)).flatMap(n => ts.isCallExpression(n.parent) && n.parent.expression === n ? [n.parent] : [])
  }
  // A read on a parameter merges its real callers. A call *result* only
  // follows returns in that function's own context. Following its parameters
  // back to every other invocation would join unrelated response bodies.
  function addresses(expr, depth = 0, linked = true) {
    if (!expr || depth > 18) return []
    const n = unwrap(expr)
    const addressCache = linked ? linkedCache : localCache
    if (addressCache.has(n)) return addressCache.get(n)
    addressCache.set(n, [])
    const next = x => addresses(x, depth + 1, linked)
    const local = x => addresses(x, depth + 1, false)
    const ids = []
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const label = roles(n.expression)
      if (label.some(value => value.startsWith("generated:"))) {
        const result = phases.get(unwrap(n.expression)) === "prepare"
          ? label.filter(item => item.startsWith("generated:")).map(item => "prepared:" + item.slice(10)) : []
        addressCache.set(n, result)
        return result
      }
      if (access(n.expression) && ["catch", "then", "finally", "clone", "text", "json", "call", "apply"].includes(property(n.expression))) {
        ids.push(...next(n.expression.expression))
      }
      ids.push(...label.filter(value => value.startsWith("route:")).map(value => value.slice(6)))
      const transport = label.includes("transport") || label.includes("fetch")
      const callee = definition(n.expression)?.name
      if (transport && !ids.length) {
        const offset = callee === "sendDecision" || access(n.expression) && ["call","apply"].includes(property(n.expression)) ? 1 : 0
        ids.push(...next(n.arguments?.[offset]))
      } else if (!ids.length) {
        for (const arg of n.arguments || []) {
          if (ts.isObjectLiteralExpression(arg) || ts.isArrowFunction(arg)) continue
          ids.push(...local(arg))
        }
        if (!ids.length && ts.isCallExpression(n)) {
          for (const fn of functions(n.expression)) {
            for (const item of returns.get(fn) || []) ids.push(...local(item))
          }
        }
      }
    } else if (ts.isObjectLiteralExpression(n)) {
      for (const name of ["path", "url"]) ids.push(...field(n, name).flatMap(next))
    } else {
      if (access(n)) {
        for (const tag of roles(n)) if (tag.startsWith("route:")) ids.push(tag.slice(6))
      }
      for (const value of strings(n)) {
        const match = protocolUrl.exec(value)
        if (match) ids.push("runs." + match[1])
        if (/\/api\/codevalanche\/workspaces\/[^/?#]+\/projects\/approvals(?:[?#/]|$)/.test(value)) ids.push("workspace.projects.approvals")
        if (/^remote_pcs_(?:answer_approval|answer_question|stop|follow_run)$/.test(value)) ids.push(value)
        if (!match && value.startsWith(API_PREFIX) && !value.includes(unknown)) ids.push("path:" + value.split(/[?#]/)[0])
      }
      if (access(n) && !ids.length) ids.push(...next(n.expression))
      for (const source of initializers(n)) ids.push(...next(source))
      if (linked && ts.isIdentifier(n)) for (const decl of definition(n)?.declarations || []) {
        if (!ts.isParameter(decl) || !ts.isFunctionLike(decl.parent)) continue
        const index = decl.parent.parameters.indexOf(decl)
        for (const call of callers(decl.parent)) ids.push(...next(call.arguments[index]))
      }
    }
    const result = unique(ids).filter(id => id && !id.includes(unknown))
    addressCache.set(n, result)
    return result
  }
  function receivers(expr, seen = new Set()) {
    const n = unwrap(expr)
    if (seen.has(n)) return []
    seen.add(n)
    if (access(n)) {
      if (["bind", "apply", "call"].includes(property(n))) return receivers(n.expression, seen)
      if (property(n) === "json") return [n.expression]
    }
    if (ts.isCallExpression(n) && access(n.expression) && property(n.expression) === "bind") {
      return receivers(n.expression, seen)
    }
    const result = initializers(n).flatMap(source => receivers(source, seen))
    for (const decl of definition(n)?.declarations || []) {
      if (ts.isBindingElement(decl) && property(decl) === "json" && decl.parent.parent.initializer) result.push(decl.parent.parent.initializer)
    }
    return result
  }
  return { roles, strings, property, operationKeys, addresses, initializers, functions, callers, table, entries, unknown, phases, receivers }
}
