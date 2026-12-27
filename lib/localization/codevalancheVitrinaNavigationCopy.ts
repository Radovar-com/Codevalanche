import { vitrinaCopy } from "./codevalancheVitrinaCopy.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

const fields = ["sections", "search", "empty", "basics", "agents", "voice", "confirm", "choices", "status", "progress", "cards"] as const
type Labels<Fields extends readonly string[]> = { [K in keyof Fields]: string }

const labels = {
  en: ["Vitrina sections", "Find a section or example", "No matching sections or examples", "Basics", "Agents at work", "Voice mode", "Actions that confirm", "Choosing", "Status and messages", "Numbers and progress", "Cards"],
  ro: ["Secțiunile Vitrinei", "Caută o secțiune sau un exemplu", "Nicio secțiune sau niciun exemplu găsit", "Elemente de bază", "Agenți la lucru", "Mod vocal", "Acțiuni cu confirmare", "Opțiuni și selecție", "Stări și mesaje", "Numere și progres", "Carduri"],
  ar: ["أقسام Vitrina", "ابحث عن قسم أو مثال", "لا توجد أقسام أو أمثلة مطابقة", "الأساسيات", "الوكلاء أثناء العمل", "الوضع الصوتي", "إجراءات التأكيد", "الاختيار", "الحالات والرسائل", "الأرقام والتقدّم", "البطاقات"],
  de: ["Vitrina-Abschnitte", "Abschnitt oder Beispiel suchen", "Keine passenden Abschnitte oder Beispiele", "Grundelemente", "Agenten bei der Arbeit", "Sprachmodus", "Aktionen mit Bestätigung", "Auswahl", "Status und Meldungen", "Zahlen und Fortschritt", "Karten"],
  es: ["Secciones de Vitrina", "Buscar una sección o un ejemplo", "No hay secciones ni ejemplos coincidentes", "Elementos básicos", "Agentes en acción", "Modo de voz", "Acciones con confirmación", "Selección", "Estados y mensajes", "Números y progreso", "Tarjetas"],
  fr: ["Sections de Vitrina", "Rechercher une section ou un exemple", "Aucune section ni aucun exemple correspondant", "Éléments de base", "Agents en action", "Mode vocal", "Actions avec confirmation", "Sélection", "États et messages", "Nombres et progression", "Cartes"],
  hi: ["Vitrina के सेक्शन", "सेक्शन या उदाहरण खोजें", "कोई मेल खाता सेक्शन या उदाहरण नहीं", "बुनियादी तत्व", "काम करते एजेंट", "वॉइस मोड", "पुष्टि वाली कार्रवाइयाँ", "चयन", "स्थिति और संदेश", "संख्या और प्रगति", "कार्ड"],
  id: ["Bagian Vitrina", "Cari bagian atau contoh", "Tidak ada bagian atau contoh yang cocok", "Dasar", "Agen sedang bekerja", "Mode suara", "Tindakan dengan konfirmasi", "Pilihan", "Status dan pesan", "Angka dan kemajuan", "Kartu"],
  it: ["Sezioni di Vitrina", "Cerca una sezione o un esempio", "Nessuna sezione o esempio corrispondente", "Elementi di base", "Agenti al lavoro", "Modalità vocale", "Azioni con conferma", "Selezione", "Stati e messaggi", "Numeri e avanzamento", "Schede"],
  ja: ["Vitrina のセクション", "セクションやサンプルを検索", "一致するセクションやサンプルはありません", "基本要素", "作業中のエージェント", "音声モード", "確認が必要な操作", "選択", "ステータスとメッセージ", "数値と進行状況", "カード"],
  ko: ["Vitrina 섹션", "섹션 또는 예제 검색", "일치하는 섹션이나 예제가 없습니다", "기본 요소", "작업 중인 에이전트", "음성 모드", "확인하는 작업", "선택", "상태 및 메시지", "숫자 및 진행 상황", "카드"],
  "pt-BR": ["Seções da Vitrina", "Buscar seção ou exemplo", "Nenhuma seção ou exemplo encontrado", "Elementos básicos", "Agentes em execução", "Modo de voz", "Ações com confirmação", "Seleção", "Status e mensagens", "Números e progresso", "Cartões"],
  ru: ["Разделы Vitrina", "Найти раздел или пример", "Нет подходящих разделов или примеров", "Основные элементы", "Агенты в работе", "Голосовой режим", "Действия с подтверждением", "Выбор", "Состояния и сообщения", "Числа и ход работы", "Карточки"],
  ta: ["Vitrina பிரிவுகள்", "பிரிவை அல்லது எடுத்துக்காட்டைத் தேடவும்", "பொருந்தும் பிரிவுகளோ எடுத்துக்காட்டுகளோ இல்லை", "அடிப்படைகள்", "வேலை செய்யும் ஏஜென்ட்கள்", "குரல் பயன்முறை", "உறுதிப்படுத்தும் செயல்கள்", "தேர்ந்தெடுத்தல்", "நிலையும் செய்திகளும்", "எண்களும் முன்னேற்றமும்", "கார்டுகள்"],
  tr: ["Vitrina bölümleri", "Bölüm veya örnek ara", "Eşleşen bölüm veya örnek yok", "Temel öğeler", "Çalışan ajanlar", "Ses modu", "Onay gerektiren işlemler", "Seçim", "Durum ve mesajlar", "Sayılar ve ilerleme", "Kartlar"],
  vi: ["Các mục trong Vitrina", "Tìm mục hoặc ví dụ", "Không tìm thấy mục hoặc ví dụ phù hợp", "Thành phần cơ bản", "Tác nhân đang làm việc", "Chế độ giọng nói", "Thao tác cần xác nhận", "Lựa chọn", "Trạng thái và thông báo", "Số liệu và tiến độ", "Thẻ"],
  "zh-Hans": ["Vitrina 章节", "查找章节或示例", "找不到匹配的章节或示例", "基础元素", "智能体工作状态", "语音模式", "需要确认的操作", "选择", "状态和消息", "数字和进度", "卡片"],
  "zh-Hant": ["Vitrina 章節", "尋找章節或範例", "找不到相符的章節或範例", "基本元素", "代理運作中", "語音模式", "需要確認的操作", "選擇", "狀態與訊息", "數字與進度", "卡片"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, Labels<typeof fields>>>

export function vitrinaNavigationCopy(locale: CodevalancheUiLocaleTag) {
  return Object.fromEntries(fields.map((field, index) => [field, vitrinaCopy(labels, locale)[index]])) as Record<typeof fields[number], string>
}
