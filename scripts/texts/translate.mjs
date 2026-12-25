// Translation through the Claude app already signed in on this computer.
// Nothing here is needed to run Codevalanche: it writes files that people review.
import { spawn } from "node:child_process"

const BATCH = 120
const PARALLEL = 4

const prompt = ({ language, glossary, texts }) => `You translate the interface of Codevalanche, a desktop app where people work with coding agents, from English into ${language.englishName} (${language.endonym}, ${language.tag}).

Write what a well-made native app in ${language.endonym} would say: short, natural, the usual computer vocabulary of that language. Not word for word.
- Keep every {placeholder}, <tag>, &entity; and [CV-...] code exactly as it is.
- Keep product names (Codevalanche, Claude, Codex, GitHub...), commands, file names and keys in Latin letters.
- "maxChars" is the room in the control. Never exceed it.
- A text given as an object is plural. Answer with an object holding exactly these forms: ${language.plurals.join(", ")}${language.plurals.includes("other") ? "" : ", other"}.
- "current" is an older translation: keep its words where they still fit the English.
- Use one word for one thing across all the texts.
${glossary ? `\nTerms already chosen for this language:\n${glossary}\n` : ""}
Answer with one JSON object and nothing else: {"<key>": "<translation>", ...}

${JSON.stringify(texts)}`

function ask(question, model) {
  return new Promise((resolve, reject) => {
    // The question travels on stdin: a command line has a length limit on Windows.
    const child = spawn("claude", ["-p", "--output-format", "text", ...(model ? ["--model", model] : [])], {
      stdio: ["pipe", "pipe", "inherit"],
      shell: process.platform === "win32",
    })
    let answer = ""
    child.stdout.setEncoding("utf8").on("data", (part) => { answer += part })
    child.on("error", (error) => reject(new Error(`the \`claude\` command did not start: ${error.message}`)))
    child.on("close", (code) => {
      const json = answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1)
      if (code !== 0) return reject(new Error(`claude ended with code ${code}`))
      try { resolve(JSON.parse(json)) } catch { reject(new Error("the answer was not JSON")) }
    })
    child.stdin.end(question)
  })
}

/** Each batch is saved as it arrives, so an interrupted run continues where it stopped. */
export async function translateWithClaude(tags, work, save, { model } = {}) {
  const jobs = tags.flatMap((tag) => {
    const job = work(tag)
    return Array.from({ length: Math.ceil(job.texts.length / BATCH) }, (_, index) => ({
      ...job,
      texts: job.texts.slice(index * BATCH, (index + 1) * BATCH),
    }))
  })
  const failed = new Set()
  await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { tag } = job.language
      try {
        const { refused } = save(tag, await ask(prompt(job), model))
        if (refused.length) failed.add(tag)
      } catch (error) {
        console.error(`${tag}: ${error.message}`)
        failed.add(tag)
      }
    }
  }))
  return [...failed]
}
