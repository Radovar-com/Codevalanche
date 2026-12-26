export const QUEUE_CHANGE_KEYS = [
  "studio.queue.withdraw",
  "studio.queue.editing",
  "studio.queue.chooseEditEffect",
  "studio.queue.changeUnconfirmed"
] as const

export const QUEUE_CHANGE_MESSAGES = {
  en: {
    "studio.queue.chooseEditEffect": "Only the version you choose will remain in the editor. Nothing will be sent.",
    "studio.queue.withdraw": "Withdraw",
    "studio.queue.editing": "Editing · This message won’t be sent until you save or cancel.",
    "studio.queue.changeUnconfirmed": "Couldn’t confirm the change. Check the conversation before sending a correction.",
  },
  ro: {
    "studio.queue.chooseEditEffect": "În editor va rămâne doar varianta aleasă. Nu se trimite nimic.",
    "studio.queue.withdraw": "Retrage",
    "studio.queue.editing": "În editare · Mesajul așteaptă până salvezi sau anulezi.",
    "studio.queue.changeUnconfirmed": "Nu am putut confirma modificarea. Verifică conversația înainte să trimiți o corecție.",
  },
  fr: {
    "studio.queue.chooseEditEffect": "Seule la version choisie restera dans l’éditeur. Rien ne sera envoyé.",
    "studio.queue.withdraw": "Retirer",
    "studio.queue.editing": "Modification en cours · Ce message ne sera envoyé qu’une fois la modification enregistrée ou annulée.",
    "studio.queue.changeUnconfirmed": "Modification non confirmée. Vérifiez la conversation avant d’envoyer une correction.",
  },
  de: {
    "studio.queue.chooseEditEffect": "Nur die gewählte Version bleibt im Editor. Es wird nichts gesendet.",
    "studio.queue.withdraw": "Zurückziehen",
    "studio.queue.editing": "In Bearbeitung · Die Nachricht wartet, bis du speicherst oder abbrichst.",
    "studio.queue.changeUnconfirmed": "Änderung nicht bestätigt. Prüfe die Unterhaltung, bevor du eine Korrektur sendest.",
  },
  it: {
    "studio.queue.chooseEditEffect": "Nell’editor rimarrà solo la versione scelta. Non verrà inviato nulla.",
    "studio.queue.withdraw": "Ritira",
    "studio.queue.editing": "Modifica in corso · Il messaggio attende finché non salvi o annulli.",
    "studio.queue.changeUnconfirmed": "Modifica non confermata. Controlla la conversazione prima di inviare una correzione.",
  },
  es: {
    "studio.queue.chooseEditEffect": "Solo quedará en el editor la versión que elijas. No se enviará nada.",
    "studio.queue.withdraw": "Retirar",
    "studio.queue.editing": "En edición · El mensaje espera hasta que guardes o canceles.",
    "studio.queue.changeUnconfirmed": "No se pudo confirmar el cambio. Revisa la conversación antes de enviar una corrección.",
  },
  ptBR: {
    "studio.queue.chooseEditEffect": "Apenas a versão escolhida ficará no editor. Nada será enviado.",
    "studio.queue.withdraw": "Retirar",
    "studio.queue.editing": "Em edição · A mensagem aguarda até você salvar ou cancelar.",
    "studio.queue.changeUnconfirmed": "Não foi possível confirmar a alteração. Confira a conversa antes de enviar uma correção.",
  },
  ar: {
    "studio.queue.chooseEditEffect": "ستبقى النسخة التي تختارها فقط في المحرر. لن يُرسَل شيء.",
    "studio.queue.withdraw": "سحب",
    "studio.queue.editing": "قيد التعديل · تنتظر الرسالة حتى تحفظ التعديل أو تلغيه.",
    "studio.queue.changeUnconfirmed": "تعذّر تأكيد التغيير. راجع المحادثة قبل إرسال تصحيح.",
  },
  ta: {
    "studio.queue.chooseEditEffect": "நீங்கள் தேர்ந்தெடுக்கும் பதிப்பு மட்டுமே திருத்தியில் இருக்கும். எதுவும் அனுப்பப்படாது.",
    "studio.queue.withdraw": "திரும்பப் பெறவும்",
    "studio.queue.editing": "திருத்துகிறீர்கள் · சேமிக்கும் வரை அல்லது ரத்துசெய்யும் வரை இந்தச் செய்தி அனுப்பப்படாது.",
    "studio.queue.changeUnconfirmed": "மாற்றத்தை உறுதிப்படுத்த முடியவில்லை. திருத்தத்தை அனுப்பும் முன் உரையாடலைச் சரிபார்க்கவும்.",
  },
  tr: {
    "studio.queue.chooseEditEffect": "Düzenleyicide yalnızca seçtiğiniz sürüm kalacak. Hiçbir şey gönderilmeyecek.",
    "studio.queue.withdraw": "Geri çek",
    "studio.queue.editing": "Düzenleniyor · Siz kaydedene veya iptal edene kadar mesaj bekler.",
    "studio.queue.changeUnconfirmed": "Değişiklik doğrulanamadı. Düzeltme göndermeden önce sohbeti kontrol edin.",
  },
  hi: {
    "studio.queue.chooseEditEffect": "संपादक में सिर्फ़ आपका चुना हुआ संस्करण रहेगा। कुछ भी नहीं भेजा जाएगा।",
    "studio.queue.withdraw": "वापस लें",
    "studio.queue.editing": "संपादन जारी है · जब तक आप सहेजते या रद्द नहीं करते, यह संदेश नहीं भेजा जाएगा।",
    "studio.queue.changeUnconfirmed": "बदलाव की पुष्टि नहीं हो सकी। सुधार भेजने से पहले बातचीत देखें।",
  },
  id: {
    "studio.queue.chooseEditEffect": "Hanya versi yang Anda pilih yang akan tetap ada di editor. Tidak ada yang akan dikirim.",
    "studio.queue.withdraw": "Tarik",
    "studio.queue.editing": "Sedang diedit · Pesan ini tidak akan dikirim sampai Anda menyimpan atau membatalkan.",
    "studio.queue.changeUnconfirmed": "Perubahan tidak dapat dikonfirmasi. Periksa percakapan sebelum mengirim koreksi.",
  },
  ja: {
    "studio.queue.chooseEditEffect": "エディターには選んだバージョンだけが残ります。何も送信されません。",
    "studio.queue.withdraw": "取り消す",
    "studio.queue.editing": "編集中 · 保存またはキャンセルするまで送信されません。",
    "studio.queue.changeUnconfirmed": "変更を確認できませんでした。訂正を送信する前に会話を確認してください。",
  },
  ko: {
    "studio.queue.chooseEditEffect": "편집기에는 선택한 버전만 남습니다. 아무것도 전송되지 않습니다.",
    "studio.queue.withdraw": "회수",
    "studio.queue.editing": "수정 중 · 저장하거나 취소할 때까지 메시지를 보내지 않습니다.",
    "studio.queue.changeUnconfirmed": "변경을 확인하지 못했습니다. 정정 메시지를 보내기 전에 대화를 확인하세요.",
  },
  ru: {
    "studio.queue.chooseEditEffect": "В редакторе останется только выбранная версия. Ничего не будет отправлено.",
    "studio.queue.withdraw": "Отозвать",
    "studio.queue.editing": "Редактирование · Сообщение ждёт сохранения или отмены изменений.",
    "studio.queue.changeUnconfirmed": "Не удалось подтвердить изменение. Проверьте беседу перед отправкой исправления.",
  },
  vi: {
    "studio.queue.chooseEditEffect": "Chỉ phiên bản bạn chọn sẽ được giữ lại trong trình chỉnh sửa. Không có nội dung nào được gửi.",
    "studio.queue.withdraw": "Thu hồi",
    "studio.queue.editing": "Đang sửa · Tin nhắn sẽ chờ đến khi bạn lưu hoặc hủy.",
    "studio.queue.changeUnconfirmed": "Không thể xác nhận thay đổi. Hãy xem cuộc trò chuyện trước khi gửi nội dung đính chính.",
  },
  zhHans: {
    "studio.queue.chooseEditEffect": "编辑器中只会保留你选择的版本。不会发送任何内容。",
    "studio.queue.withdraw": "撤回",
    "studio.queue.editing": "正在编辑 · 保存或取消前不会发送此消息。",
    "studio.queue.changeUnconfirmed": "无法确认更改。发送更正消息前请先查看对话。",
  },
  zhHant: {
    "studio.queue.chooseEditEffect": "編輯器中只會保留你選擇的版本。不會傳送任何內容。",
    "studio.queue.withdraw": "撤回",
    "studio.queue.editing": "編輯中 · 儲存或取消前不會傳送此訊息。",
    "studio.queue.changeUnconfirmed": "無法確認變更。傳送更正訊息前請先查看對話。",
  },
} as const
