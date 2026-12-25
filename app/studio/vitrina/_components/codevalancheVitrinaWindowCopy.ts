import { vitrinaCopy } from "@/lib/localization/codevalancheVitrinaCopy"
import type { CodevalancheUiLocaleTag } from "@/lib/localization/codevalancheLocaleCatalog"

type WindowCopy = readonly [title: string, scenario: string, succeeds: string, retry: string, description: string, failed: string, completed: string]

const copy = {
  ar: ["النوافذ والطبقات", "نتيجة التأكيد", "نجاح", "إخفاق ثم إعادة المحاولة", "هذا ملف تجريبي للعرض فقط.", "لم تُحذف عينة الملف. أعد المحاولة.", "حُذفت عينة الملف."],
  de: ["Fenster und Einblendungen", "Bestätigungsergebnis", "Erfolg", "Fehler und Wiederholung", "Diese Beispieldatei dient nur der Vorschau.", "Die Beispieldatei konnte nicht gelöscht werden. Versuche es erneut.", "Die Beispieldatei wurde gelöscht."],
  en: ["Windows and overlays", "Confirmation outcome", "Success", "Fail and retry", "This sample file is used for the preview.", "The sample file could not be deleted. Try again.", "Sample file deleted."],
  es: ["Ventanas y superposiciones", "Resultado de la confirmación", "Correcto", "Error y reintento", "Este archivo de muestra se usa para la vista previa.", "No se pudo eliminar el archivo de muestra. Inténtalo de nuevo.", "Archivo de muestra eliminado."],
  fr: ["Fenêtres et superpositions", "Résultat de la confirmation", "Réussite", "Échec et nouvelle tentative", "Ce fichier d’exemple sert à l’aperçu.", "Impossible de supprimer le fichier d’exemple. Réessayez.", "Fichier d’exemple supprimé."],
  hi: ["विंडो और ओवरले", "पुष्टि का नतीजा", "सफल", "विफलता और दोबारा प्रयास", "यह नमूना फ़ाइल पूर्वावलोकन के लिए है।", "नमूना फ़ाइल हटाई नहीं जा सकी। दोबारा प्रयास करें।", "नमूना फ़ाइल हटा दी गई।"],
  id: ["Jendela dan lapisan", "Hasil konfirmasi", "Berhasil", "Gagal dan coba lagi", "Berkas contoh ini digunakan untuk pratinjau.", "Berkas contoh tidak dapat dihapus. Coba lagi.", "Berkas contoh dihapus."],
  it: ["Finestre e sovrapposizioni", "Esito della conferma", "Riuscita", "Errore e nuovo tentativo", "Questo file di esempio serve per l’anteprima.", "Impossibile eliminare il file di esempio. Riprova.", "File di esempio eliminato."],
  ja: ["ウィンドウとオーバーレイ", "確認の結果", "成功", "失敗と再試行", "このサンプルファイルはプレビュー用です。", "サンプルファイルを削除できませんでした。再試行してください。", "サンプルファイルを削除しました。"],
  ko: ["창 및 오버레이", "확인 결과", "성공", "실패 및 재시도", "이 예제 파일은 미리 보기에 사용됩니다.", "예제 파일을 삭제하지 못했습니다. 다시 시도하세요.", "예제 파일을 삭제했습니다."],
  "pt-BR": ["Janelas e sobreposições", "Resultado da confirmação", "Sucesso", "Falha e nova tentativa", "Este arquivo de exemplo é usado na prévia.", "Não foi possível excluir o arquivo de exemplo. Tente novamente.", "Arquivo de exemplo excluído."],
  ro: ["Ferestre și suprapuneri", "Rezultatul confirmării", "Succes", "Eșec și reîncercare", "Fișierul demonstrativ este folosit pentru previzualizare.", "Fișierul demonstrativ nu a putut fi șters. Încearcă din nou.", "Fișier demonstrativ șters."],
  ru: ["Окна и наложения", "Результат подтверждения", "Успех", "Сбой и повтор", "Этот учебный файл используется для предпросмотра.", "Не удалось удалить учебный файл. Повторите попытку.", "Учебный файл удалён."],
  ta: ["சாளரங்களும் மேலடுக்குகளும்", "உறுதிப்படுத்தலின் விளைவு", "வெற்றி", "தோல்வியடைந்து மீண்டும் முயற்சி", "இந்த மாதிரிக் கோப்பு முன்னோட்டத்துக்குப் பயன்படுகிறது.", "மாதிரிக் கோப்பை நீக்க முடியவில்லை. மீண்டும் முயற்சிக்கவும்.", "மாதிரிக் கோப்பு நீக்கப்பட்டது."],
  tr: ["Pencereler ve katmanlar", "Onay sonucu", "Başarılı", "Başarısızlık ve yeniden deneme", "Bu örnek dosya önizleme için kullanılır.", "Örnek dosya silinemedi. Yeniden deneyin.", "Örnek dosya silindi."],
  vi: ["Cửa sổ và lớp phủ", "Kết quả xác nhận", "Thành công", "Thất bại và thử lại", "Tệp mẫu này dùng để xem trước.", "Không thể xóa tệp mẫu. Hãy thử lại.", "Đã xóa tệp mẫu."],
  "zh-Hans": ["窗口和浮层", "确认结果", "成功", "失败并重试", "此示例文件用于预览。", "无法删除示例文件。请重试。", "示例文件已删除。"],
  "zh-Hant": ["視窗與浮層", "確認結果", "成功", "失敗並重試", "此範例檔案用於預覽。", "無法刪除範例檔案。請重試。", "已刪除範例檔案。"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, WindowCopy>>

export function vitrinaWindowTitle(locale: CodevalancheUiLocaleTag): string {
  return vitrinaCopy(copy, locale)[0]
}

export function vitrinaWindowCopy(locale: CodevalancheUiLocaleTag) {
  const [title, scenario, succeeds, retry, description, failed, completed] = vitrinaCopy(copy, locale)
  return { title, scenario, succeeds, retry, description, failed, completed }
}
