// Input documents are shared. Neither evaluator is given the other's answer.
// Fixed answers are independent witnesses for the canonical byte comparator.
export const messageFamilies = ["peerLink", "peerReference", "peerHeading", "pasteAttachment", "pasteTurn"]

export function messageCases(seed) {
  const rows = []
  function fixed(family, examples) {
    for (const [name, input, witness] of examples) {
      rows.push({ id: family + "/fixed/" + name, family, origin: "fixed", input, messageWitness: witness })
    }
  }

  const conversationId = "cwc_a-1"
  const href = "codevalanche://conversation/cwc_a-1"
  const link = title => ({ conversationId, title })
  fixed("peerLink", [
    ["missing", { conversationId }, "[cwc_a-1](" + href + ")"],
    ["null", link(null), "[cwc_a-1](" + href + ")"],
    ["blank", link("\t\ufeff\u00a0"), "[cwc_a-1](" + href + ")"],
    ["brackets", link("[[Ș]]a[[]b]"), "[Ș a b](" + href + ")"],
    ["line", link("  中\r\n\n[]a  "), "[中 a](" + href + ")"],
    ["inside", link("a  [b]  c"), "[a   b   c](" + href + ")"],
    ["combining", link("🟨e\u0301"), "[🟨e\u0301](" + href + ")"],
    ["punctuation", link('   (x) "y"   '), '[(x) "y"](' + href + ")"],
  ])

  const end = "codevalanche://conversation/z"
  const boundary = "😀".repeat(Math.floor((2000 - end.length) / 2)) + "x".repeat((2000 - end.length) % 2) + end
  fixed("peerReference", [
    ["bare", { text: "\ufeffcwc_a-1\u2029" }, conversationId],
    ["markdown", { text: " vezi [ș](" + href + ")" }, conversationId],
    ["first", { text: href + " " + end }, conversationId],
    ["160", { text: "a".repeat(160) }, "a".repeat(160)],
    ["161", { text: "a".repeat(161) }, null],
    ["invalid", { text: "_cwc_a-1" }, null],
    ["2000", { text: boundary }, "z"],
    ["2001", { text: "x" + boundary }, null],
  ])

  const heading = title => ({ fromConversationId: conversationId, fromTitle: title })
  const line = label => 'Codevalanche: a message from the conversation "' + label + '" (' + href + ').'
  fixed("peerHeading", [
    ["empty", heading(""), line("")],
    ["quotes", heading('  a""\r\nb \t c'), line("a b c")],
    ["nbsp", heading(" \u3000a\u00a0\u00a0b\ufeff"), line("a b")],
    ["combining", heading("e\u0301\u0085x"), line("e\u0301\u0085x")],
    ["exact", heading("a".repeat(198) + "😀"), line("a".repeat(198) + "😀")],
    ["split", heading("a".repeat(199) + "😀"), line("a".repeat(199) + "\ufffd")],
    ["over", heading("b".repeat(200) + "中"), line("b".repeat(200))],
    ["joined", heading("👩‍💻\nș"), line("👩‍💻 ș")],
  ])

  const md = "pasted-context-20240229-235959.md"
  const txt = "pasted-context-20240229-235959.txt"
  fixed("pasteAttachment", [
    ["document", { fileName: md, mimeType: "text/markdown", kind: "document" }, true],
    ["legacy", { fileName: txt, mimeType: "text/plain" }, true],
    ["charset", { fileName: md, mimeType: "\ufeff TeXt/PLAIN\u00a0; charset=UTF-8" }, true],
    ["image", { fileName: md, mimeType: "text/markdown", kind: "image" }, false],
    ["type", { fileName: txt, mimeType: "text/html" }, false],
    ["digits", { fileName: md.replace("2", "２"), mimeType: "text/plain" }, false],
    ["trailing", { fileName: txt + "\n", mimeType: "text/plain" }, false],
    ["suffix", { fileName: md + ".txt", mimeType: "text/plain" }, false],
  ])

  const turn = (typed, ...pasted) => ({ typed, pasted })
  fixed("pasteTurn", [
    ["empty", turn(""), ""],
    ["typed", turn(" \ttext\r\n"), " \ttext\r\n"],
    ["only", turn("\u2028", "  ș\n", ""), "  ș\n"],
    ["order", turn("a", "b", "b", "c"), "a\n\nb\n\nb\n\nc"],
    ["spaces", turn("a", "\ufeff", "\u3000", "\u2007", "b"), "a\n\nb"],
    ["not-space", turn("", "\u0085", "\u200b"), "\u0085\n\n\u200b"],
    ["unicode", turn("👩‍💻", "e\u0301", "é"), "👩‍💻\n\ne\u0301\n\né"],
    ["binary-text", turn("\0", "\r\nend\n"), "\0\n\n\r\nend\n"],
  ])

  // Independent stream: extending these rules never shifts existing action IDs.
  let state = seed
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0)
  const pick = values => values[(next() >>> 8) % values.length]
  const words = ["[", "]", '"', "\t", "\n", "\r", "\u00a0", "\ufeff", "\u0085", "ș", "e\u0301", "中", "🟨", "👩‍💻", "\0", " "]
  const word = () => Array.from({ length: 1 + next() % 10 }, () => pick(words)).join("")
  for (let i = 0; i < 32; i++) {
    const gen = (family, input) => rows.push({ id: family + "/generated/" + i, family, origin: "generated", input })
    const id = "cwc_" + i + "-" + next().toString(36)
    const title = word() + i + word()
    gen("peerLink", { conversationId: id, title })
    gen("peerReference", { text: pick([id, "!" + id, title + " codevalanche://conversation/" + id, "[" + title + "](" + id + ")"]) })
    gen("peerHeading", { fromTitle: "x".repeat(pick([0, 189, 198, 199, 200])) + title, fromConversationId: id })
    const name = "pasted-context-202412" + String(1 + i % 28).padStart(2, "0") + "-2311" + String(i).padStart(2, "0")
    gen("pasteAttachment", { fileName: name + pick([".txt", ".md", ".MD", ".txt ", ".md🟨"]),
      mimeType: pick(["text/plain", " TEXT/Markdown ; x=ș", "text/csv"]), kind: pick(["document", "document", "image"]) })
    gen("pasteTurn", turn(title, word(), "\u2000", word(), word()))
  }
  return rows
}
