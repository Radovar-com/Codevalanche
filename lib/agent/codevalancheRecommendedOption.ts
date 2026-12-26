/**
 * The option an agent recommends. Claude Code, Codex and OpenCode have no field for it: they tell the
 * model to end the label with "(Recommended)", and a model that asks in the person's language
 * translates the word. The label itself stays as the agent wrote it, because the agent gets it back as the
 * answer; only what is shown changes: the words without the ending, and a mark.
 * Only an ending in brackets counts, so an option that merely speaks of a recommendation is never marked.
 */
const RECOMMENDED_WORDS = [
  "recommended", "recomandat", "recomandată", "recomandate", "empfohlen", "recommandé", "recommandée", "recomendado", "recomendada",
  "consigliato", "consigliata", "raccomandato", "raccomandata", "önerilen", "önerilir", "disarankan", "direkomendasikan",
  "được đề xuất", "đề xuất", "khuyến nghị", "khuyên dùng", "рекомендуется", "рекомендовано", "рекомендуемый", "рекомендуемое", "рекомендую",
  "おすすめ", "推奨", "推荐", "推薦", "建議", "建议", "추천", "권장", "موصى به", "موصى بها", "مستحسن", "अनुशंसित", "सुझाया गया", "सुझाव",
]
const words = new Set(RECOMMENDED_WORDS.map((word) => word.normalize("NFC")))
const ENDING = /^([\s\S]*\S)\s*[(（[【]\s*([^()（）[\]【】]+?)\s*[)）\]】]$/u

type CodevalancheRecommendedOption = { readonly label: string; readonly recommended: boolean }

export function readCodevalancheRecommendedOption(label: string): CodevalancheRecommendedOption {
  const match = ENDING.exec(label.trim())
  return match && words.has(match[2]!.normalize("NFC").toLowerCase())
    ? { label: match[1]!, recommended: true }
    : { label, recommended: false }
}
