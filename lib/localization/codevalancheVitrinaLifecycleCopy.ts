import { vitrinaCopy } from "./codevalancheVitrinaCopy.ts"
import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

const labels = {
  en: ["Application updates", "Windows installer", "Interactive examples with local sample data.", "These screens are rendered by the Windows installer. Visual verification requires an isolated Windows run.", "Workspace panels"],
  ro: ["Actualizările aplicației", "Program de instalare Windows", "Exemple interactive cu date demonstrative locale.", "Aceste ecrane sunt afișate de programul de instalare Windows. Verificarea vizuală cere o rulare Windows izolată.", "Panourile spațiului de lucru"],
  ar: ["تحديثات التطبيق", "مثبّت Windows", "أمثلة تفاعلية ببيانات محلية تجريبية.", "يعرض مثبّت Windows هذه الشاشات. يتطلب التحقق البصري تشغيلًا معزولًا على Windows.", "لوحات مساحة العمل"],
  de: ["App-Updates", "Windows-Installationsprogramm", "Interaktive Beispiele mit lokalen Beispieldaten.", "Diese Bildschirme gehören zum Windows-Installationsprogramm. Die Sichtprüfung erfordert einen isolierten Windows-Lauf.", "Bereiche des Arbeitsbereichs"],
  es: ["Actualizaciones de la aplicación", "Instalador de Windows", "Ejemplos interactivos con datos locales de prueba.", "Estas pantallas las muestra el instalador de Windows. La revisión visual requiere una ejecución aislada en Windows.", "Paneles del espacio de trabajo"],
  fr: ["Mises à jour de l’application", "Programme d’installation Windows", "Exemples interactifs avec des données locales de démonstration.", "Ces écrans sont affichés par le programme d’installation Windows. La vérification visuelle requiert une exécution Windows isolée.", "Panneaux de l’espace de travail"],
  hi: ["ऐप अपडेट", "Windows इंस्टॉलर", "स्थानीय नमूना डेटा वाले इंटरैक्टिव उदाहरण।", "ये स्क्रीन Windows इंस्टॉलर दिखाता है। दृश्य जाँच के लिए अलग Windows वातावरण में चलाना ज़रूरी है।", "वर्कस्पेस पैनल"],
  id: ["Pembaruan aplikasi", "Penginstal Windows", "Contoh interaktif dengan data sampel lokal.", "Layar ini ditampilkan oleh penginstal Windows. Verifikasi visual memerlukan pengujian Windows terisolasi.", "Panel ruang kerja"],
  it: ["Aggiornamenti dell’app", "Programma di installazione Windows", "Esempi interattivi con dati locali di prova.", "Queste schermate sono mostrate dal programma di installazione Windows. La verifica visiva richiede un’esecuzione isolata su Windows.", "Pannelli dello spazio di lavoro"],
  ja: ["アプリのアップデート", "Windows インストーラー", "ローカルのサンプルデータを使った操作可能な例です。", "これらの画面は Windows インストーラーが表示します。外観の確認には、隔離された Windows 環境での実行が必要です。", "ワークスペースのパネル"],
  ko: ["앱 업데이트", "Windows 설치 프로그램", "로컬 샘플 데이터를 사용하는 대화형 예제입니다.", "이 화면은 Windows 설치 프로그램에서 표시합니다. 시각적 검증은 격리된 Windows 환경에서 실행해야 합니다.", "작업 공간 패널"],
  "pt-BR": ["Atualizações do aplicativo", "Instalador do Windows", "Exemplos interativos com dados locais de teste.", "Estas telas são exibidas pelo instalador do Windows. A verificação visual requer uma execução isolada no Windows.", "Painéis do espaço de trabalho"],
  ru: ["Обновления приложения", "Установщик Windows", "Интерактивные примеры с локальными тестовыми данными.", "Эти экраны показывает установщик Windows. Для визуальной проверки нужен запуск в изолированной среде Windows.", "Панели рабочей среды"],
  ta: ["செயலியின் புதுப்பிப்புகள்", "Windows நிறுவி", "உள்ளூர் மாதிரித் தரவுடன் ஊடாடும் எடுத்துக்காட்டுகள்.", "இந்தத் திரைகளை Windows நிறுவி வரைகிறது. காட்சிச் சரிபார்ப்புக்குத் தனிமைப்படுத்தப்பட்ட Windows இயக்கம் தேவை.", "பணியிடப் பேனல்கள்"],
  tr: ["Uygulama güncellemeleri", "Windows yükleyicisi", "Yerel örnek verilerle etkileşimli örnekler.", "Bu ekranlar Windows yükleyicisi tarafından gösterilir. Görsel doğrulama için yalıtılmış bir Windows ortamında çalıştırma gerekir.", "Çalışma alanı panelleri"],
  vi: ["Cập nhật ứng dụng", "Trình cài đặt Windows", "Ví dụ tương tác với dữ liệu mẫu cục bộ.", "Các màn hình này do trình cài đặt Windows hiển thị. Cần chạy trong môi trường Windows biệt lập để kiểm tra giao diện.", "Các bảng trong không gian làm việc"],
  "zh-Hans": ["应用更新", "Windows 安装程序", "使用本地示例数据的交互示例。", "这些界面由 Windows 安装程序显示。视觉验证需要在隔离的 Windows 环境中运行。", "工作区面板"],
  "zh-Hant": ["應用程式更新", "Windows 安裝程式", "使用本機範例資料的互動範例。", "這些畫面由 Windows 安裝程式顯示。視覺驗證需要在隔離的 Windows 環境中執行。", "工作區面板"],
} satisfies Partial<Record<CodevalancheUiLocaleTag, readonly [string, string, string, string, string]>>

export function vitrinaLifecycleCopy(locale: CodevalancheUiLocaleTag) {
  const [updates, installer, sample, nativeEvidence, panels] = vitrinaCopy(labels, locale)
  return { updates, installer, sample, nativeEvidence, panels }
}
