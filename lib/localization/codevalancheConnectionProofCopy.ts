import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

type ProofCopy = readonly [unconfirmed: string, changed: string]

const messages = {
  ar: ["لم يتم تأكيد الرد. تأكد من تشغيل الخادم المحلي وتحميل النموذج.", "تغيّر الاتصال. أعد المحاولة للتحقق من العنوان الحالي قبل إجراء اختبار جديد."],
  de: ["Keine Antwort bestätigt. Prüfe, ob der lokale Server läuft und das Modell geladen ist.", "Die Verbindung hat sich geändert. Versuche es erneut, um vor einem neuen Test die aktuelle Adresse zu prüfen."],
  en: ["No response was confirmed. Check that the local server is running and the model is loaded.", "The connection changed. Retry to check the current address before testing again."],
  es: ["No se confirmó ninguna respuesta. Comprueba que el servidor local esté en marcha y el modelo esté cargado.", "La conexión cambió. Vuelve a intentarlo para comprobar la dirección actual antes de repetir la prueba."],
  fr: ["Aucune réponse confirmée. Vérifiez que le serveur local fonctionne et que le modèle est chargé.", "La connexion a changé. Réessayez pour vérifier l’adresse actuelle avant de relancer le test."],
  hi: ["जवाब की पुष्टि नहीं हुई। जाँचें कि स्थानीय सर्वर चल रहा है और मॉडल लोड है।", "कनेक्शन बदल गया है। नया टेस्ट करने से पहले मौजूदा पता जाँचने के लिए फिर से कोशिश करें।"],
  id: ["Respons belum terkonfirmasi. Pastikan server lokal berjalan dan model sudah dimuat.", "Koneksi berubah. Coba lagi untuk memeriksa alamat saat ini sebelum menguji ulang."],
  it: ["Nessuna risposta confermata. Verifica che il server locale sia in esecuzione e che il modello sia caricato.", "La connessione è cambiata. Riprova per verificare l’indirizzo attuale prima di ripetere il test."],
  ja: ["応答を確認できませんでした。ローカルサーバーが起動し、モデルが読み込まれていることを確認してください。", "接続が変更されました。再試行して現在のアドレスを確認してから、もう一度テストしてください。"],
  ko: ["응답을 확인하지 못했습니다. 로컬 서버가 실행 중이고 모델이 로드되어 있는지 확인하세요.", "연결이 변경되었습니다. 다시 시도하여 현재 주소를 확인한 후 테스트하세요."],
  "pt-BR": ["Nenhuma resposta foi confirmada. Verifique se o servidor local está em execução e se o modelo foi carregado.", "A conexão mudou. Tente novamente para verificar o endereço atual antes de repetir o teste."],
  ro: ["Nu am putut confirma răspunsul. Verifică dacă serverul local rulează și modelul este încărcat.", "Conexiunea s-a schimbat. Încearcă din nou pentru a verifica adresa actuală înainte de un nou test."],
  ru: ["Ответ не подтверждён. Убедитесь, что локальный сервер запущен и модель загружена.", "Подключение изменилось. Повторите попытку, чтобы проверить текущий адрес перед новым тестом."],
  ta: ["பதில் எதுவும் உறுதிப்படவில்லை. உள்ளூர் சர்வர் இயங்குகிறதா, மாடல் ஏற்றப்பட்டுள்ளதா எனச் சரிபார்க்கவும்.", "இணைப்பு மாறியது. மறுபடியும் சோதிக்கும் முன், தற்போதைய முகவரியைச் சரிபார்க்க மீண்டும் முயற்சிக்கவும்."],
  tr: ["Yanıt doğrulanamadı. Yerel sunucunun çalıştığını ve modelin yüklendiğini kontrol edin.", "Bağlantı değişti. Yeni bir testten önce geçerli adresi kontrol etmek için yeniden deneyin."],
  vi: ["Không thể xác nhận phản hồi. Hãy kiểm tra xem máy chủ cục bộ có đang chạy và mô hình đã được nạp chưa.", "Kết nối đã thay đổi. Hãy thử lại để kiểm tra địa chỉ hiện tại trước khi kiểm thử lần nữa."],
  "zh-Hans": ["未能确认响应。请检查本地服务器是否正在运行，以及模型是否已加载。", "连接已更改。请重试以检查当前地址，然后再进行测试。"],
  "zh-Hant": ["無法確認回應。請檢查本機伺服器是否正在執行，以及模型是否已載入。", "連線已變更。請重試以檢查目前的位址，然後再進行測試。"],
} satisfies Record<CodevalancheUiLocaleTag, ProofCopy>

export function connectionProofCopy(locale: CodevalancheUiLocaleTag) {
  const [unconfirmed, changed] = messages[locale]
  return { unconfirmed, changed }
}
