import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

export const dictationWordsCopy = {
  ar: ["حماية العبارة", "تجاهل", "تفعيل", "تبقى العبارات المحمية كما وردت في الإملاء تمامًا."],
  de: ["Ausdruck schützen", "Ignorieren", "Aktivieren", "Geschützte Ausdrücke bleiben so, wie sie erkannt wurden."],
  en: ["Protect phrase", "Ignore", "Enable", "Protected phrases stay exactly as transcribed."],
  es: ["Proteger frase", "Ignorar", "Activar", "Las frases protegidas se mantienen tal como se transcribieron."],
  fr: ["Protéger l’expression", "Ignorer", "Activer", "Les expressions protégées restent telles qu’elles ont été transcrites."],
  hi: ["वाक्यांश सुरक्षित रखें", "अनदेखा करें", "चालू करें", "सुरक्षित वाक्यांश वैसे ही रहते हैं जैसे वे सुनकर लिखे गए थे।"],
  id: ["Lindungi frasa", "Abaikan", "Aktifkan", "Frasa yang dilindungi tetap seperti hasil transkripsi."],
  it: ["Proteggi frase", "Ignora", "Attiva", "Le frasi protette restano come sono state trascritte."],
  ja: ["語句を保護", "無視", "有効にする", "保護された語句は文字起こしのまま残ります。"],
  ko: ["문구 보호", "무시", "활성화", "보호된 문구는 받아쓴 그대로 유지됩니다."],
  "pt-BR": ["Proteger expressão", "Ignorar", "Ativar", "As expressões protegidas ficam como foram transcritas."],
  ro: ["Protejează expresia", "Ignoră", "Activează", "Expresiile protejate rămân exact cum au fost transcrise."],
  ru: ["Защитить фразу", "Игнорировать", "Включить", "Защищённые фразы остаются в том виде, в котором их распознала система."],
  ta: ["சொற்றொடரைப் பாதுகாக்கவும்", "புறக்கணிக்கவும்", "இயக்கவும்", "பாதுகாக்கப்பட்ட சொற்றொடர்கள் எழுத்தாக்கியபடியே இருக்கும்."],
  tr: ["İfadeyi koru", "Yoksay", "Etkinleştir", "Korunan ifadeler yazıya döküldüğü gibi kalır."],
  vi: ["Bảo vệ cụm từ", "Bỏ qua", "Bật", "Cụm từ được bảo vệ sẽ được giữ nguyên như trong bản chép lời."],
  "zh-Hans": ["保护短语", "忽略", "启用", "受保护的短语将保留转写时的原样。"],
  "zh-Hant": ["保護詞組", "忽略", "啟用", "受保護的詞組會保留轉錄時的原樣。"],
} satisfies Record<CodevalancheUiLocaleTag, [protect: string, ignore: string, enable: string, hint: string]>
