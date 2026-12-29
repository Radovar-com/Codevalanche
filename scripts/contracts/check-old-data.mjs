// Data saved by older versions, answered by the real engine and read by the real Studio readers.
// The Rust tests over tests/fixtures/old-data/profile.json print the replies; this script reads that
// output from standard input. A reader stricter than what is already on people's disks turns it red.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { readSidebarConversations } from "../../lib/codevalanche/workspace/readSidebarConversations.ts"
import { readPluginRegistry } from "../../lib/desktop/plugins/readPluginSnapshot.ts"
import {
  isBootstrapProject, readBootstrapProjects, readCreatedProject, readProjectDirectory, readProjectRename,
} from "../../lib/generated/contracts/workspace-routes/project-reads.ts"

const shapes = JSON.parse(readFileSync(new URL("../../tests/fixtures/old-data/profile.json", import.meta.url), "utf8"))
const ids = rows => rows?.map(row => row.id)

const readers = {
  projects({ id, body }) {
    const directory = readProjectDirectory(body)
    assert.deepEqual([ids(directory?.workspaces), directory?.incomplete], [[id], false])
  },
  start({ id, body }) {
    assert.deepEqual(ids(readBootstrapProjects(body)?.listed), [id])
    assert.equal(isBootstrapProject({ ok: true, ...body.studioSelection }, id), true)
  },
  open({ id, body }) {
    assert.equal(isBootstrapProject(body, id), true)
  },
  async rename({ id, body }) {
    assert.equal((await readProjectRename(Response.json(body), id, "Renamed")).ok, true)
  },
  async create({ id, body }) {
    const created = await readCreatedProject(Response.json(body, { status: 201 }))
    assert.equal(created.ok && created.workspace.id, id)
  },
  conversations({ id, case: name, body }) {
    const page = readSidebarConversations(body.reply, body.workspaceId)
    assert.deepEqual([page.ok, page.incomplete], [true, false])
    assert.equal(page.conversations.find(row => row.id === id)?.title, name)
  },
  async plugins({ names, body }) {
    const page = await readPluginRegistry(Response.json(body), body.workspaceId)
    assert.equal(page?.incomplete, false)
    for (const name of names) assert.ok(page.snapshot.registry.entries.some(row => row.name === name.trim()), name)
  },
}

const expected = [
  ...[...shapes.projects, ...shapes.projectModels].flatMap(row => ["projects", "start", "open", "rename"].map(read => read + ": " + row.case)),
  "create: a new project without a description",
  ...shapes.conversations.map(row => "conversations: " + row.case),
  "plugins: imported servers",
]
const marker = "CV_OLD_DATA "
const replies = readFileSync(0, "utf8").split(/\r?\n/u).filter(line => line.startsWith(marker))
  .map(line => JSON.parse(line.slice(marker.length)))
// A case that stopped being printed is a case that nobody reads any more.
assert.deepEqual(replies.map(row => row.read + ": " + row.case).sort(), expected.sort())
const refused = []
for (const reply of replies) {
  try {
    await readers[reply.read](reply)
  } catch (error) {
    refused.push(reply.read + ": " + reply.case + "\n  " + error.message.split("\n").slice(0, 6).join("\n  "))
  }
}
assert.equal(refused.length, 0, "Saved data refused by the Studio:\n" + refused.join("\n"))
console.log(JSON.stringify({ ok: true, replies: replies.length }))
