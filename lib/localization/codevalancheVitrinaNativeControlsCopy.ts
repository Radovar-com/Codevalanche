import { vitrinaCopy } from "./codevalancheVitrinaCopy.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

const copy = {
  ar: ["عناصر تحكم متخصصة", "جرّب عناصر Studio الفعلية باستخدام بيانات محلية في المعرض."],
  de: ["Spezielle Bedienelemente", "Teste die Bedienelemente aus Studio mit lokalen Beispieldaten."],
  en: ["Specialized controls", "Try the controls used in Studio with local example data."],
  es: ["Controles especializados", "Prueba los controles de Studio con datos de ejemplo locales."],
  fr: ["Commandes spécialisées", "Essayez les commandes de Studio avec des données de démonstration locales."],
  hi: ["विशेष नियंत्रण", "स्थानीय नमूना डेटा के साथ Studio के नियंत्रण आज़माएँ।"],
  id: ["Kontrol khusus", "Coba kontrol Studio dengan data contoh lokal."],
  it: ["Controlli specializzati", "Prova i controlli di Studio con dati di esempio locali."],
  ja: ["専用コントロール", "ローカルのサンプルデータで Studio のコントロールを試せます。"],
  ko: ["특수 컨트롤", "로컬 예제 데이터로 Studio에서 사용하는 컨트롤을 사용해 보세요."],
  "pt-BR": ["Controles especializados", "Experimente os controles do Studio com dados de exemplo locais."],
  ro: ["Controale specializate", "Încearcă piesele folosite în Studio, cu date de probă locale."],
  ru: ["Специальные элементы управления", "Попробуйте элементы Studio на локальных примерах."],
  ta: ["சிறப்புக் கட்டுப்பாடுகள்", "Studio-வில் பயன்படுத்தப்படும் கட்டுப்பாடுகளை உள்ளூர் மாதிரித் தரவுடன் முயன்று பார்க்கவும்."],
  tr: ["Özel denetimler", "Studio denetimlerini yerel örnek verilerle deneyin."],
  vi: ["Điều khiển chuyên biệt", "Thử các điều khiển của Studio với dữ liệu mẫu cục bộ."],
  "zh-Hans": ["专用控件", "使用本地示例数据试用 Studio 中的控件。"],
  "zh-Hant": ["專用控制項", "使用本機範例資料試用 Studio 中的控制項。"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, readonly [title: string, description: string]>>

export function vitrinaNativeControlsCopy(locale: CodevalancheUiLocaleTag) {
  const [title, description] = vitrinaCopy(copy, locale)
  return { title, description }
}
