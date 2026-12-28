// Generate only the native envelope. Nested documents, including incomplete
// lists with recoverable rows, continue through the existing Studio readers.
import assert from "node:assert/strict"

function check(value, shape) {
  if (shape.anyOf) return "(" + shape.anyOf.map(item => check(value, item)).join(" || ") + ")"
  // A saved value the engine passes on as it was written: the reader of that field judges it.
  if (Object.keys(shape).length === 0) return "true"
  if (Object.hasOwn(shape, "const")) return value + " === " + JSON.stringify(shape.const)
  if (Array.isArray(shape.type)) {
    return "(" + shape.type.map(type => check(value, { ...shape, type })).join(" || ") + ")"
  }
  switch (shape.type) {
    case "null": return value + " === null"
    case "boolean":
    case "string": return "typeof " + value + " === " + JSON.stringify(shape.type)
    case "integer":
      assert.equal(shape.minimum, 0)
      return "count(" + value + ")"
    case "object": {
      assert.equal(shape.additionalProperties, true)
      const fields = Object.entries(shape.properties ?? {}).flatMap(([key, field]) => {
        const path = value + "[" + JSON.stringify(key) + "]"
        const valid = check(path, field)
        if (valid === "true") return []
        return shape.required.includes(key) ? valid : "(" + path + " === undefined || " + valid + ")"
      })
      return fields.length ? "(record(" + value + ") && " + fields.join(" && ") + ")" : "record(" + value + ")"
    }
    case "array":
      if (shape.items.type === "object" && !shape.items.properties) return "Array.isArray(" + value + ")"
      return "(Array.isArray(" + value + ") && " + value + ".every(item => " + check("item", shape.items) + "))"
    default: throw Error("Unsupported conversation field " + JSON.stringify(shape))
  }
}

export function renderConversationGuards(cases) {
  const goal = cases.find(item => item.case === "read_goals").response.properties.goals.items
  const summary = cases.find(item => item.case === "list_full").response.properties.conversations.items
  // Older activity-only lists have no title. A full Studio row still needs one.
  const activity = { ...summary, required: summary.required.filter(key => key !== "title") }
  const lines = [
    "type Case = keyof ConversationHttpReplies",
    "const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0",
    "const record = (value: unknown): value is Record<string, unknown> =>",
    "  !!value && typeof value === 'object' && !Array.isArray(value)",
    "",
    "type ConversationRow = ConversationHttpReplies['list_full']['body']['conversations'][number]",
    "export function isConversationListRow(value: unknown): value is ConversationRow & Record<string, unknown> {",
    "  return isConversationActivityRow(value) && " + check("value.title", summary.properties.title),
    "}",
    "",
    "export function isConversationActivityRow(value: unknown): value is Partial<ConversationRow> & Record<string, unknown> {",
    "  return " + check("value", activity),
    "}",
    "",
    "export function isConversationGoal(value: unknown): value is ConversationHttpReplies['read_goals']['body']['goals'][number] {",
    "  return " + check("value", goal),
    "}",
    "",
    "// A caller may allow absent historical fields. Supplied fields must still have their declared type.",
    "// The goal reader validates individual rows so it can retain good neighbors.",
    "export function conversationEnvelope<K extends Case>(",
    "  name: K, status: number | undefined, body: unknown, optional: readonly (keyof ConversationHttpReplies[K]['body'])[] = [],",
    "): boolean {",
    "  const expected = conversationHttpReplies[name].status",
    "  if ((status !== undefined && status !== expected) || !record(body)) return false",
    "  if (expected < 300 && (body.error != null || body.errorCode != null || body.code != null || body.errorInfo != null)) return false",
    "  const omitted = (key: string) => body[key] === undefined && optional.some(field => field === key)",
    "  switch (name) {",
  ]
  for (const { case: name, response } of cases) {
    assert.equal(response.type, "object")
    assert.equal(response.additionalProperties, false)
    assert.deepEqual(Object.keys(response.properties).sort(), response.required.toSorted())
    const checks = Object.entries(response.properties).map(([field, shape]) => {
      const key = JSON.stringify(field)
      const path = "body[" + key + "]"
      const valid = field === "goals" || field === "conversations" ? "Array.isArray(" + path + ")"
        : field === "goal" ? "isConversationGoal(" + path + ")"
        : field === "activeGoal" && shape.anyOf ? "(" + path + " === null || isConversationGoal(" + path + "))"
        : check(path, shape)
      return "(omitted(" + key + ") || " + valid + ")"
    })
    lines.push('    case "' + name + '": return ' + checks.join("\n      && "))
  }
  lines.push("    default: return false", "  }", "}", "")
  return lines.join("\n")
}
