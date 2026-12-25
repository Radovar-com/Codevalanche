import { vitrinaCopy } from "./codevalancheVitrinaCopy.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

export const VITRINA_COVERAGE_CATEGORIES = [
  "route", "dialog", "menu-popover", "pane", "composer", "feedback",
  "control", "media", "tokens", "motion", "native-window",
] as const

type Category = typeof VITRINA_COVERAGE_CATEGORIES[number]
type CategoryLabels = readonly [string, string, string, string, string, string, string, string, string, string, string]
type Copy = readonly [title: string, note: string, empty: string, error: string, categories: CategoryLabels]

const coverageCopy = {
  en: ["Interface coverage", "Source references from this checkout. Native windows require verification in the installed app.", "No matching files", "Could not read the source inventory.", ["Screen", "Dialog", "Menu and popover", "Pane", "Composer", "Feedback", "Control", "Media", "Design tokens", "Motion", "Native window"]],
  ro: ["Acoperirea interfeței", "Referințe din codul acestei versiuni. Ferestrele native se verifică în aplicația instalată.", "Niciun fișier găsit", "Inventarul surselor nu a putut fi citit.", ["Ecran", "Dialog", "Meniu și popover", "Panou", "Caseta de mesaj", "Mesaje și stări", "Control", "Media", "Tokeni de design", "Mișcare", "Fereastră nativă"]],
  de: ["Abdeckung der Oberfläche", "Quellverweise dieser Arbeitskopie. Native Fenster müssen in der installierten App geprüft werden.", "Keine passenden Dateien", "Das Quellinventar konnte nicht gelesen werden.", ["Ansicht", "Dialog", "Menü und Popover", "Bereich", "Eingabefeld", "Feedback", "Steuerelement", "Medien", "Design-Tokens", "Bewegung", "Natives Fenster"]],
  es: ["Cobertura de la interfaz", "Referencias del código de esta copia de trabajo. Las ventanas nativas se verifican en la aplicación instalada.", "No hay archivos coincidentes", "No se pudo leer el inventario del código.", ["Pantalla", "Diálogo", "Menú y ventana emergente", "Panel", "Cuadro de mensaje", "Mensajes y estados", "Control", "Multimedia", "Tokens de diseño", "Movimiento", "Ventana nativa"]],
  fr: ["Couverture de l’interface", "Références du code de cette copie. Les fenêtres natives se vérifient dans l’application installée.", "Aucun fichier correspondant", "L’inventaire des sources n’a pas pu être lu.", ["Écran", "Dialogue", "Menu et popover", "Panneau", "Zone de saisie", "Messages et états", "Contrôle", "Médias", "Jetons de design", "Mouvement", "Fenêtre native"]],
  hi: ["इंटरफ़ेस कवरेज", "इस चेकआउट के स्रोत संदर्भ। नेटिव विंडो की पुष्टि इंस्टॉल किए गए ऐप में करनी होगी।", "कोई मेल खाती फ़ाइल नहीं", "स्रोत सूची पढ़ी नहीं जा सकी।", ["स्क्रीन", "डायलॉग", "मेनू और पॉपओवर", "पैनल", "संदेश बॉक्स", "फ़ीडबैक", "नियंत्रण", "मीडिया", "डिज़ाइन टोकन", "गति", "नेटिव विंडो"]],
  id: ["Cakupan antarmuka", "Referensi kode dari salinan kerja ini. Jendela native perlu diperiksa di aplikasi terpasang.", "Tidak ada file yang cocok", "Inventaris kode tidak dapat dibaca.", ["Layar", "Dialog", "Menu dan popover", "Panel", "Kotak pesan", "Masukan", "Kontrol", "Media", "Token desain", "Gerakan", "Jendela native"]],
  it: ["Copertura dell’interfaccia", "Riferimenti al codice di questa copia. Le finestre native vanno verificate nell’app installata.", "Nessun file corrispondente", "Impossibile leggere l’inventario del codice.", ["Schermata", "Finestra di dialogo", "Menu e popover", "Pannello", "Casella del messaggio", "Messaggi e stati", "Controllo", "Media", "Token di design", "Movimento", "Finestra nativa"]],
  ja: ["インターフェイスの対象範囲", "この作業コピーのソース参照です。ネイティブウィンドウはインストール済みのアプリで検証します。", "該当するファイルがありません", "ソース一覧を読み込めませんでした。", ["画面", "ダイアログ", "メニューとポップオーバー", "ペイン", "入力欄", "フィードバック", "コントロール", "メディア", "デザイントークン", "モーション", "ネイティブウィンドウ"]],
  ko: ["인터페이스 적용 범위", "이 작업 사본의 소스 참조입니다. 네이티브 창은 설치된 앱에서 확인합니다.", "일치하는 파일 없음", "소스 목록을 읽을 수 없습니다.", ["화면", "대화 상자", "메뉴 및 팝오버", "패널", "입력창", "피드백", "컨트롤", "미디어", "디자인 토큰", "모션", "네이티브 창"]],
  "pt-BR": ["Cobertura da interface", "Referências do código desta cópia. As janelas nativas são verificadas no aplicativo instalado.", "Nenhum arquivo correspondente", "Não foi possível ler o inventário do código.", ["Tela", "Caixa de diálogo", "Menu e popover", "Painel", "Caixa de mensagem", "Feedback", "Controle", "Mídia", "Tokens de design", "Movimento", "Janela nativa"]],
  ru: ["Охват интерфейса", "Ссылки на исходники этой рабочей копии. Нативные окна проверяются в установленном приложении.", "Подходящих файлов нет", "Не удалось прочитать список исходников.", ["Экран", "Диалог", "Меню и всплывающая панель", "Панель", "Поле ввода", "Обратная связь", "Элемент управления", "Медиа", "Токены дизайна", "Анимация", "Нативное окно"]],
  ta: ["இடைமுகப் பரப்பளவு", "இந்த Checkout-இன் மூலக் குறிப்புகள். இயல்பான சாளரங்களை நிறுவிய செயலியில் சரிபார்க்க வேண்டும்.", "பொருந்தும் கோப்புகள் இல்லை", "மூலப் பட்டியலைப் படிக்க முடியவில்லை.", ["திரை", "உரையாடல் பெட்டி", "மெனுவும் பாப்ஓவரும்", "பேனல்", "செய்திப் பெட்டி", "கருத்து", "கட்டுப்பாடு", "மீடியா", "வடிவமைப்பு மாறிகள்", "அசைவு", "இயல்பான சாளரம்"]],
  tr: ["Arayüz kapsamı", "Bu çalışma kopyasındaki kaynak referansları. Yerel pencereler kurulu uygulamada doğrulanır.", "Eşleşen dosya yok", "Kaynak envanteri okunamadı.", ["Ekran", "İletişim kutusu", "Menü ve açılır pencere", "Panel", "Mesaj kutusu", "Geri bildirim", "Denetim", "Medya", "Tasarım belirteçleri", "Hareket", "Yerel pencere"]],
  vi: ["Phạm vi giao diện", "Tham chiếu mã nguồn từ bản sao làm việc này. Cửa sổ gốc cần được xác minh trong ứng dụng đã cài đặt.", "Không có tệp phù hợp", "Không thể đọc danh mục mã nguồn.", ["Màn hình", "Hộp thoại", "Menu và cửa sổ bật lên", "Ngăn", "Ô soạn tin", "Phản hồi", "Điều khiển", "Phương tiện", "Token thiết kế", "Chuyển động", "Cửa sổ gốc"]],
  "zh-Hans": ["界面覆盖范围", "此工作副本中的源代码引用。原生窗口需在已安装的应用中验证。", "没有匹配的文件", "无法读取源代码清单。", ["屏幕", "对话框", "菜单和弹出窗口", "面板", "输入框", "反馈", "控件", "媒体", "设计令牌", "动效", "原生窗口"]],
  "zh-Hant": ["介面覆蓋範圍", "此工作副本中的原始碼參照。原生視窗需在已安裝的應用程式中驗證。", "沒有相符的檔案", "無法讀取原始碼清單。", ["畫面", "對話方塊", "選單和彈出視窗", "窗格", "輸入框", "回饋", "控制項", "媒體", "設計 token", "動態效果", "原生視窗"]],
  ar: ["تغطية الواجهة", "مراجع الشيفرة في نسخة العمل هذه. تُفحص النوافذ الأصلية في التطبيق المثبّت.", "لا توجد ملفات مطابقة", "تعذّرت قراءة قائمة الشيفرة.", ["شاشة", "مربع حوار", "قائمة ونافذة منبثقة", "جزء", "مربع الرسالة", "رسائل وحالات", "عنصر تحكم", "وسائط", "رموز التصميم", "الحركة", "نافذة أصلية"]],
} satisfies Partial<Record<CodevalancheUiLocaleTag, Copy>>

