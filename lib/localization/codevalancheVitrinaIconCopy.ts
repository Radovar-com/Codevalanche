import { vitrinaCopy } from "./codevalancheVitrinaCopy.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

const fields = ["title", "search", "clear", "size", "filter", "all", "light", "dark", "copy", "copied", "copyFailed", "empty", "next", "previous", "project", "loadError", "retry", "loading", "files"] as const
const categoryKeys = ["navigation", "composer", "files-git", "approvals-status", "actions", "media-voice", "ai-agent", "system"] as const
type Labels<Keys extends readonly string[]> = { [Index in keyof Keys]: string }

const labels = {
  en: ["Icons", "Search icons", "Clear search", "Icon size", "Category", "All categories", "Light", "Dark", "Copy import", "Copied", "Could not copy", "No matching icons", "Next", "Previous", "Project icons", "Could not load project icons", "Try again", "Loading project icons", "Files using this icon"],
  ro: ["Iconițe", "Caută iconițe", "Șterge căutarea", "Dimensiunea iconiței", "Categorie", "Toate categoriile", "Luminos", "Întunecat", "Copiază importul", "Copiat", "Importul nu a putut fi copiat", "Nicio iconiță găsită", "Înainte", "Înapoi", "Iconițe de proiect", "Iconițele de proiect nu s-au putut încărca", "Încearcă din nou", "Se încarcă iconițele de proiect", "Fișiere care folosesc iconița"],
  de: ["Symbole", "Symbole suchen", "Suche löschen", "Symbolgröße", "Kategorie", "Alle Kategorien", "Hell", "Dunkel", "Import kopieren", "Kopiert", "Kopieren fehlgeschlagen", "Keine passenden Symbole", "Weiter", "Zurück", "Projektsymbole", "Projektsymbole konnten nicht geladen werden", "Erneut versuchen", "Projektsymbole werden geladen", "Dateien mit diesem Symbol"],
  fr: ["Icônes", "Rechercher des icônes", "Effacer la recherche", "Taille des icônes", "Catégorie", "Toutes les catégories", "Clair", "Sombre", "Copier l’import", "Copié", "Impossible de copier", "Aucune icône trouvée", "Suivant", "Précédent", "Icônes de projet", "Impossible de charger les icônes de projet", "Réessayer", "Chargement des icônes de projet", "Fichiers utilisant cette icône"],
  es: ["Iconos", "Buscar iconos", "Borrar búsqueda", "Tamaño del icono", "Categoría", "Todas las categorías", "Claro", "Oscuro", "Copiar importación", "Copiado", "No se pudo copiar", "No se encontraron iconos", "Siguiente", "Anterior", "Iconos de proyecto", "No se pudieron cargar los iconos de proyecto", "Reintentar", "Cargando iconos de proyecto", "Archivos que usan este icono"],
  it: ["Icone", "Cerca icone", "Cancella ricerca", "Dimensione icona", "Categoria", "Tutte le categorie", "Chiaro", "Scuro", "Copia importazione", "Copiato", "Impossibile copiare", "Nessuna icona trovata", "Avanti", "Indietro", "Icone di progetto", "Impossibile caricare le icone di progetto", "Riprova", "Caricamento delle icone di progetto", "File che usano questa icona"],
  "pt-BR": ["Ícones", "Buscar ícones", "Limpar busca", "Tamanho do ícone", "Categoria", "Todas as categorias", "Claro", "Escuro", "Copiar importação", "Copiado", "Não foi possível copiar", "Nenhum ícone encontrado", "Próxima", "Anterior", "Ícones de projeto", "Não foi possível carregar os ícones de projeto", "Tentar novamente", "Carregando ícones de projeto", "Arquivos que usam este ícone"],
  ru: ["Значки", "Поиск значков", "Очистить поиск", "Размер значка", "Категория", "Все категории", "Светлая", "Тёмная", "Копировать импорт", "Скопировано", "Не удалось скопировать", "Значки не найдены", "Далее", "Назад", "Значки проектов", "Не удалось загрузить значки проектов", "Повторить", "Загрузка значков проектов", "Файлы с этим значком"],
  ta: ["ஐகான்கள்", "ஐகான்களைத் தேடவும்", "தேடலை அழிக்கவும்", "ஐகானின் அளவு", "வகை", "எல்லா வகைகளும்", "வெளிர்", "இருண்ட", "import வரியை நகலெடுக்கவும்", "நகலெடுக்கப்பட்டது", "நகலெடுக்க முடியவில்லை", "பொருந்தும் ஐகான்கள் இல்லை", "அடுத்து", "முந்தையது", "புராஜெக்ட் ஐகான்கள்", "புராஜெக்ட் ஐகான்களை ஏற்ற முடியவில்லை", "மீண்டும் முயற்சிக்கவும்", "புராஜெக்ட் ஐகான்களை ஏற்றுகிறது", "இந்த ஐகானைப் பயன்படுத்தும் கோப்புகள்"],
  tr: ["Simgeler", "Simge ara", "Aramayı temizle", "Simge boyutu", "Kategori", "Tüm kategoriler", "Açık", "Koyu", "İçe aktarmayı kopyala", "Kopyalandı", "Kopyalanamadı", "Simge bulunamadı", "Sonraki", "Önceki", "Proje simgeleri", "Proje simgeleri yüklenemedi", "Yeniden dene", "Proje simgeleri yükleniyor", "Bu simgeyi kullanan dosyalar"],
  ar: ["الأيقونات", "ابحث عن أيقونات", "مسح البحث", "حجم الأيقونة", "الفئة", "كل الفئات", "فاتح", "داكن", "نسخ سطر الاستيراد", "تم النسخ", "تعذر النسخ", "لم يتم العثور على أيقونات", "التالي", "السابق", "أيقونات المشاريع", "تعذر تحميل أيقونات المشاريع", "حاول مرة أخرى", "جارٍ تحميل أيقونات المشاريع", "ملفات تستخدم هذه الأيقونة"],
  hi: ["आइकन", "आइकन खोजें", "खोज साफ़ करें", "आइकन का आकार", "श्रेणी", "सभी श्रेणियाँ", "लाइट", "डार्क", "इंपोर्ट स्टेटमेंट कॉपी करें", "कॉपी किया गया", "कॉपी नहीं हो सका", "कोई आइकन नहीं मिला", "अगला", "पिछला", "प्रोजेक्ट आइकन", "प्रोजेक्ट आइकन लोड नहीं हो सके", "फिर से कोशिश करें", "प्रोजेक्ट आइकन लोड हो रहे हैं", "इस आइकन वाली फ़ाइलें"],
  id: ["Ikon", "Cari ikon", "Hapus pencarian", "Ukuran ikon", "Kategori", "Semua kategori", "Terang", "Gelap", "Salin impor", "Disalin", "Tidak dapat menyalin", "Tidak ada ikon yang cocok", "Berikutnya", "Sebelumnya", "Ikon proyek", "Ikon proyek tidak dapat dimuat", "Coba lagi", "Memuat ikon proyek", "File yang memakai ikon ini"],
  vi: ["Biểu tượng", "Tìm biểu tượng", "Xóa tìm kiếm", "Cỡ biểu tượng", "Danh mục", "Tất cả danh mục", "Sáng", "Tối", "Sao chép lệnh nhập", "Đã sao chép", "Không thể sao chép", "Không tìm thấy biểu tượng", "Tiếp", "Trước", "Biểu tượng dự án", "Không thể tải biểu tượng dự án", "Thử lại", "Đang tải biểu tượng dự án", "Tệp dùng biểu tượng này"],
  ja: ["アイコン", "アイコンを検索", "検索をクリア", "アイコンサイズ", "カテゴリ", "すべてのカテゴリ", "ライト", "ダーク", "インポートをコピー", "コピーしました", "コピーできませんでした", "アイコンが見つかりません", "次へ", "前へ", "プロジェクトアイコン", "プロジェクトアイコンを読み込めませんでした", "再試行", "プロジェクトアイコンを読み込み中", "このアイコンを使うファイル"],
  ko: ["아이콘", "아이콘 검색", "검색 지우기", "아이콘 크기", "카테고리", "모든 카테고리", "라이트", "다크", "import 문 복사", "복사됨", "복사할 수 없음", "일치하는 아이콘 없음", "다음", "이전", "프로젝트 아이콘", "프로젝트 아이콘을 불러올 수 없음", "다시 시도", "프로젝트 아이콘 불러오는 중", "이 아이콘을 쓰는 파일"],
  "zh-Hans": ["图标", "搜索图标", "清除搜索", "图标大小", "类别", "所有类别", "浅色", "深色", "复制导入语句", "已复制", "无法复制", "未找到图标", "下一页", "上一页", "项目图标", "无法加载项目图标", "重试", "正在加载项目图标", "使用此图标的文件"],
  "zh-Hant": ["圖示", "搜尋圖示", "清除搜尋", "圖示大小", "類別", "所有類別", "淺色", "深色", "複製匯入語句", "已複製", "無法複製", "找不到圖示", "下一頁", "上一頁", "專案圖示", "無法載入專案圖示", "重試", "正在載入專案圖示", "使用此圖示的檔案"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, Labels<typeof fields>>>

const categories = {
  en: ["Navigation", "Composer", "Files & Git", "Approvals & status", "Actions", "Media & voice", "AI & agents", "System"],
  ro: ["Navigare", "Caseta de mesaj", "Fișiere și Git", "Aprobări și stări", "Acțiuni", "Media și voce", "AI și agenți", "Sistem"],
  de: ["Navigation", "Eingabefeld", "Dateien und Git", "Freigaben und Status", "Aktionen", "Medien und Sprache", "KI und Agenten", "System"],
  fr: ["Navigation", "Zone de saisie", "Fichiers et Git", "Autorisations et états", "Actions", "Médias et voix", "IA et agents", "Système"],
  es: ["Navegación", "Cuadro de mensaje", "Archivos y Git", "Aprobaciones y estados", "Acciones", "Multimedia y voz", "IA y agentes", "Sistema"],
  it: ["Navigazione", "Casella del messaggio", "File e Git", "Approvazioni e stati", "Azioni", "Media e voce", "IA e agenti", "Sistema"],
  "pt-BR": ["Navegação", "Caixa de mensagem", "Arquivos e Git", "Aprovações e status", "Ações", "Mídia e voz", "IA e agentes", "Sistema"],
  ru: ["Навигация", "Поле ввода", "Файлы и Git", "Одобрения и статусы", "Действия", "Медиа и голос", "ИИ и агенты", "Система"],
  ta: ["வழிசெலுத்தல்", "செய்திப் பெட்டி", "கோப்புகளும் Git-உம்", "ஒப்புதல்களும் நிலையும்", "செயல்கள்", "மீடியாவும் குரலும்", "AI-உம் ஏஜென்ட்களும்", "சிஸ்டம்"],
  tr: ["Gezinme", "Mesaj kutusu", "Dosyalar ve Git", "Onaylar ve durumlar", "Eylemler", "Medya ve ses", "Yapay zekâ ve ajanlar", "Sistem"],
  ar: ["التنقل", "مربع الرسالة", "الملفات وGit", "الموافقات والحالات", "الإجراءات", "الوسائط والصوت", "الذكاء الاصطناعي والوكلاء", "النظام"],
  hi: ["नेविगेशन", "संदेश बॉक्स", "फ़ाइलें और Git", "मंज़ूरियाँ और स्थिति", "कार्रवाइयाँ", "मीडिया और वॉइस", "AI और एजेंट", "सिस्टम"],
  id: ["Navigasi", "Kotak pesan", "File dan Git", "Persetujuan dan status", "Tindakan", "Media dan suara", "AI dan agen", "Sistem"],
  vi: ["Điều hướng", "Ô soạn tin", "Tệp và Git", "Phê duyệt và trạng thái", "Hành động", "Media và giọng nói", "AI và tác nhân", "Hệ thống"],
  ja: ["ナビゲーション", "入力欄", "ファイルとGit", "承認とステータス", "操作", "メディアと音声", "AIとエージェント", "システム"],
  ko: ["탐색", "입력창", "파일 및 Git", "승인 및 상태", "동작", "미디어 및 음성", "AI 및 에이전트", "시스템"],
  "zh-Hans": ["导航", "输入框", "文件与 Git", "审批与状态", "操作", "媒体与语音", "AI 与智能体", "系统"],
  "zh-Hant": ["導覽", "輸入框", "檔案與 Git", "核准與狀態", "操作", "媒體與語音", "AI 與代理", "系統"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, Labels<typeof categoryKeys>>>

function toRecord<Key extends string>(keys: readonly Key[], values: readonly string[]) {
  return Object.fromEntries(keys.map((key, index) => [key, values[index]])) as Record<Key, string>
}

export function vitrinaIconCopy(locale: CodevalancheUiLocaleTag) {
  return { copy: toRecord(fields, vitrinaCopy(labels, locale)), categories: toRecord(categoryKeys, vitrinaCopy(categories, locale)) }
}
