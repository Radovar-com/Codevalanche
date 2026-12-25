// Forward use analysis. Keep the read and the assertion as separate locations.
// An unknown result handed to an opaque helper is not proof of validation.
import { ts, access, cast, parentFunction } from "./boundary-program.mjs"

const unknown = type => type.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void)
const optional = type => type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)
const statement = node => ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)
const named = (api, fn) => api.roles(fn).some(label => label === "json" || label === "parse")
function concrete(checker, annotation) {
  if (!annotation) return false
  let type = checker.getTypeFromTypeNode(annotation)
  type = checker.getPromisedTypeOfPromise(type) ?? type
  return !unknown(type) && !(type.isUnion() && type.types.every(member => unknown(member) || optional(member)))
}
function isZod(checker, call) {
  const declaration = checker.getResolvedSignature(call)?.getDeclaration()
  return declaration && /\/node_modules\/zod\//.test(declaration.getSourceFile().fileName.replaceAll("\\", "/"))
}

export function followReads(model, api, read, generated = false) {
  const { checker, symbol, refs, pos } = model
  const queue = [read], seen = new Set(), findings = [], checked = []
  const mark = (kind, node) => findings.push({ kind, ...pos(node) })
  const follow = name => {
    if (!name || !(ts.isIdentifier(name) || access(name))) return false
    const list = refs(symbol(name))
    if (list.length > 300) {
      mark("unresolved-fanout", name)
      return false
    }
    queue.push(...list)
    return list.length > 0
  }
  function bind(decl) {
    if (!generated && concrete(checker, decl.type)) {
      mark("typed-binding", decl.type)
      return
    }
    if (ts.isObjectBindingPattern(decl.name) || ts.isArrayBindingPattern(decl.name)) {
      if (!generated) mark("unchecked-destructure", decl.name)
      for (const child of decl.name.elements) if (ts.isBindingElement(child)) bind(child)
    } else if (!follow(decl.name) && !generated) mark("unresolved-binding", decl)
  }
  function returnValue(fn) {
    if (!fn) return
    if (!generated && concrete(checker, fn.type)) {
      mark("typed-return", fn.type)
      return
    }
    if (ts.isArrowFunction(fn) && ts.isCallExpression(fn.parent)) queue.push(fn.parent)
    else {
      const calls = api.callers(fn)
      if (!calls.length && !generated) mark("unresolved-return", fn)
      queue.push(...calls)
    }
  }
  if (!generated && read.typeArguments?.length && concrete(checker, read.typeArguments[0])) mark("generic-read", read.typeArguments[0])
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const n = queue[cursor]
    if (seen.has(n)) continue
    seen.add(n)
    if (seen.size > 500) {
      mark("unresolved-flow-limit", n)
      break
    }
    const p = n.parent
    if (!p) continue
    if (cast(p) || ts.isSatisfiesExpression(p)) {
      if (p.type.getText() !== "const" && concrete(checker, p.type)) mark(ts.isSatisfiesExpression(p) ? "assumed-satisfies" : "assertion", p)
      else queue.push(p)
    } else if (ts.isParenthesizedExpression(p) || ts.isAwaitExpression(p) || ts.isNonNullExpression(p)
      || ts.isConditionalExpression(p) && p.condition !== n) queue.push(p)
    else if (ts.isBinaryExpression(p)) {
      if (p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === n) {
        const to = symbol(p.left)?.valueDeclaration
        if (!generated && concrete(checker, to?.type)) mark("typed-assignment", p)
        else if (!follow(p.left) && !generated) mark("unresolved-assignment", p)
      } else if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(p.operatorToken.kind)) queue.push(p)
      else if (!generated) mark("unchecked-operation", p)
    } else if (statement(p) && p.initializer === n) bind(p)
    else if (ts.isShorthandPropertyAssignment(p)) {
      if (!follow(p.name) && !generated) mark("unresolved-property", p)
    } else if (ts.isReturnStatement(p)) returnValue(parentFunction(p))
    else if (ts.isArrowFunction(p) && p.body === n) returnValue(p)
    else if (access(p) && p.expression === n) {
      const key = api.property(p)
      if (ts.isCallExpression(p.parent) && p.parent.expression === p && ["then", "catch", "finally"].includes(key)) {
        const call = p.parent
        if (key !== "then" || !call.arguments.length) queue.push(call)
        else {
          const callbacks = api.functions(call.arguments[0])
          if (!callbacks.length && !generated) mark("unresolved-callback", call)
          for (const func of callbacks) if (func.parameters.length) bind(func.parameters[0])
        }
      } else if (!generated) {
        mark("unchecked-member", p)
        queue.push(p)
      }
    } else if (ts.isCallExpression(p)) {
      const index = p.arguments.indexOf(n)
      if (index < 0) continue
      const fn = p.expression
      if (access(fn) && api.property(fn) === "resolve" && ts.isIdentifier(fn.expression) && fn.expression.text === "Promise") {
        queue.push(p)
      } else if (access(fn) && ["parse", "safeParse", "parseAsync", "safeParseAsync"].includes(api.property(fn)) && isZod(checker, p)) {
        checked.push(pos(p))
      } else if (!generated) {
        const methods = api.functions(fn)
        if (!methods.length || named(api, fn)) mark("unresolved-decoder", p)
        else for (const method of methods) {
          const parameter = method.parameters[index]
          if (!parameter) mark("unresolved-parameter", p)
          else bind(parameter)
        }
      }
    } else if (!generated && !ts.isTypeOfExpression(p)) mark("unresolved-use", p)
  }
  if (!generated && !findings.length && !checked.length) mark("unresolved-value", read)
  const unique = new Map(findings.map(item => [JSON.stringify(item), item]))
  return { findings: [...unique.values()], checked }
}

export function classifyRead(findings) {
  if (findings.some(item => /^(?:generic-read|typed-|assertion|assumed-)/.test(item.kind))) return "assumption"
  if (findings.some(item => item.kind.startsWith("unchecked-"))) return "unchecked"
  return findings.length ? "unresolved" : "validated"
}