export function vitrinaCoverageCopy(locale: CodevalancheUiLocaleTag) {
  const [title, note, empty, error, categories] = vitrinaCopy(coverageCopy, locale)
  const labels = Object.fromEntries(VITRINA_COVERAGE_CATEGORIES.map((key, index) => [key, categories[index]])) as Record<Category, string>
  return { title, note, empty, error, labels }
}

type ComposerCopy = readonly [title: string, description: string, draft: string, dictation: string]
const composerCopy = {
  en: ["Composer", "Try model selection, reasoning, context and dictation with sample data. To start hands-free, send the draft and stop the run.", "Review the latest changes and summarize what remains.", "Summarize the changes made in this conversation."],
  ro: ["Caseta de mesaj", "Încearcă alegerea modelului, raționamentul, contextul și dictarea cu date demonstrative. Pentru conversația hands-free, trimite ciorna și oprește rularea.", "Verifică ultimele modificări și rezumă ce mai rămâne.", "Rezumă modificările făcute în această conversație."],
  de: ["Eingabefeld", "Teste Modellauswahl, Denkaufwand, Kontext und Diktat mit Beispieldaten. Sende für den Freisprechmodus den Entwurf und beende den Lauf.", "Prüfe die letzten Änderungen und fasse die offenen Punkte zusammen.", "Fasse die Änderungen in dieser Unterhaltung zusammen."],
  es: ["Cuadro de mensaje", "Prueba la selección de modelo, el razonamiento, el contexto y el dictado con datos de ejemplo. Para hablar en manos libres, envía el borrador y detén la ejecución.", "Revisa los últimos cambios y resume lo que queda pendiente.", "Resume los cambios realizados en esta conversación."],
  fr: ["Zone de saisie", "Essayez le choix du modèle, le raisonnement, le contexte et la dictée avec des exemples. Pour démarrer en mains libres, envoyez le brouillon et arrêtez l’exécution.", "Vérifie les dernières modifications et résume ce qu’il reste à faire.", "Résume les modifications de cette conversation."],
  hi: ["संदेश बॉक्स", "नमूना डेटा के साथ मॉडल का चुनाव, रीज़निंग, संदर्भ और डिक्टेशन आज़माएँ। हैंड्स-फ़्री शुरू करने के लिए ड्राफ़्ट भेजें और रन रोकें।", "सबसे नए बदलाव देखें और बाकी काम का सार दें।", "इस बातचीत में किए गए बदलावों का सार दें।"],
  id: ["Kotak pesan", "Coba pemilihan model, penalaran, konteks, dan dikte dengan data contoh. Untuk berbicara tanpa sentuhan, kirim draf dan hentikan proses.", "Tinjau perubahan terbaru dan rangkum yang masih tersisa.", "Rangkum perubahan dalam percakapan ini."],
  it: ["Casella del messaggio", "Prova la scelta del modello, il ragionamento, il contesto e la dettatura con dati di esempio. Per parlare a mani libere, invia la bozza e interrompi l’esecuzione.", "Controlla le ultime modifiche e riassumi ciò che resta da fare.", "Riassumi le modifiche apportate in questa conversazione."],
  ja: ["入力欄", "サンプルデータでモデル選択、推論、コンテキスト、音声入力を試せます。ハンズフリーで話すには、下書きを送信して実行を停止してください。", "最新の変更を確認し、残りの作業をまとめてください。", "この会話で行われた変更をまとめてください。"],
  ko: ["입력창", "샘플 데이터로 모델 선택, 추론, 컨텍스트, 받아쓰기를 사용해 보세요. 핸즈프리로 대화하려면 초안을 보내고 실행을 중지하세요.", "최근 변경 사항을 검토하고 남은 작업을 요약하세요.", "이 대화에서 변경한 내용을 요약하세요."],
  "pt-BR": ["Caixa de mensagem", "Experimente a seleção de modelo, o raciocínio, o contexto e o ditado com dados de exemplo. Para falar sem usar as mãos, envie o rascunho e interrompa a execução.", "Revise as alterações mais recentes e resuma o que falta.", "Resuma as alterações feitas nesta conversa."],
  ru: ["Поле ввода", "Попробуйте выбор модели, рассуждение, контекст и диктовку на примерах. Чтобы говорить без нажатия кнопок, отправьте черновик и остановите выполнение.", "Проверь последние изменения и кратко опиши оставшуюся работу.", "Кратко опиши изменения в этой беседе."],
  ta: ["செய்திப் பெட்டி", "மாதிரித் தரவுடன் மாடல் தேர்வு, பகுத்தறிவு, சூழல், சொல்லி எழுதுதல் ஆகியவற்றை முயன்று பார்க்கவும். கைகளைப் பயன்படுத்தாமல் தொடங்க, வரைவை அனுப்பி, இயக்கத்தை நிறுத்தவும்.", "சமீபத்திய மாற்றங்களை மதிப்பாய்வு செய்து, மீதமுள்ளவற்றைச் சுருக்கிச் சொல்.", "இந்த உரையாடலில் செய்த மாற்றங்களைச் சுருக்கிச் சொல்."],
  tr: ["Mesaj kutusu", "Örnek verilerle model seçimini, akıl yürütmeyi, bağlamı ve dikteyi deneyin. Eller serbest modu başlatmak için taslağı gönderip çalıştırmayı durdurun.", "Son değişiklikleri incele ve kalan işleri özetle.", "Bu sohbette yapılan değişiklikleri özetle."],
  vi: ["Ô soạn tin", "Thử chọn mô hình, suy luận, ngữ cảnh và đọc chính tả với dữ liệu mẫu. Để nói rảnh tay, hãy gửi bản nháp và dừng lần chạy.", "Xem lại các thay đổi mới nhất và tóm tắt phần việc còn lại.", "Tóm tắt các thay đổi trong cuộc trò chuyện này."],
  "zh-Hans": ["输入框", "使用示例数据体验模型选择、推理、上下文和听写。要开始免提对话，请发送草稿并停止运行。", "检查最近的更改，并概述剩余工作。", "总结这次对话中所做的更改。"],
  "zh-Hant": ["輸入框", "使用範例資料體驗模型選擇、推理、上下文和聽寫。若要開始免持對話，請傳送草稿並停止執行。", "檢查最近的變更，並概述剩餘工作。", "總結這次對話中所做的變更。"],
  ar: ["مربع الرسالة", "جرّب اختيار النموذج والتفكير والسياق والإملاء باستخدام بيانات تجريبية. لبدء التحدث دون استخدام اليدين، أرسل المسودة وأوقف التشغيل.", "راجع التغييرات الأخيرة ولخّص ما تبقّى.", "لخّص التغييرات التي أُجريت في هذه المحادثة."],
} satisfies Partial<Record<CodevalancheUiLocaleTag, ComposerCopy>>

export function vitrinaComposerCopy(locale: CodevalancheUiLocaleTag) {
  const [title, description, sampleDraft, sampleDictation] = vitrinaCopy(composerCopy, locale)
  return { title, description, sampleDraft, sampleDictation }
}
