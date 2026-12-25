import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

const copy = {
  ar: "يُحفظ الرمز مشفرًا على هذا الجهاز حتى قطع الاتصال. تشترك المجلدات المرتبطة في الاتصال. يتحقق التطبيق من الفريق والمشروع قبل الحفظ ولا ينشر شيئًا.",
  de: "Das Token bleibt bis zur Trennung verschlüsselt auf diesem Gerät. Verknüpfte Ordner teilen die Verbindung. Vor dem Speichern prüft die App Team und Projekt. Es wird nichts veröffentlicht.",
  en: "The token stays encrypted on this device until you disconnect. Linked folders share the connection. The app checks the team and project before saving. Nothing is published.",
  es: "El token se guarda cifrado en este dispositivo hasta que te desconectes. Las carpetas vinculadas comparten la conexión. La aplicación comprueba el equipo y el proyecto antes de guardar. No se publica nada.",
  fr: "Le jeton reste chiffré sur cet appareil jusqu’à la déconnexion. Les dossiers liés partagent la connexion. L’application vérifie l’équipe et le projet avant l’enregistrement. Rien n’est publié.",
  hi: "डिस्कनेक्ट करने तक टोकन इस डिवाइस पर एन्क्रिप्ट होकर रहता है। लिंक किए गए फ़ोल्डर कनेक्शन साझा करते हैं। सहेजने से पहले ऐप टीम और प्रोजेक्ट की जाँच करता है। कुछ भी प्रकाशित नहीं होता।",
  id: "Token disimpan terenkripsi di perangkat ini hingga Anda memutuskan koneksi. Folder tertaut berbagi koneksi. Aplikasi memeriksa tim dan proyek sebelum menyimpan. Tidak ada yang diterbitkan.",
  it: "Il token resta cifrato su questo dispositivo fino alla disconnessione. Le cartelle collegate condividono la connessione. L’app verifica il team e il progetto prima del salvataggio. Non viene pubblicato nulla.",
  ja: "接続を解除するまで、トークンはこのデバイスに暗号化して保存されます。リンク済みのフォルダーで接続を共有します。保存前にアプリがチームとプロジェクトを確認します。公開は行いません。",
  ko: "연결을 끊을 때까지 토큰은 이 기기에 암호화되어 저장됩니다. 연결된 폴더가 연결을 공유합니다. 저장하기 전 앱이 팀과 프로젝트를 확인합니다. 아무것도 게시하지 않습니다.",
  "pt-BR": "O token fica criptografado neste dispositivo até você desconectar. As pastas vinculadas compartilham a conexão. O aplicativo verifica a equipe e o projeto antes de salvar. Nada é publicado.",
  ro: "Tokenul rămâne criptat pe acest dispozitiv până la deconectare. Folderele asociate folosesc aceeași conexiune. Aplicația verifică echipa și proiectul înainte de salvare. Nu se publică nimic.",
  ru: "Токен хранится на этом устройстве в зашифрованном виде до отключения. Связанные папки используют общее подключение. Перед сохранением приложение проверяет команду и проект. Ничего не публикуется.",
  ta: "நீங்கள் இணைப்பைத் துண்டிக்கும் வரை டோக்கன் இந்தச் சாதனத்தில் மறைகுறியாக்கப்பட்டிருக்கும். இணைக்கப்பட்ட கோப்புறைகள் இணைப்பைப் பகிர்ந்துகொள்ளும். சேமிக்கும் முன் செயலி குழுவையும் புராஜெக்ட்டையும் சரிபார்க்கும். எதுவும் வெளியிடப்படாது.",
  tr: "Bağlantıyı kesene kadar belirteç bu cihazda şifreli saklanır. Bağlı klasörler bağlantıyı paylaşır. Uygulama kaydetmeden önce ekibi ve projeyi kontrol eder. Hiçbir şey yayımlanmaz.",
  vi: "Mã truy cập được lưu ở dạng mã hóa trên thiết bị này cho đến khi bạn ngắt kết nối. Các thư mục liên kết dùng chung kết nối. Ứng dụng kiểm tra nhóm và dự án trước khi lưu. Không có nội dung nào được xuất bản.",
  "zh-Hans": "令牌会加密保存在此设备上，直到你断开连接。已关联的文件夹共享此连接。保存前，应用会检查团队和项目。不会发布任何内容。",
  "zh-Hant": "權杖會加密儲存在此裝置上，直到你中斷連線。已連結的資料夾共用此連線。儲存前，應用程式會檢查團隊和專案。不會發佈任何內容。",
} satisfies Record<CodevalancheUiLocaleTag,string>

export function vercelReconnectCopy(locale:CodevalancheUiLocaleTag) {
  return copy[locale]
}
