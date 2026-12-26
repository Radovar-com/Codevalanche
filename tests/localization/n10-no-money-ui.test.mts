// n10 no-money sweep (Maintainer's rule, 14 Nov 2026): the product never shows or suggests money; it
// speaks of tokens and the real percent of the plan limit only. The sweep's list, with the texts
// left as questions for Maintainer, is in transfer/n10-bani-UI/LISTA.md.
import "../helpers/codevalancheLocalizationTestBundles.mts"
import test from "node:test"
import assert from "node:assert/strict"
import { CODEVALANCHE_LOCALE_KEYS } from "../../lib/localization/codevalancheLocaleKeys.ts"
import { getCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"

const TAGS = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"] as const

// Words for money, cost, billing, payment and "free of charge" in each language. Matched without
// case. Stems are cut so every inflection of the word is caught.
const MONEY_WORDS: Readonly<Record<(typeof TAGS)[number], readonly string[]>> = {
  ar: ["مجان", "فاتور", "تكلف", "سعر", "دفع", "أموال"],
  de: ["kostenlos", "kosten", "rechnung", "abrechnung", "preis", "geld", "gratis", "bezahl", "zahle"],
  en: ["free", "cost", "bill", "charge", "price", "money", "paid", "pay "],
  es: ["gratis", "gratuit", "costo", "coste", "factur", "precio", "dinero", "paga"],
  fr: ["gratuit", "coût", "factur", "prix", "argent", "payez"],
  hi: ["बिल", "लागत", "मुफ़्त", "मुफ्त", "शुल्क", "भुगतान"],
  id: ["gratis", "biaya", "tagihan", "harga", "bayar", "dibebankan"],
  it: ["gratuit", "costo", "tariffa", "prezzo", "soldi", "fattura", "addebit", "paghi"],
  ja: ["無償", "無料", "請求", "料金", "費用", "課金"],
  ko: ["무료", "청구", "비용", "요금", "결제"],
  "pt-BR": ["grátis", "gratuit", "custo", "preço", "fatura", "cobran", "por minuto", "pague"],
  ro: ["gratuit", "cost", "factur", "preț", "bani", "plăt"],
  ru: ["бесплатн", "оплат", "стоимост", "цен", "счёт", "списани"],
  ta: ["இலவச", "கட்டண", "விலை", "செலவு", "பணம்", "ரசீது"],
  tr: ["ücret", "fatura", "maliyet", "fiyat", "öde"],
  vi: ["miễn phí", "phí", "giá", "hóa đơn", "trả theo"],
  "zh-Hans": ["免费", "计费", "费用", "付费", "价格", "账单"],
  "zh-Hant": ["免費", "計費", "費用", "付費", "價格", "帳單"],
}

// The texts this sweep rewrote: none of them may name money in any language.
const REWRITTEN_KEYS = [
  "studio.remaining.voice.freePoint",
  "studio.remaining.voice.lead",
  "settings.voice.provider.openai.note",
] as const

function textOf(tag: string, key: string): string {
  const value = getCodevalancheLocaleBundle(tag as never)!.messages[key]
  assert.equal(typeof value, "string", `${tag} ${key} is a plain text`)
  return value as string
}

test("n10_bani_the_rewritten_texts_name_no_money_in_any_language", () => {
  const found: string[] = []
  for (const tag of TAGS)
    for (const key of REWRITTEN_KEYS) {
      const text = textOf(tag, key).toLocaleLowerCase(tag)
      for (const word of MONEY_WORDS[tag]) if (text.includes(word)) found.push(`${tag} ${key}: "${word}"`)
    }
  assert.deepEqual(found, [])
})

// The texts that still name money in English are only the ones LISTA.md leaves as questions for
// Maintainer. A new text that names money fails here until it is rewritten or added to the questions.
const QUESTIONS_FOR_MAINTAINER = [
  "settings.feedback.categories.accountProvider.description",
  // The maintainer's mandate of 22 Dec 2026 (F09) asks for these words: "Cost unavailable" where no price is verified; it names no amount.
  "studio.coordinator.usage.noCost",
  "studio.offline.summary",
  "studio.offline.summaryWithTime",
  "studio.projects.resources.costUnknown",
  "studio.runStatus.failureNoCredit",
  "studio.runStatus.failureProviderNoCredit",
  "studio.onboarding.models.apiKey.body",
  // "an activity figure, not a bill": it says tokens are not money; codevalanche-profile-settings pins it.
  "studio.profile.tile.tokensHelp",
] as const

test("n10_bani_english_names_money_only_in_the_texts_left_as_questions", () => {
  const money = /\$\s?\d|€|£|¥|\busd\b|\beur\b|\blei\b|\bdollars?\b|\beuros?\b|\bprices?\b|\bpricing\b|\bcheap|\bexpensive|\bmoney\b|\bbill(?:s|ed|ing)?\b|\bcosts?\b|\bcredit\b|\bpay\b|\bpaid\b|\bfree of charge\b|per-minute/iu
  const en = getCodevalancheLocaleBundle("en")!.messages
  const naming = CODEVALANCHE_LOCALE_KEYS.filter(key => typeof en[key] === "string" && money.test(en[key] as string))
  assert.deepEqual([...naming].sort(), [...QUESTIONS_FOR_MAINTAINER].sort())
})
