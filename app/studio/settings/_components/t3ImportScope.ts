import type { CodevalancheUiLocaleTag } from "../../../../lib/localization/codevalancheLocaleCatalog.ts"
import {
  getCodevalancheLocalizationServerSnapshot,
  getCodevalancheLocalizationSnapshot,
} from "../../../../lib/localization/codevalancheLocalizationRuntime.ts"

export const t3ScopeByLocale: Record<CodevalancheUiLocaleTag, string> = {
  ar: "فقط المحادثات المكتملة مع مزود واحد مدعوم. يُستبعد السجل المشترك ومحادثات {sources}.",
  de: "Nur abgeschlossene Unterhaltungen mit einem unterstützten Anbieter. Gemeinsame Verläufe und {sources} sind ausgeschlossen.",
  en: "Only completed conversations with a single supported provider. Shared history and {sources} are excluded.",
  es: "Solo se importan conversaciones terminadas con un único proveedor compatible. Se excluyen el historial compartido y {sources}.",
  fr: "Seules les conversations terminées avec un seul fournisseur compatible sont importées. L’historique partagé et {sources} sont exclus.",
  hi: "सिर्फ़ एक समर्थित प्रदाता के साथ पूरी हुई बातचीत। साझा इतिहास और {sources} शामिल नहीं हैं।",
  id: "Hanya percakapan yang selesai dengan satu penyedia yang didukung. Riwayat bersama dan {sources} tidak disertakan.",
  it: "Solo conversazioni concluse con un unico fornitore supportato. Sono esclusi la cronologia condivisa e {sources}.",
  ja: "対応する単一のプロバイダーで完了した会話のみが対象です。共有履歴と {sources} は除外されます。",
  ko: "지원되는 제공업체 한 곳에서 완료한 대화만 가져옵니다. 공유 기록과 {sources} 대화는 제외됩니다.",
  "pt-BR": "Apenas conversas concluídas com um único provedor compatível. O histórico compartilhado e {sources} ficam de fora.",
  ro: "Doar conversații încheiate cu un singur furnizor acceptat. Sunt excluse istoricul comun și conversațiile din {sources}.",
  ru: "Только завершённые беседы с одним поддерживаемым поставщиком. Общая история и беседы из {sources} исключены.",
  ta: "ஆதரிக்கப்படும் ஒரே வழங்குநருடன் முடிந்த உரையாடல்கள் மட்டும். பகிரப்பட்ட வரலாறும் {sources} ஆகியவையும் விலக்கப்படும்.",
  tr: "Yalnızca desteklenen tek bir sağlayıcıyla tamamlanan konuşmalar içe aktarılır. Paylaşılan geçmiş ve {sources} hariç tutulur.",
  vi: "Chỉ nhập các cuộc trò chuyện đã kết thúc với một nhà cung cấp được hỗ trợ. Loại trừ lịch sử dùng chung và {sources}.",
  "zh-Hans": "仅导入使用同一个受支持的服务商且已完成的对话。排除共享历史记录和 {sources} 对话。",
  "zh-Hant": "僅匯入使用同一個支援的服務供應商且已完成的對話。排除共用記錄和 {sources} 對話。",
}

export function t3ImportScope(sources: string): string {
  const snapshot = typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()
  return t3ScopeByLocale[snapshot.presentation.locale].replace("{sources}", sources)
}
