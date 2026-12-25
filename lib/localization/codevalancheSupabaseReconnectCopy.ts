import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

type Labels = readonly [read: string, change: string, scope: string]
const copy = {
  ar: ["طلب قراءة", "طلب تغيير", "سجّل الدخول في المتصفح فقط. يحفظ التطبيق بيانات الدخول بأمان حتى قطع الاتصال. يمكن للوكلاء في المجلدات المرتبطة استخدام الاتصال دون تلقي الرمز في المحادثة. لن تُعاد العملية تلقائيًا."],
  de: ["Leseanfrage", "Änderungsanfrage", "Melde dich nur im Browser an. Die App speichert die Anmeldung sicher, bis du die Verbindung trennst. Agenten in verknüpften Ordnern können die Verbindung nutzen. Das Token bleibt außerhalb des Chats. Kein automatischer Neuversuch."],
  en: ["Read request", "Change request", "Sign in only in your browser. The app securely stores the sign-in until you disconnect. Agents in linked folders can use the connection. The token stays out of chat. The operation won’t retry automatically."],
  es: ["Solicitud de lectura", "Solicitud de cambio", "Inicia sesión solo en el navegador. La aplicación guarda la sesión de forma segura hasta que te desconectes. Los agentes de las carpetas vinculadas pueden usar la conexión. El token queda fuera del chat. No se reintentará la operación automáticamente."],
  fr: ["Demande de lecture", "Demande de modification", "Connectez-vous uniquement dans le navigateur. L’application conserve la session en sécurité jusqu’à la déconnexion. Les agents des dossiers liés peuvent utiliser la connexion. Le jeton n’apparaît jamais dans la conversation. L’opération ne sera pas relancée automatiquement."],
  hi: ["पढ़ने का अनुरोध", "बदलाव का अनुरोध", "केवल ब्राउज़र में साइन इन करें। ऐप आपके डिस्कनेक्ट करने तक साइन-इन सुरक्षित रखता है। जुड़े फ़ोल्डरों के एजेंट कनेक्शन का उपयोग कर सकते हैं। टोकन चैट में नहीं जाता। कार्रवाई अपने आप दोबारा नहीं होगी।"],
  id: ["Permintaan baca", "Permintaan perubahan", "Masuk hanya di browser. Aplikasi menyimpan sesi dengan aman hingga Anda memutus koneksi. Agen di folder tertaut dapat menggunakan koneksi ini. Token tidak masuk ke obrolan. Operasi tidak diulang otomatis."],
  it: ["Richiesta di lettura", "Richiesta di modifica", "Accedi solo nel browser. L’app conserva l’accesso in modo sicuro fino alla disconnessione. Gli agenti nelle cartelle collegate possono usare la connessione. Il token resta fuori dalla chat. L’operazione non verrà ripetuta automaticamente."],
  ja: ["読み取りのリクエスト", "変更のリクエスト", "ブラウザーでのみサインインしてください。接続を解除するまで、アプリが認証情報を安全に保存します。リンク済みフォルダーのエージェントも接続を利用できます。トークンはチャットに送信されません。操作は自動で再試行されません。"],
  ko: ["읽기 요청", "변경 요청", "브라우저에서만 로그인하세요. 연결을 해제할 때까지 앱이 로그인 정보를 안전하게 보관합니다. 연결된 폴더의 에이전트가 이 연결을 사용할 수 있습니다. 토큰은 채팅에 전송되지 않습니다. 작업은 자동으로 재시도되지 않습니다."],
  "pt-BR": ["Solicitação de leitura", "Solicitação de alteração", "Entre apenas pelo navegador. O aplicativo guarda a sessão com segurança até você desconectar. Os agentes das pastas vinculadas podem usar a conexão. O token fica fora do chat. A operação não será repetida automaticamente."],
  ro: ["Cerere de citire", "Cerere de modificare", "Autentifică-te doar în browser. Aplicația păstrează datele de conectare în siguranță până la deconectare. Agenții din folderele asociate pot folosi conexiunea. Tokenul nu ajunge în conversație. Operația nu se reia automat."],
  ru: ["Запрос на чтение", "Запрос на изменение", "Войдите только в браузере. Приложение безопасно хранит данные входа до отключения. Агенты в связанных папках могут использовать подключение. Токен не попадает в чат. Операция не повторяется автоматически."],
  ta: ["படிக்கும் கோரிக்கை", "மாற்றும் கோரிக்கை", "உங்கள் உலாவியில் மட்டுமே உள்நுழையவும். நீங்கள் இணைப்பைத் துண்டிக்கும் வரை செயலி உள்நுழைவைப் பாதுகாப்பாகச் சேமிக்கும். இணைக்கப்பட்ட கோப்புறைகளில் உள்ள ஏஜென்ட்கள் இணைப்பைப் பயன்படுத்தலாம். டோக்கன் உரையாடலுக்கு வராது. செயல் தானாக மீண்டும் முயற்சிக்கப்படாது."],
  tr: ["Okuma isteği", "Değişiklik isteği", "Yalnızca tarayıcıda oturum açın. Uygulama, bağlantıyı kesene kadar oturum bilgilerini güvenle saklar. Bağlı klasörlerdeki ajanlar bağlantıyı kullanabilir. Belirteç sohbete gönderilmez. İşlem otomatik olarak tekrarlanmaz."],
  vi: ["Yêu cầu đọc", "Yêu cầu thay đổi", "Chỉ đăng nhập trong trình duyệt. Ứng dụng lưu thông tin đăng nhập an toàn cho đến khi bạn ngắt kết nối. Các tác nhân trong thư mục đã liên kết có thể dùng kết nối này. Mã truy cập không được gửi vào cuộc trò chuyện. Thao tác sẽ không tự động thử lại."],
  "zh-Hans": ["读取请求", "更改请求", "请仅在浏览器中登录。应用会安全保存登录信息，直到你断开连接。已关联文件夹中的智能体可以使用此连接。令牌不会发送到聊天中。操作不会自动重试。"],
  "zh-Hant": ["讀取要求", "變更要求", "請只在瀏覽器中登入。應用程式會安全儲存登入資訊，直到你中斷連線。已連結資料夾中的代理可使用此連線。權杖不會傳送到聊天中。操作不會自動重試。"],
} satisfies Record<CodevalancheUiLocaleTag, Labels>

export function supabaseReconnectCopy(locale: CodevalancheUiLocaleTag) {
  const [read, change, scope] = copy[locale]
  return { read, change, scope }
}
