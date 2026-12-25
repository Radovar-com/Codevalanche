// Zod offers its own error texts in about fifty languages through `z.locales`,
// and exporting the namespace carries all of them into every Studio page. The
// app translates its own messages and never asks for one, so English is enough.
module.exports = function browserZodLanguages(source) {
  if (!/^export \{ default as en \} from "\.\/en\.js";$/mu.test(source)) throw new Error('Review the Zod languages before shipping a new version')
  return 'export { default as en } from "./en.js";\n'
}
