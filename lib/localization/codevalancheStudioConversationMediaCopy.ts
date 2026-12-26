import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog"

type Labels = readonly [
  compare: string, slider: string, sideBySide: string, overlay: string, dock: string,
  resize: string, previous: string, next: string, seekAudio: string, audioUnavailable: string,
]

const copy = {
  ar: ["مقارنة الصور", "منزلق", "جنبًا إلى جنب", "تراكب", "فتح في اللوحة الجانبية", "تغيير عرض اللوحة", "العنصر السابق", "العنصر التالي", "تقديم الصوت أو إرجاعه", "تعذّر تشغيل الصوت."],
  de: ["Bilder vergleichen", "Schieberegler", "Nebeneinander", "Überlagerung", "Im Seitenbereich öffnen", "Seitenbereich skalieren", "Vorheriges Medium", "Nächstes Medium", "Audioposition", "Audio konnte nicht abgespielt werden."],
  en: ["Compare images", "Slider", "Side-by-side", "Overlay", "Open in side panel", "Resize side panel", "Previous visual", "Next visual", "Seek audio", "Audio could not be played."],
  es: ["Comparar imágenes", "Control deslizante", "En paralelo", "Superposición", "Abrir en el panel lateral", "Ajustar ancho del panel", "Visual anterior", "Visual siguiente", "Posición del audio", "No se pudo reproducir el audio."],
  fr: ["Comparer les images", "Curseur", "Côte à côte", "Superposition", "Ouvrir dans le panneau latéral", "Redimensionner le panneau", "Visuel précédent", "Visuel suivant", "Position audio", "Impossible de lire l’audio."],
  hi: ["इमेज की तुलना करें", "स्लाइडर", "साथ-साथ", "ओवरले", "साइड पैनल में खोलें", "पैनल का आकार बदलें", "पिछला दृश्य", "अगला दृश्य", "ऑडियो की स्थिति बदलें", "ऑडियो चलाया नहीं जा सका।"],
  id: ["Bandingkan gambar", "Penggeser", "Berdampingan", "Tumpang tindih", "Buka di panel samping", "Ubah lebar panel", "Visual sebelumnya", "Visual berikutnya", "Posisi audio", "Audio tidak dapat diputar."],
  it: ["Confronta immagini", "Cursore", "Affiancate", "Sovrapposte", "Apri nel pannello laterale", "Ridimensiona il pannello laterale", "Visuale precedente", "Visuale successivo", "Posizione audio", "Impossibile riprodurre l’audio."],
  ja: ["画像を比較", "スライダー", "並べて表示", "重ねて表示", "サイドパネルで開く", "パネルの幅を変更", "前のビジュアル", "次のビジュアル", "音声の再生位置", "音声を再生できませんでした。"],
  ko: ["이미지 비교", "슬라이더", "나란히", "겹쳐서", "사이드 패널에서 열기", "사이드 패널 크기 조정", "이전 시각 자료", "다음 시각 자료", "오디오 위치 이동", "오디오를 재생할 수 없습니다."],
  "pt-BR": ["Comparar imagens", "Controle deslizante", "Lado a lado", "Sobreposição", "Abrir no painel lateral", "Redimensionar painel", "Visual anterior", "Próximo visual", "Posição do áudio", "Não foi possível reproduzir o áudio."],
  ro: ["Compară imaginile", "Glisor", "Alăturat", "Suprapunere", "Deschide în panoul lateral", "Redimensionează panoul lateral", "Vizualul anterior", "Vizualul următor", "Poziție în audio", "Fișierul audio nu a putut fi redat."],
  ru: ["Сравнить изображения", "Ползунок", "Рядом", "Наложение", "Открыть в боковой панели", "Изменить ширину панели", "Предыдущий материал", "Следующий материал", "Позиция аудио", "Не удалось воспроизвести аудио."],
  ta: ["படங்களை ஒப்பிடவும்", "ஸ்லைடர்", "அருகருகே", "மேலடுக்கு", "பக்கப் பேனலில் திறக்கவும்", "பக்கப் பேனலின் அளவை மாற்றவும்", "முந்தைய காட்சி", "அடுத்த காட்சி", "ஆடியோவில் நகரவும்", "ஆடியோவை இயக்க முடியவில்லை."],
  tr: ["Görselleri karşılaştır", "Kaydırıcı", "Yan yana", "Üst üste", "Yan panelde aç", "Paneli boyutlandır", "Önceki görsel", "Sonraki görsel", "Ses konumu", "Ses oynatılamadı."],
  vi: ["So sánh hình ảnh", "Thanh trượt", "Cạnh nhau", "Chồng lớp", "Mở trong bảng bên", "Đổi chiều rộng bảng", "Hình trước", "Hình tiếp theo", "Vị trí âm thanh", "Không thể phát âm thanh."],
  "zh-Hans": ["比较图片", "滑块", "并排", "叠加", "在侧边面板中打开", "调整侧边面板大小", "上一个视觉内容", "下一个视觉内容", "音频播放位置", "无法播放音频。"],
  "zh-Hant": ["比較影像", "滑桿", "並排", "重疊", "在側邊面板開啟", "調整側邊面板大小", "上一個視覺內容", "下一個視覺內容", "音訊播放位置", "無法播放音訊。"],
} satisfies Record<CodevalancheUiLocaleTag, Labels>

export function studioConversationMediaCopy(locale: CodevalancheUiLocaleTag) {
  const [compare, slider, sideBySide, overlay, dock, resize, previous, next, seekAudio, audioUnavailable] = copy[locale]
  return { compare, slider, sideBySide, overlay, dock, resize, previous, next, seekAudio, audioUnavailable }
}
