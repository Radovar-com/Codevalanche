import type { CodevalancheUiLocaleTag } from "../codevalancheLocaleCatalog.ts"
import type { CODEVALANCHE_STUDIO_SERVICE_FAILURE_LOCALE_KEYS } from "../codevalancheStudioServiceFailureLocaleKeys.ts"

type ServiceFailureKey = typeof CODEVALANCHE_STUDIO_SERVICE_FAILURE_LOCALE_KEYS[number]

export const CODEVALANCHE_STUDIO_SERVICE_FAILURE_MESSAGES = {
  en: {
    "studio.failure.serviceUnavailable": "This action is unavailable right now. Wait a moment and check whether the change took effect before trying again.",
    "studio.failure.requestTooLarge": "There’s too much data to send at once. Send less at a time.",
  },
  ro: {
    "studio.failure.serviceUnavailable": "Acțiunea nu este disponibilă momentan. Așteaptă puțin și verifică dacă modificarea s-a făcut înainte de a încerca din nou.",
    "studio.failure.requestTooLarge": "Sunt prea multe date pentru o singură trimitere. Trimite mai puține date odată.",
  },
  ar: {
    "studio.failure.serviceUnavailable": "هذا الإجراء غير متاح حاليًا. انتظر قليلًا وتحقّق مما إذا كان التغيير قد تم قبل المحاولة مجددًا.",
    "studio.failure.requestTooLarge": "حجم البيانات أكبر من أن تُرسل دفعة واحدة. أرسل كمية أقل في كل مرة.",
  },
  de: {
    "studio.failure.serviceUnavailable": "Diese Aktion ist derzeit nicht verfügbar. Warte kurz und prüfe vor einem neuen Versuch, ob die Änderung übernommen wurde.",
    "studio.failure.requestTooLarge": "Die Datenmenge ist zu groß. Sende weniger Daten auf einmal.",
  },
  es: {
    "studio.failure.serviceUnavailable": "Esta acción no está disponible en este momento. Espera un poco y comprueba si se aplicó el cambio antes de volver a intentarlo.",
    "studio.failure.requestTooLarge": "Hay demasiados datos para un solo envío. Envía menos datos cada vez.",
  },
  fr: {
    "studio.failure.serviceUnavailable": "Cette action est indisponible pour le moment. Patientez un instant et vérifiez si la modification a été appliquée avant de réessayer.",
    "studio.failure.requestTooLarge": "Le volume de données est trop important pour un seul envoi. Envoyez moins de données à la fois.",
  },
  hi: {
    "studio.failure.serviceUnavailable": "यह कार्रवाई अभी उपलब्ध नहीं है। थोड़ा रुकें और दोबारा कोशिश करने से पहले देख लें कि बदलाव लागू हुआ है या नहीं।",
    "studio.failure.requestTooLarge": "एक बार में भेजने के लिए डेटा बहुत ज़्यादा है। एक बार में कम डेटा भेजें।",
  },
  id: {
    "studio.failure.serviceUnavailable": "Tindakan ini sedang tidak tersedia. Tunggu sebentar dan periksa apakah perubahan sudah diterapkan sebelum mencoba lagi.",
    "studio.failure.requestTooLarge": "Data terlalu banyak untuk dikirim sekaligus. Kirim lebih sedikit data setiap kali.",
  },
  it: {
    "studio.failure.serviceUnavailable": "Questa azione non è disponibile al momento. Attendi un attimo e verifica se la modifica è stata applicata prima di riprovare.",
    "studio.failure.requestTooLarge": "Ci sono troppi dati per un unico invio. Invia meno dati alla volta.",
  },
  ja: {
    "studio.failure.serviceUnavailable": "現在この操作は利用できません。少し待ってから、変更が反映されているか確認して再試行してください。",
    "studio.failure.requestTooLarge": "一度に送信できるデータ量を超えています。送信するデータを減らしてください。",
  },
  ko: {
    "studio.failure.serviceUnavailable": "지금은 이 작업을 할 수 없습니다. 잠시 기다린 후 변경 사항이 적용되었는지 확인하고 다시 시도하세요.",
    "studio.failure.requestTooLarge": "한 번에 보내기에는 데이터가 너무 많습니다. 한 번에 보내는 데이터 양을 줄이세요.",
  },
  "pt-BR": {
    "studio.failure.serviceUnavailable": "Esta ação não está disponível no momento. Aguarde um pouco e verifique se a alteração foi aplicada antes de tentar novamente.",
    "studio.failure.requestTooLarge": "Há dados demais para um único envio. Envie menos dados por vez.",
  },
  ru: {
    "studio.failure.serviceUnavailable": "Сейчас это действие недоступно. Немного подождите и проверьте, вступило ли изменение в силу, прежде чем повторить попытку.",
    "studio.failure.requestTooLarge": "Слишком много данных для одной отправки. Отправляйте данные меньшими частями.",
  },
  ta: {
    "studio.failure.serviceUnavailable": "இந்தச் செயல் தற்போது கிடைக்கவில்லை. சிறிது நேரம் காத்திருந்து, மீண்டும் முயற்சிக்கும் முன் மாற்றம் நடைமுறைக்கு வந்ததா எனச் சரிபார்க்கவும்.",
    "studio.failure.requestTooLarge": "ஒரே நேரத்தில் அனுப்ப முடியாத அளவுக்கு அதிகத் தரவு உள்ளது. ஒருமுறைக்குக் குறைவாக அனுப்பவும்.",
  },
  tr: {
    "studio.failure.serviceUnavailable": "Bu işlem şu anda kullanılamıyor. Biraz bekleyin ve yeniden denemeden önce değişikliğin uygulanıp uygulanmadığını kontrol edin.",
    "studio.failure.requestTooLarge": "Tek seferde gönderilecek veri miktarı çok fazla. Her seferinde daha az veri gönderin.",
  },
  vi: {
    "studio.failure.serviceUnavailable": "Hiện không thể thực hiện thao tác này. Hãy đợi một lát và kiểm tra xem thay đổi đã được áp dụng chưa trước khi thử lại.",
    "studio.failure.requestTooLarge": "Có quá nhiều dữ liệu để gửi cùng lúc. Hãy gửi ít dữ liệu hơn mỗi lần.",
  },
  "zh-Hans": {
    "studio.failure.serviceUnavailable": "暂时无法执行此操作。请稍等片刻，确认更改是否已生效后再重试。",
    "studio.failure.requestTooLarge": "一次发送的数据过多。请减少每次发送的数据量。",
  },
  "zh-Hant": {
    "studio.failure.serviceUnavailable": "目前無法執行此操作。請稍候片刻，確認變更是否已生效後再試一次。",
    "studio.failure.requestTooLarge": "一次傳送的資料過多。請減少每次傳送的資料量。",
  },
} as const satisfies Record<CodevalancheUiLocaleTag, Record<ServiceFailureKey, string>>
