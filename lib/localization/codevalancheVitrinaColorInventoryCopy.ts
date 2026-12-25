import { vitrinaCopy } from "./codevalancheVitrinaCopy.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

const inventoryLabels = {
  ar: ["مصادر الألوان", "ابحث عن لون أو متغير أو ملف. يُعرض المحتوى المحمّل وألوان Windows كما تظهر عند التشغيل.", "ألوان مباشرة", "متغيرات", "فئات CSS", "المثبّت", "ملفات الوسائط"],
  de: ["Farbquellen", "Suche nach Farbe, Variable oder Datei. Prüfe geladene Inhalte und Windows-Systemfarben in der laufenden App.", "Direkte Farben", "Variablen", "CSS-Klassen", "Installationsprogramm", "Mediendateien"],
  en: ["Color sources", "Search by color, variable, or file. Check loaded content and Windows system colors in the running app.", "Direct colors", "Variables", "CSS utilities", "Installer", "Media files"],
  es: ["Fuentes de color", "Busca por color, variable o archivo. Revisa el contenido cargado y los colores de Windows en la aplicación abierta.", "Colores directos", "Variables", "Clases CSS", "Instalador", "Archivos multimedia"],
  fr: ["Sources des couleurs", "Recherchez par couleur, variable ou fichier. Vérifiez les contenus chargés et les couleurs système de Windows dans l’application ouverte.", "Couleurs directes", "Variables", "Classes CSS", "Programme d’installation", "Fichiers multimédias"],
  hi: ["रंगों के स्रोत", "रंग, वैरिएबल या फ़ाइल से खोजें। लोड की गई सामग्री और Windows के रंग ऐप चलाकर देखें।", "सीधे रंग", "वैरिएबल", "CSS क्लास", "इंस्टॉलर", "मीडिया फ़ाइलें"],
  id: ["Sumber warna", "Cari warna, variabel, atau file. Periksa konten yang dimuat dan warna Windows di aplikasi yang berjalan.", "Warna langsung", "Variabel", "Kelas CSS", "Penginstal", "File media"],
  it: ["Origini dei colori", "Cerca per colore, variabile o file. Controlla i contenuti caricati e i colori di Windows nell’app aperta.", "Colori diretti", "Variabili", "Classi CSS", "Programma di installazione", "File multimediali"],
  ja: ["色の参照元", "色、変数、ファイルで検索します。読み込んだコンテンツと Windows の色は実行中のアプリで確認します。", "直接指定した色", "変数", "CSS クラス", "インストーラー", "メディアファイル"],
  ko: ["색상 출처", "색상, 변수 또는 파일로 검색합니다. 불러온 콘텐츠와 Windows 색상은 실행 중인 앱에서 확인합니다.", "직접 지정된 색상", "변수", "CSS 유틸리티", "설치 프로그램", "미디어 파일"],
  "pt-BR": ["Origens das cores", "Busque por cor, variável ou arquivo. Confira o conteúdo carregado e as cores do Windows no aplicativo em execução.", "Cores diretas", "Variáveis", "Classes CSS", "Instalador", "Arquivos de mídia"],
  ro: ["Sursele culorilor", "Caută după culoare, variabilă sau fișier. Conținutul încărcat și culorile sistemului Windows se verifică în aplicația deschisă.", "Culori scrise direct", "Variabile", "Clase CSS", "Program de instalare", "Fișiere media"],
  ru: ["Источники цветов", "Ищите по цвету, переменной или файлу. Загруженное содержимое и цвета Windows проверяйте в запущенном приложении.", "Заданные цвета", "Переменные", "Классы CSS", "Установщик", "Медиафайлы"],
  ta: ["நிற மூலங்கள்", "நிறம், மாறி அல்லது கோப்பு மூலம் தேடவும். ஏற்றப்பட்ட உள்ளடக்கத்தையும் Windows சிஸ்டம் நிறங்களையும் இயங்கும் செயலியில் சரிபார்க்கவும்.", "நேரடி நிறங்கள்", "மாறிகள்", "CSS பயன்பாட்டு வகுப்புகள்", "நிறுவி", "மீடியா கோப்புகள்"],
  tr: ["Renk kaynakları", "Renk, değişken veya dosyaya göre arayın. Yüklenen içeriği ve Windows renklerini çalışan uygulamada inceleyin.", "Doğrudan renkler", "Değişkenler", "CSS sınıfları", "Yükleyici", "Medya dosyaları"],
  vi: ["Nguồn màu", "Tìm theo màu, biến hoặc tệp. Kiểm tra nội dung đã tải và màu Windows trong ứng dụng đang chạy.", "Màu trực tiếp", "Biến", "Lớp CSS", "Trình cài đặt", "Tệp phương tiện"],
  "zh-Hans": ["颜色来源", "按颜色、变量或文件搜索。加载的内容和 Windows 系统颜色请在运行中的应用内检查。", "直接指定的颜色", "变量", "CSS 类", "安装程序", "媒体文件"],
  "zh-Hant": ["色彩來源", "依色彩、變數或檔案搜尋。載入的內容與 Windows 系統色彩可在執行中的應用程式查看。", "直接指定的色彩", "變數", "CSS 類別", "安裝程式", "媒體檔案"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, readonly [string, string, string, string, string, string, string]>>

const reviewLabels = {
  ar: ["متغيرات الواجهة المعتمدة", "ألوان تستلزم المراجعة"],
  de: ["Verbindliche UI-Tokens", "Farben zur Prüfung"],
  en: ["Canonical UI tokens", "Colors to review"],
  es: ["Variables canónicas de la interfaz", "Colores por revisar"],
  fr: ["Variables de référence de l’interface", "Couleurs à vérifier"],
  hi: ["मानक इंटरफ़ेस वैरिएबल", "समीक्षा के लिए रंग"],
  id: ["Variabel antarmuka baku", "Warna untuk ditinjau"],
  it: ["Variabili di riferimento dell’interfaccia", "Colori da verificare"],
  ja: ["標準の UI 変数", "確認が必要な色"],
  ko: ["표준 UI 변수", "검토할 색상"],
  "pt-BR": ["Variáveis canônicas da interface", "Cores para revisar"],
  ro: ["Tokeni canonici de interfață", "Culori de revizuit"],
  ru: ["Основные переменные интерфейса", "Цвета для проверки"],
  ta: ["நிலையான இடைமுக மாறிகள்", "மதிப்பாய்வு செய்ய வேண்டிய நிறங்கள்"],
  tr: ["Standart arayüz değişkenleri", "İncelenecek renkler"],
  vi: ["Biến giao diện chuẩn", "Màu cần rà soát"],
  "zh-Hans": ["界面标准变量", "待审查的颜色"],
  "zh-Hant": ["標準介面 token", "待檢查的色彩"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, readonly [string, string]>>

export function vitrinaColorInventoryCopy(locale: CodevalancheUiLocaleTag) {
  const [title, note, literal, token, utility, native, asset] = vitrinaCopy(inventoryLabels, locale)
  const [canonical, review] = vitrinaCopy(reviewLabels, locale)
  return { title, note, labels: { literal, token, utility, native, asset, canonical, review } }
}
