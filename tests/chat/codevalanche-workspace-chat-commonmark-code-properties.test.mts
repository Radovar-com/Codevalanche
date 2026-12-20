import assert from 'node:assert/strict'
import test from 'node:test'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { formatAssistantMessageMarkdown } from '../../app/studio/_components/chatMessageMarkdown.ts'

const parser = unified().use(remarkParse)
const gfmParser = unified().use(remarkParse).use(remarkGfm)
const deeperFenceCases = [
  ['README', 'Here is the README:\n\n```markdown\n# Acme\n\n1. Clone:\n\n    ```bash\n    git clone https://github.com/acme/acme.git\n    ```\n\n2. Configure config/acme.yaml and run src/main.ts\n```\n\nSee src/main.ts.'],
  ['Python docstring', '```python\ndef connect(url):\n    """Connect.\n\n    Example:\n        ```python\n        db = connect()\n        ```\n        See docs/database.md\n    """\n```\n\nThen open src/db.py.'],
  ['JS template', '```js\nconst body = `\n    ```bash\n    npm i\n    ```\n    Docs: docs/setup.md\n`\n```\n\nSee docs/setup.md.'],
  ['YAML heredoc', "```yaml\njobs:\n  report:\n    steps:\n      - run: |\n          cat > report.md <<'EOF'\n          ```\n          see src/app/page.tsx and https://example.com/r\n          ```\n          EOF\n```"],
  ['list md-in-md', '- README:\n  ```md\n  1. Install\n      ```\n      cat src/x.ts\n      ```\n  2. Edit src/a.ts\n  ```\n- Done src/b.ts'],
  ['TAB list marker', '-\t```sh\n\tcat src/a.ts\n\t```'],
  ['indented code', 'Example:\n\n    ```\n    x\n    ```\n    cat src/app/page.tsx\n\nThen src/b.ts'],
] as const
for (const [label, body] of deeperFenceCases) {
  test(`P11 independent GFM code oracle: ${label}`, () => {
    const before = codeValues(gfmParser.parse(body) as Node)
    assert.ok(before.length > 0)
    const output = formatAssistantMessageMarkdown(body, 'cws_fixture')
    assert.deepEqual(codeValues(gfmParser.parse(output) as Node), before)
  })
}
test('P11 closing-like indented content cannot swallow following prose links', () => {
  const output = formatAssistantMessageMarkdown(deeperFenceCases[1][1], 'cws_fixture')
  assert.ok(output.includes('[src/db.py](/studio?'))
})
type Node = { type: string; value?: string; children?: Node[] }
function codeValues(node: Node): Array<{ type: string; value: string }> {
  return [
    ...(['code', 'inlineCode'].includes(node.type) ? [{ type: node.type, value: node.value ?? '' }] : []),
    ...(node.children ?? []).flatMap(codeValues),
  ]
}
const snippets = [
  'The run failed: claude_cli_rate_limited',
  'Run-ul a esuat: claude_cli_external_agent_failed',
  'const text = "FranÃ§ais"; // src/lib/db.ts',
  'literal @@V0CMASK0@@ and https://example.test/a.ts',
  'const literal = "Äƒ Ä™"; // encoded text is deliberate code data',
]
const containers = [
  (s: string) => `\`\`\`text\n${s}\n\`\`\``,
  (s: string) => `\`\`\`\`text\n\`\`\`\n${s}\n\`\`\`\``,
  (s: string) => `    ${s}`,
  (s: string) => `> ~~~text\n> ${s}\n> ~~~`,
  (s: string) => `- item\n  - nested\n    ~~~text\n    ${s}\n    ~~~`,
  (s: string) => `Quoted \`${s}\` in prose.`,
]

for (const [index, container] of containers.entries()) {
  for (const [snippetIndex, snippet] of snippets.entries()) {
    test(`G-R08-3: CommonMark code payload stays intact, container ${index}, snippet ${snippetIndex}`, () => {
      const body = container(snippet)
      const before = codeValues(parser.parse(body) as Node)
      assert.ok(before.length > 0, 'independent parser must identify actual code')
      const after = formatAssistantMessageMarkdown(body, 'cws_fixture', { conversationId: 'cwc_fixture' })
      assert.deepEqual(codeValues(parser.parse(after) as Node), before)
    })
  }
}

test('control: prose file navigation is retained outside a code block', () => {
  const out = formatAssistantMessageMarkdown('~~~text\nsrc/inside.ts\n~~~\n\nOpen src/outside.ts.', 'cws_fixture')
  assert.ok(out.includes('[src/outside.ts](/studio?'))
  assert.deepEqual(codeValues(parser.parse(out) as Node), [{ type: 'code', value: 'src/inside.ts' }])
})

for (const ending of ['', '\n', '\r\n']) {
  test(`G-R08-3: streaming fence preserves the parsed payload with ending ${JSON.stringify(ending)}`, () => {
    const body = `\`\`\`text\nThe run failed: claude_cli_rate_limited${ending}`
    const out = formatAssistantMessageMarkdown(body, 'cws_fixture', { streaming: true })
    assert.deepEqual(codeValues(parser.parse(out) as Node), codeValues(parser.parse(body) as Node))
  })
}
