import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

type Labels = readonly [target: string, notice: string, update: string]

const labels = {
  ar: ["التثبيت في", "لا يدرج الدليل الأذونات المطلوبة. راجع المصدر قبل التثبيت.", "الأذونات الحالية غير معروفة. راجع المصدر لمعرفة الأذونات التي ستُضاف أو تُسحب عند التحديث."],
  de: ["Installation in", "Der Katalog nennt die angeforderten Berechtigungen nicht. Prüfe vor der Installation die Quelle.", "Die aktuellen Berechtigungen sind unbekannt. Prüfe an der Quelle, welche Rechte beim Update hinzukommen oder entfallen."],
  en: ["Install in", "The directory does not list the requested permissions. Check the source before installing.", "Current permissions are unknown. Check the source to see what access the update adds or removes."],
  es: ["Instalar en", "El catálogo no indica los permisos solicitados. Consulta la fuente antes de instalar.", "Se desconocen los permisos actuales. Consulta la fuente para saber qué permisos añade o retira la actualización."],
  fr: ["Installer dans", "Le catalogue ne précise pas les autorisations demandées. Vérifiez la source avant l’installation.", "Les autorisations actuelles sont inconnues. Vérifiez à la source les droits que la mise à jour ajoute ou retire."],
  hi: ["यहाँ इंस्टॉल करें", "सूची में माँगी गई अनुमतियाँ नहीं दी गई हैं। इंस्टॉल करने से पहले स्रोत की जाँच करें।", "मौजूदा अनुमतियाँ अज्ञात हैं। स्रोत पर जाँचें कि अपडेट से कौन सी अनुमतियाँ जुड़ेंगी या हटेंगी।"],
  id: ["Pasang di", "Katalog tidak mencantumkan izin yang diminta. Periksa sumber sebelum memasang.", "Izin saat ini tidak diketahui. Periksa sumber untuk mengetahui izin yang ditambahkan atau dicabut saat pembaruan."],
  it: ["Installa in", "Il catalogo non indica le autorizzazioni richieste. Controlla la fonte prima di installare.", "Le autorizzazioni attuali sono sconosciute. Verifica alla fonte quali accessi vengono aggiunti o revocati con l’aggiornamento."],
  ja: ["インストール先", "カタログに必要な権限の記載がありません。インストール前に提供元で確認してください。", "現在の権限は不明です。更新で追加または削除される権限を提供元で確認してください。"],
  ko: ["설치 대상", "목록에 요청한 권한이 표시되지 않습니다. 설치하기 전에 출처를 확인하세요.", "현재 권한을 알 수 없습니다. 업데이트로 추가되거나 삭제되는 권한을 제공처에서 확인하세요."],
  "pt-BR": ["Instalar em", "O catálogo não informa as permissões solicitadas. Consulte a fonte antes de instalar.", "As permissões atuais são desconhecidas. Consulte a fonte para saber quais permissões a atualização adiciona ou remove."],
  ro: ["Instalare în", "Catalogul nu precizează permisiunile cerute. Verifică sursa înainte de instalare.", "Permisiunile actuale sunt necunoscute. Verifică la sursă ce acces se adaugă sau se retrage la actualizare."],
  ru: ["Установка в", "В каталоге нет списка запрашиваемых разрешений. Перед установкой проверьте источник.", "Текущие разрешения неизвестны. Проверьте у источника, какие разрешения добавит или отзовёт обновление."],
  ta: ["நிறுவும் இடம்", "கோரப்படும் அனுமதிகளை அடைவு பட்டியலிடவில்லை. நிறுவும் முன் மூலத்தைச் சரிபார்க்கவும்.", "தற்போதைய அனுமதிகள் தெரியவில்லை. புதுப்பிப்பு எந்த அணுகலைச் சேர்க்கிறது அல்லது அகற்றுகிறது எனக் காண மூலத்தைச் சரிபார்க்கவும்."],
  tr: ["Kurulum hedefi", "Katalogda istenen izinler belirtilmiyor. Kurmadan önce kaynağı kontrol edin.", "Mevcut izinler bilinmiyor. Güncellemeyle hangi izinlerin ekleneceğini veya kaldırılacağını kaynaktan kontrol edin."],
  vi: ["Cài đặt vào", "Danh mục không nêu các quyền được yêu cầu. Hãy kiểm tra nguồn trước khi cài đặt.", "Chưa rõ các quyền hiện tại. Hãy kiểm tra nguồn để biết bản cập nhật sẽ thêm hoặc thu hồi những quyền nào."],
  "zh-Hans": ["安装到", "目录未列出请求的权限。请在安装前查看来源。", "当前权限未知。请查看来源，了解更新会新增或移除哪些权限。"],
  "zh-Hant": ["安裝至", "目錄未列出要求的權限。請在安裝前查看來源。", "目前的權限不明。請查看來源，了解更新會新增或移除哪些權限。"],
} satisfies Record<CodevalancheUiLocaleTag, Labels>

export function pluginAccessCopy(locale: CodevalancheUiLocaleTag) {
  const [target, notice, update] = labels[locale]
  return { target, notice, update }
}
