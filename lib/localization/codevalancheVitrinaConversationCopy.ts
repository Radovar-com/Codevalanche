import { vitrinaCopy } from "./codevalancheVitrinaCopy.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

type ConversationCopy = readonly [title: string, note: string, reset: string, received: string]

const copy = {
  ar: ["مكوّنات المحادثة", "مكوّنات Studio ببيانات تجريبية محلية.", "إعادة تعيين المعاينة", "تم تسجيل الاختيار في المعاينة."],
  de: ["Bausteine der Unterhaltung", "Studio-Komponenten mit lokalen Beispieldaten.", "Vorschau zurücksetzen", "Auswahl in der Vorschau erfasst."],
  en: ["Conversation components", "Studio components with local sample data.", "Reset preview", "Selection recorded in the preview."],
  es: ["Componentes de conversación", "Componentes de Studio con datos de ejemplo locales.", "Restablecer vista previa", "Selección registrada en la vista previa."],
  fr: ["Composants de conversation", "Composants de Studio avec des données de démonstration locales.", "Réinitialiser l’aperçu", "Sélection enregistrée dans l’aperçu."],
  hi: ["बातचीत के घटक", "स्थानीय नमूना डेटा के साथ Studio के घटक।", "प्रीव्यू रीसेट करें", "चयन प्रीव्यू में दर्ज हुआ।"],
  id: ["Komponen percakapan", "Komponen Studio dengan data contoh lokal.", "Atur ulang pratinjau", "Pilihan dicatat di pratinjau."],
  it: ["Componenti della conversazione", "Componenti di Studio con dati di esempio locali.", "Reimposta anteprima", "Selezione registrata nell’anteprima."],
  ja: ["会話コンポーネント", "ローカルのサンプルデータを使った Studio コンポーネント。", "プレビューをリセット", "選択がプレビューに記録されました。"],
  ko: ["대화 구성 요소", "로컬 예제 데이터를 사용하는 Studio 구성 요소입니다.", "미리보기 초기화", "선택 내용이 미리보기에 기록되었습니다."],
  "pt-BR": ["Componentes da conversa", "Componentes do Studio com dados de exemplo locais.", "Redefinir prévia", "Seleção registrada na visualização."],
  ro: ["Componente de conversație", "Componentele din Studio, cu date demonstrative locale.", "Resetează previzualizarea", "Alegerea a fost înregistrată în previzualizare."],
  ru: ["Компоненты беседы", "Компоненты Studio с локальными демонстрационными данными.", "Сбросить предпросмотр", "Выбор сохранён в предпросмотре."],
  ta: ["உரையாடல் கூறுகள்", "உள்ளூர் மாதிரித் தரவுடன் Studio கூறுகள்.", "முன்னோட்டத்தை மீட்டமைக்கவும்", "தேர்வு முன்னோட்டத்தில் பதிவு செய்யப்பட்டது."],
  tr: ["Sohbet bileşenleri", "Yerel örnek verilerle Studio bileşenleri.", "Önizlemeyi sıfırla", "Seçim önizlemeye kaydedildi."],
  vi: ["Thành phần cuộc trò chuyện", "Thành phần Studio với dữ liệu mẫu cục bộ.", "Đặt lại bản xem trước", "Lựa chọn đã được ghi trong bản xem trước."],
  "zh-Hans": ["对话组件", "使用本地示例数据的 Studio 组件。", "重置预览", "选择已记录在预览中。"],
  "zh-Hant": ["對話元件", "使用本機範例資料的 Studio 元件。", "重設預覽", "選擇已記錄在預覽中。"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, ConversationCopy>>

export function vitrinaConversationCopy(locale: CodevalancheUiLocaleTag) {
  const [title, note, reset, received] = vitrinaCopy(copy, locale)
  return { title, note, reset, received }
}
