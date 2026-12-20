export const QUEUE_CHANGE_KEYS = [
  "studio.queue.withdraw",
  "studio.queue.editing",
  "studio.queue.changeUnconfirmed"
] as const

export const QUEUE_CHANGE_MESSAGES = {
  en: {
    "studio.queue.withdraw": "Withdraw",
    "studio.queue.editing": "Editing · This message won’t be sent until you save or cancel.",
    "studio.queue.changeUnconfirmed": "Couldn’t confirm the change. Check the conversation before sending a correction.",
  },
  ro: {
    "studio.queue.withdraw": "Retrage",
    "studio.queue.editing": "În editare · Mesajul așteaptă până salvezi sau anulezi.",
    "studio.queue.changeUnconfirmed": "Nu am putut confirma modificarea. Verifică discuția înainte să trimiți o corecție.",
  },
  fr: {
    "studio.queue.withdraw": "Retirer",
    "studio.queue.editing": "Modification en cours · Le message attend que vous enregistriez ou annuliez.",
    "studio.queue.changeUnconfirmed": "Modification non confirmée. Vérifiez la conversation avant d’envoyer une correction.",
  },
  de: {
    "studio.queue.withdraw": "Zurückziehen",
    "studio.queue.editing": "In Bearbeitung · Die Nachricht wartet, bis du speicherst oder abbrichst.",
    "studio.queue.changeUnconfirmed": "Änderung nicht bestätigt. Prüfe den Chat, bevor du eine Korrektur sendest.",
  },
  it: {
    "studio.queue.withdraw": "Ritira",
    "studio.queue.editing": "Modifica in corso · Il messaggio attende finché non salvi o annulli.",
    "studio.queue.changeUnconfirmed": "Modifica non confermata. Controlla la conversazione prima di inviare una correzione.",
  },
  es: {
    "studio.queue.withdraw": "Retirar",
    "studio.queue.editing": "En edición · El mensaje espera hasta que guardes o canceles.",
    "studio.queue.changeUnconfirmed": "No se pudo confirmar el cambio. Revisa la conversación antes de enviar una corrección.",
  },
  ptBR: {
    "studio.queue.withdraw": "Retirar",
    "studio.queue.editing": "Em edição · A mensagem aguarda até você salvar ou cancelar.",
    "studio.queue.changeUnconfirmed": "Não foi possível confirmar a alteração. Confira a conversa antes de enviar uma correção.",
  },
  ar: {
    "studio.queue.withdraw": "سحب",
    "studio.queue.editing": "قيد التعديل · تنتظر الرسالة حتى تحفظ التعديل أو تلغيه.",
    "studio.queue.changeUnconfirmed": "تعذّر تأكيد التغيير. راجع المحادثة قبل إرسال تصحيح.",
  },
  tr: {
    "studio.queue.withdraw": "Geri çek",
    "studio.queue.editing": "Düzenleniyor · Siz kaydedene veya iptal edene kadar mesaj bekler.",
    "studio.queue.changeUnconfirmed": "Değişiklik doğrulanamadı. Düzeltme göndermeden önce konuşmayı kontrol edin.",
  },
  hi: {
    "studio.queue.withdraw": "वापस लें",
    "studio.queue.editing": "संपादन जारी है · जब तक आप सहेजते या रद्द नहीं करते, संदेश रुका रहेगा।",
    "studio.queue.changeUnconfirmed": "बदलाव की पुष्टि नहीं हुई। सुधार भेजने से पहले बातचीत देखें।",
  },
  id: {
    "studio.queue.withdraw": "Tarik",
    "studio.queue.editing": "Sedang diedit · Pesan menunggu hingga Anda menyimpan atau membatalkan.",
    "studio.queue.changeUnconfirmed": "Perubahan belum dikonfirmasi. Periksa percakapan sebelum mengirim koreksi.",
  },
  ja: {
    "studio.queue.withdraw": "取り消す",
    "studio.queue.editing": "編集中 · 保存またはキャンセルするまで送信されません。",
    "studio.queue.changeUnconfirmed": "変更を確認できませんでした。訂正を送信する前に会話を確認してください。",
  },
  ko: {
    "studio.queue.withdraw": "회수",
    "studio.queue.editing": "수정 중 · 저장하거나 취소할 때까지 메시지를 보내지 않습니다.",
    "studio.queue.changeUnconfirmed": "변경을 확인할 수 없습니다. 정정 메시지를 보내기 전에 대화를 확인하세요.",
  },
  ru: {
    "studio.queue.withdraw": "Отозвать",
    "studio.queue.editing": "Редактирование · Сообщение ждёт сохранения или отмены изменений.",
    "studio.queue.changeUnconfirmed": "Не удалось подтвердить изменение. Проверьте переписку перед отправкой исправления.",
  },
  vi: {
    "studio.queue.withdraw": "Thu hồi",
    "studio.queue.editing": "Đang sửa · Tin nhắn sẽ chờ đến khi bạn lưu hoặc hủy.",
    "studio.queue.changeUnconfirmed": "Không thể xác nhận thay đổi. Hãy xem cuộc trò chuyện trước khi gửi nội dung đính chính.",
  },
  zhHans: {
    "studio.queue.withdraw": "撤回",
    "studio.queue.editing": "正在编辑 · 保存或取消前不会发送此消息。",
    "studio.queue.changeUnconfirmed": "无法确认更改。发送更正消息前请先查看对话。",
  },
  zhHant: {
    "studio.queue.withdraw": "撤回",
    "studio.queue.editing": "編輯中 · 儲存或取消前不會傳送此訊息。",
    "studio.queue.changeUnconfirmed": "無法確認變更。傳送更正訊息前請先查看對話。",
  },
} as const
