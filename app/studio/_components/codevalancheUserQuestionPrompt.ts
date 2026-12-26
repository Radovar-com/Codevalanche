import { translateCodevalancheStudio } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * The words a question card shows. A harness can ask without wording its
 * question (ZCode's AskUserQuestion): the native runtime then sends an empty
 * prompt with `promptCode: "unworded"`, and the card says so in the person's
 * language instead of showing nothing or an English stand-in.
 */
export function readCodevalancheUserQuestionPrompt(
  question: { readonly prompt?: unknown; readonly promptCode?: unknown },
  translate: (key: "studio.runCard.question.unworded") => string = translateCodevalancheStudio,
): string {
  const prompt = typeof question.prompt === "string" ? question.prompt.trim() : ""
  return prompt || (question.promptCode === "unworded" ? translate("studio.runCard.question.unworded") : "")
}
