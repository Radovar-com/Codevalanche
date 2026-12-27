import { vitrinaCopy } from "./codevalancheVitrinaCopy.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

const labels = {
  ar: ["الألوان", "تعرض العينات ألوان السمة النشطة. غيّر الوضع أو اللوحة في أعلى الصفحة.", "الحالات", "مصادر لون الخطأ", "الأسطح", "النص والحدود", "لون التمييز"],
  de: ["Farben", "Die Farbfelder zeigen das aktive Design. Modus und Palette lassen sich oben ändern.", "Zustände", "Quellen der Fehlerfarbe", "Flächen", "Text und Rahmen", "Akzent"],
  en: ["Colors", "Swatches show the active theme. Change the mode or palette in the toolbar.", "States", "Error color sources", "Surfaces", "Text and borders", "Accent"],
  es: ["Colores", "Las muestras muestran el tema activo. Cambia el modo o la paleta en la barra superior.", "Estados", "Orígenes del color de error", "Superficies", "Texto y bordes", "Acento"],
  fr: ["Couleurs", "Les échantillons suivent le thème actif. Changez le mode ou la palette dans la barre d’outils.", "États", "Sources de la couleur d’erreur", "Surfaces", "Texte et bordures", "Accent"],
  hi: ["रंग", "नमूने सक्रिय थीम के रंग दिखाते हैं। ऊपर मोड या पैलेट बदलें।", "स्थितियाँ", "त्रुटि रंग के स्रोत", "सतहें", "टेक्स्ट और बॉर्डर", "एक्सेंट रंग"],
  id: ["Warna", "Sampel menunjukkan tema aktif. Ubah mode atau palet di bilah atas.", "Status", "Sumber warna kesalahan", "Permukaan", "Teks dan garis tepi", "Aksen"],
  it: ["Colori", "I campioni mostrano il tema attivo. Cambia modalità o tavolozza nella barra superiore.", "Stati", "Origini del colore di errore", "Superfici", "Testo e bordi", "Accento"],
  ja: ["カラー", "見本には現在のテーマの色が表示されます。上のバーでモードやパレットを変更できます。", "状態", "エラー色の参照元", "サーフェス", "テキストと罫線", "アクセント"],
  ko: ["색상", "견본은 현재 테마의 색상을 보여 줍니다. 상단에서 모드나 팔레트를 변경할 수 있습니다.", "상태", "오류 색상 출처", "표면", "텍스트와 테두리", "강조색"],
  "pt-BR": ["Cores", "As amostras mostram o tema ativo. Altere o modo ou a paleta na barra superior.", "Estados", "Origens da cor de erro", "Superfícies", "Texto e bordas", "Destaque"],
  ro: ["Culori", "Mostrele arată culorile temei active. Schimbă modul sau paleta din bara de sus.", "Stări", "Sursele culorii de eroare", "Suprafețe", "Text și contururi", "Accent"],
  ru: ["Цвета", "Образцы показывают цвета активной темы. Режим и палитра меняются в верхней панели.", "Состояния", "Источники цвета ошибок", "Поверхности", "Текст и границы", "Акцент"],
  ta: ["நிறங்கள்", "மாதிரிகள் செயலில் உள்ள தீமைக் காட்டும். கருவிப்பட்டியில் பயன்முறையை அல்லது வண்ணத்தட்டை மாற்றவும்.", "நிலைகள்", "பிழை நிறத்தின் மூலங்கள்", "பரப்புகள்", "உரையும் எல்லைகளும்", "முனைப்பு நிறம்"],
  tr: ["Renkler", "Örnekler etkin temanın renklerini gösterir. Modu veya paleti üst çubuktan değiştirin.", "Durumlar", "Hata renginin kaynakları", "Yüzeyler", "Metin ve kenarlıklar", "Vurgu"],
  vi: ["Màu sắc", "Các mẫu hiển thị màu của giao diện đang dùng. Đổi chế độ hoặc bảng màu ở thanh trên.", "Trạng thái", "Nguồn màu lỗi", "Bề mặt", "Văn bản và đường viền", "Màu nhấn"],
  "zh-Hans": ["颜色", "色样显示当前主题的颜色。可在顶部栏切换模式或调色板。", "状态", "错误色来源", "表面", "文本与边框", "强调色"],
  "zh-Hant": ["色彩", "色票顯示目前主題的色彩。可在頂端工具列切換模式或調色盤。", "狀態", "錯誤色來源", "表面", "文字與框線", "強調色"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, readonly [title: string, description: string, states: string, errors: string, surfaces: string, foreground: string, accent: string]>>

export function vitrinaColorsCopy(locale: CodevalancheUiLocaleTag) {
  return vitrinaCopy(labels, locale)
}
