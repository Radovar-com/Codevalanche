import { expect, test } from '../../fixtures/installed'
import type { Locator, TestInfo } from '@playwright/test'
import { api, enterGuest, home, type JourneyApp } from '../../lib/user-journeys'

// Fixed, reviewed UI copy. Never import translation bundles or the translator under test.
export const localeCopy = {
  "ar": {"option":"Arabic (Modern Standard)","ownName":"العربية (المعيارية الحديثة)","dir":"rtl","settings":"الإعدادات","english":"الإنجليزية","languageLabel":"لغة الواجهة","languageTitle":"اللغة والوقت","timeLabel":"تنسيق الوقت","appearance":"المظهر","general":"عام","back":"العودة إلى التطبيق","dark":"داكن","projects":"المشاريع","projectSearch":"ابحث عن مشروع…","tasks":"المهام","taskSearch":"ابحث في المهام…","newAction":"جديدة"},
  "de": {"option":"German","ownName":"Deutsch","dir":"ltr","settings":"Einstellungen","english":"Englisch","languageLabel":"Benutzeroberflächensprache","languageTitle":"Sprache und Zeit","timeLabel":"Zeitformat","appearance":"Erscheinungsbild","general":"Allgemein","back":"Zurück zur App","dark":"Dunkel","projects":"Projekte","projectSearch":"Projekte suchen…","tasks":"Aufgaben","taskSearch":"Aufgaben suchen…","newAction":"Neu"},
  "en": {"option":"English","ownName":"English","dir":"ltr","settings":"Settings","english":"English","languageLabel":"Interface language","languageTitle":"Language and time","timeLabel":"Time format","appearance":"Appearance","general":"General","back":"Back to the app","dark":"Dark","projects":"Projects","projectSearch":"Search projects…","tasks":"Tasks","taskSearch":"Search tasks…","newAction":"New"},
  "es": {"option":"Spanish","ownName":"Español","dir":"ltr","settings":"Ajustes","english":"Inglés","languageLabel":"Idioma de la interfaz","languageTitle":"Idioma y hora","timeLabel":"Formato de hora","appearance":"Apariencia","general":"General","back":"Volver a la aplicación","dark":"Oscuro","projects":"Proyectos","projectSearch":"Buscar proyectos…","tasks":"Tareas","taskSearch":"Buscar tareas…","newAction":"Nueva"},
  "fr": {"option":"French","ownName":"Français","dir":"ltr","settings":"Paramètres","english":"Anglais","languageLabel":"Langue de l’interface","languageTitle":"Langue et heure","timeLabel":"Format de l’heure","appearance":"Apparence","general":"Général","back":"Retour à l’application","dark":"Sombre","projects":"Projets","projectSearch":"Rechercher un projet…","tasks":"Tâches","taskSearch":"Rechercher des tâches…","newAction":"Nouvelle"},
  "hi": {"option":"Hindi","ownName":"हिन्दी","dir":"ltr","settings":"सेटिंग्स","english":"अंग्रेज़ी","languageLabel":"इंटरफ़ेस की भाषा","languageTitle":"भाषा और समय","timeLabel":"समय का फ़ॉर्मेट","appearance":"दिखावट","general":"सामान्य","back":"ऐप पर वापस जाएँ","dark":"डार्क","projects":"प्रोजेक्ट","projectSearch":"प्रोजेक्ट खोजें…","tasks":"कार्य","taskSearch":"कार्य खोजें…","newAction":"नया"},
  "id": {"option":"Indonesian","ownName":"Indonesia","dir":"ltr","settings":"Pengaturan","english":"Inggris","languageLabel":"Bahasa antarmuka","languageTitle":"Bahasa dan waktu","timeLabel":"Format waktu","appearance":"Tampilan","general":"Umum","back":"Kembali ke aplikasi","dark":"Gelap","projects":"Proyek","projectSearch":"Cari proyek…","tasks":"Tugas","taskSearch":"Cari tugas…","newAction":"Baru"},
  "it": {"option":"Italian","ownName":"Italiano","dir":"ltr","settings":"Impostazioni","english":"Inglese","languageLabel":"Lingua dell'interfaccia","languageTitle":"Lingua e orario","timeLabel":"Formato dell'ora","appearance":"Aspetto","general":"Generale","back":"Torna all’app","dark":"Scuro","projects":"Progetti","projectSearch":"Cerca un progetto…","tasks":"Attività","taskSearch":"Cerca attività…","newAction":"Nuova"},
  "ja": {"option":"Japanese","ownName":"日本語","dir":"ltr","settings":"設定","english":"英語","languageLabel":"表示言語","languageTitle":"言語と時刻","timeLabel":"時刻形式","appearance":"外観","general":"一般","back":"アプリに戻る","dark":"ダーク","projects":"プロジェクト","projectSearch":"プロジェクトを検索…","tasks":"タスク","taskSearch":"タスクを検索…","newAction":"新規"},
  "ko": {"option":"Korean","ownName":"한국어","dir":"ltr","settings":"설정","english":"영어","languageLabel":"인터페이스 언어","languageTitle":"언어 및 시간","timeLabel":"시간 형식","appearance":"모양","general":"일반","back":"앱으로 돌아가기","dark":"다크","projects":"프로젝트","projectSearch":"프로젝트 검색…","tasks":"작업","taskSearch":"작업 검색…","newAction":"새로 만들기"},
  "pt-BR": {"option":"Portuguese (Brazil)","ownName":"Português (Brasil)","dir":"ltr","settings":"Configurações","english":"Inglês","languageLabel":"Idioma da interface","languageTitle":"Idioma e horário","timeLabel":"Formato de hora","appearance":"Aparência","general":"Geral","back":"Voltar ao app","dark":"Escuro","projects":"Projetos","projectSearch":"Buscar projetos…","tasks":"Tarefas","taskSearch":"Buscar tarefas…","newAction":"Nova"},
  "ro": {"option":"Romanian","ownName":"Română","dir":"ltr","settings":"Setări","english":"Engleză","languageLabel":"Limba interfeței","languageTitle":"Limbă și oră","timeLabel":"Formatul orei","appearance":"Aspect","general":"General","back":"Înapoi la aplicație","dark":"Întunecat","projects":"Proiecte","projectSearch":"Caută un proiect…","tasks":"Sarcini","taskSearch":"Caută sarcini…","newAction":"Nou"},
  "ru": {"option":"Russian","ownName":"Русский","dir":"ltr","settings":"Настройки","english":"Английский","languageLabel":"Язык интерфейса","languageTitle":"Язык и время","timeLabel":"Формат времени","appearance":"Внешний вид","general":"Общие","back":"Назад в приложение","dark":"Тёмный","projects":"Проекты","projectSearch":"Найти проект…","tasks":"Задачи","taskSearch":"Поиск задач…","newAction":"Новая"},
  "ta": {"option":"Tamil","ownName":"தமிழ்","dir":"ltr","settings":"அமைப்புகள்","english":"ஆங்கிலம்","languageLabel":"இடைமுக மொழி","languageTitle":"மொழியும் நேரமும்","timeLabel":"நேர வடிவம்","appearance":"தோற்றம்","general":"பொது","back":"செயலிக்குத் திரும்பவும்","dark":"இருண்ட","projects":"புராஜெக்ட்கள்","projectSearch":"புராஜெக்ட்களைத் தேடவும்…","tasks":"பணிகள்","taskSearch":"பணிகளைத் தேடவும்…","newAction":"புதியது"},
  "tr": {"option":"Turkish","ownName":"Türkçe","dir":"ltr","settings":"Ayarlar","english":"İngilizce","languageLabel":"Arayüz dili","languageTitle":"Dil ve zaman","timeLabel":"Saat formatı","appearance":"Görünüm","general":"Genel","back":"Uygulamaya dön","dark":"Koyu","projects":"Projeler","projectSearch":"Proje ara…","tasks":"Görevler","taskSearch":"Görev ara…","newAction":"Yeni"},
  "vi": {"option":"Vietnamese","ownName":"Tiếng Việt","dir":"ltr","settings":"Cài đặt","english":"Tiếng Anh","languageLabel":"Ngôn ngữ giao diện","languageTitle":"Ngôn ngữ và thời gian","timeLabel":"Định dạng thời gian","appearance":"Giao diện","general":"Chung","back":"Quay lại ứng dụng","dark":"Tối","projects":"Dự án","projectSearch":"Tìm dự án…","tasks":"Tác vụ","taskSearch":"Tìm tác vụ…","newAction":"Mới"},
  "zh-Hans": {"option":"Chinese (Simplified)","ownName":"中文（简体）","dir":"ltr","settings":"设置","english":"英语","languageLabel":"界面语言","languageTitle":"语言和时间","timeLabel":"时间格式","appearance":"外观","general":"常规","back":"返回 Codevalanche","dark":"深色","projects":"项目","projectSearch":"搜索项目…","tasks":"任务","taskSearch":"搜索任务…","newAction":"新建"},
  "zh-Hant": {"option":"Chinese (Traditional)","ownName":"中文（繁體）","dir":"ltr","settings":"設定","english":"英語","languageLabel":"介面語言","languageTitle":"語言與時間","timeLabel":"時間格式","appearance":"外觀","general":"一般","back":"返回 Codevalanche","dark":"深色","projects":"專案","projectSearch":"搜尋專案…","tasks":"任務","taskSearch":"搜尋任務…","newAction":"新增"},
} as const

export type Locale = keyof typeof localeCopy
const languageSection = (app: JourneyApp) => app.page.getByTestId('codevalanche-language-settings')
const generalTab = (app: JourneyApp) => app.page.locator('#codevalanche-settings-tab-general')
const appearanceTab = (app: JourneyApp) => app.page.locator('#codevalanche-settings-tab-appearance')
const appearanceTitle = (app: JourneyApp) => app.page.locator('#codevalanche-appearance-title')
const appearanceKey = 'codevalanche-appearance-v1'

export function languagePrerequisites() {
  test.skip(process.platform !== 'win32',
    'Probele G folosesc EXE instalat pentru Windows. Fixture-ul installed verifică aplicația, profilul dedicat și CLI-urile reale; skip pe alt sistem nu înseamnă PASS.')
}


async function currentLocale(app: JourneyApp): Promise<Locale> {
  const locale = await app.page.locator('html').getAttribute('lang')
  expect(Object.keys(localeCopy), 'Limba proiectată trebuie să fie una dintre cele 18 limbi livrate.').toContain(locale)
  return locale as Locale
}

export async function openGeneral(app: JourneyApp) {
  await enterGuest(app)
  if (!(await generalTab(app).isVisible())) {
    // The account footer really exposes the translated Settings button, without a test id.
    const sidebar = app.page.getByTestId('codevalanche-studio-conversation-sidebar')
    const controls = Object.values(localeCopy).map(copy => sidebar.getByRole('button', { name: copy.settings, exact: true }))
    await controls.slice(1).reduce((all, control) => all.or(control), controls[0]).click()
  }
  await generalTab(app).click()
  await expect(languageSection(app)).toBeVisible({ timeout: 30_000 })
  await expect(languageSection(app).getByRole('combobox').first()).toBeEnabled({ timeout: 30_000 })
}

async function choose(app: JourneyApp, optionLabel: string, locale: Locale) {
  const current = localeCopy[await currentLocale(app)]
  const trigger = languageSection(app).getByRole('combobox', { name: current.languageLabel, exact: true })
  await expect(trigger).toBeEnabled()
  await trigger.click()
  await app.page.getByRole('option', { name: optionLabel, exact: true }).click()
  await expect(app.page.locator('html')).toHaveAttribute('lang', locale, { timeout: 30_000 })
  await expect(app.page.locator('html')).toHaveAttribute('dir', localeCopy[locale].dir)
  await expect(languageSection(app).getByRole('combobox', { name: localeCopy[locale].languageLabel, exact: true }))
    .toHaveText(localeCopy[locale].ownName)
  await expect.poll(async () => (await api(app, '/api/codevalanche-desktop/settings')).settings.localization.uiLocale,
    { timeout: 30_000, message: 'Alegerea din UI trebuie salvată de autoritatea settings, înainte de restart.' }).toBe(locale)
}

/** All writes use the real language selector; expected copy is frozen above. */
export async function setLanguage(app: JourneyApp, locale: Locale) {
  await openGeneral(app)
  const current = await currentLocale(app)
  if (current !== 'en') {
    await choose(app, localeCopy[current].english, 'en')
  }
  // EN must also observe a real change, rather than passing on the baseline's default.
  if (locale === 'en') {
    await choose(app, localeCopy.ro.option, 'ro')
    await choose(app, localeCopy.ro.english, 'en')
  } else {
    await choose(app, localeCopy[locale].option, locale)
  }
}

async function savedLocale(app: JourneyApp, locale: Locale) {
  const saved = await api(app, '/api/codevalanche-desktop/settings')
  expect(saved.writable).toBe(true)
  expect(saved.settings.localization.uiLocale).toBe(locale)
  await expect(app.page.locator('html')).toHaveAttribute('lang', locale)
  await expect(app.page.locator('html')).toHaveAttribute('dir', localeCopy[locale].dir)
}

/** Bounded text geometry: known labels only, with 2 CSS px rounding tolerance. */
async function readable(label: Locator) {
  await expect(label).toBeVisible()
  await label.scrollIntoViewIfNeeded()
  await expect.poll(() => label.evaluate(element => {
    const issues: string[] = []
    const box = element.getBoundingClientRect()
    const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    let count = 0
    for (let node = text.nextNode(); node; node = text.nextNode()) {
      if (!node.textContent?.trim()) continue
      const parent = node.parentElement
      if (!parent || getComputedStyle(parent).display === 'none' || parent.closest('[aria-hidden="true"]')) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      for (const rect of Array.from(range.getClientRects())) {
        if (!rect.width || !rect.height) continue
        count++
        if (rect.left < box.left - 2 || rect.right > box.right + 2 || rect.top < box.top - 2 || rect.bottom > box.bottom + 2) issues.push('text-outside-label')
        if (rect.left < -2 || rect.right > innerWidth + 2 || rect.top < -2 || rect.bottom > innerHeight + 2) issues.push('text-outside-viewport')
        for (let ancestor: Element | null = parent; ancestor; ancestor = ancestor.parentElement) {
          const style = getComputedStyle(ancestor), bounds = ancestor.getBoundingClientRect()
          const clipped = /^(hidden|clip|auto|scroll)$/u
          if (clipped.test(style.overflowX) && (rect.left < bounds.left - 2 || rect.right > bounds.right + 2)) issues.push('horizontal-clipping')
          if (clipped.test(style.overflowY) && (rect.top < bounds.top - 2 || rect.bottom > bounds.bottom + 2)) issues.push('vertical-clipping')
        }
      }
    }
    if (count === 0) issues.push('no-rendered-text')
    return [...new Set(issues)]
  }), { timeout: 5_000, message: 'Eticheta cunoscută trebuie să fie vizibilă integral, inclusiv în strămoșii care taie conținutul.' }).toEqual([])
}

async function noHorizontalOverflow(root: Locator, app: JourneyApp) {
  const metrics = await root.evaluate(element => ({ scroll: element.scrollWidth, client: element.clientWidth }))
  expect(metrics.client).toBeGreaterThan(0)
  expect(metrics.scroll - metrics.client, 'Ecranul nu trebuie să necesite derulare orizontală.').toBeLessThanOrEqual(2)
  const viewport = await app.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  expect(viewport.scroll - viewport.client, 'Documentul nu trebuie să depășească orizontal viewport-ul.').toBeLessThanOrEqual(2)
}

/** Computes effective foreground/background from rendered CSS, never token constants. */
async function contrast(label: Locator, info: TestInfo, name: string) {
  await label.scrollIntoViewIfNeeded()
  await expect.poll(() => label.evaluate(element => {
    for (let parent: Element | null = element; parent; parent = parent.parentElement) {
      if (Number(getComputedStyle(parent).opacity) !== 1) return false
    }
    return true
  }), { timeout: 5_000, message: 'Contrastul se măsoară după încheierea tranziției de opacitate.' }).toBe(true)
  const measured = await label.evaluate(element => {
    type Color = [number, number, number, number]
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })!
    const color = (css: string): Color => {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = css
      context.fillRect(0, 0, 1, 1)
      const data = context.getImageData(0, 0, 1, 1).data
      return [data[0] / 255, data[1] / 255, data[2] / 255, data[3] / 255]
    }
    const over = (top: Color, bottom: Color): Color => {
      const alpha = top[3] + bottom[3] * (1 - top[3])
      return [0, 1, 2].map(i => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / alpha).concat(alpha) as Color
    }
    const parents: Element[] = []
    for (let parent: Element | null = element; parent; parent = parent.parentElement) parents.unshift(parent)
    let background: Color = [1, 1, 1, 1]
    const styles = parents.map(parent => getComputedStyle(parent))
    for (const style of styles) {
      if (Number(style.opacity) !== 1) throw Error('Contrastul acestei etichete cere compunerea unui grup cu opacity; nu se raportează un raport aproximativ.')
    }
    // An opaque descendant hides earlier backgrounds; do not reject an image behind it.
    let opaque = 0
    styles.forEach((style, index) => { if (color(style.backgroundColor)[3] === 1) opaque = index })
    for (const style of styles.slice(opaque)) {
      if (style.backgroundImage !== 'none') throw Error('Contrastul acestei etichete cere analiză de imagine; fundalul CSS nu este o culoare simplă.')
      background = over(color(style.backgroundColor), background)
    }
    const style = getComputedStyle(element)
    const foreground = over(color(style.color), background)
    const luminance = (rgb: Color) => rgb.slice(0, 3).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
    const a = luminance(foreground), b = luminance(background)
    const size = parseFloat(style.fontSize), bold = Number(style.fontWeight) >= 700
    return { ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), minimum: size >= 24 || (bold && size >= 18.6667) ? 3 : 4.5,
      foreground, background, fontSize: size, fontWeight: style.fontWeight }
  })
  await info.attach(`contrast-${name}`, { body: Buffer.from(JSON.stringify(measured)), contentType: 'application/json' })
  expect(measured.ratio, `Contrastul măsurat pentru ${name}`).toBeGreaterThanOrEqual(measured.minimum)
}

async function capture(app: JourneyApp, info: TestInfo, name: string) {
  // Attachments are produced only when these currently unrun tests actually execute.
  await info.attach(name, { body: await app.page.screenshot({ animations: 'disabled', timeout: 10_000 }), contentType: 'image/png' })
}

export async function inspectScreens(app: JourneyApp, info: TestInfo, locale: Locale, phase: string, checkContrast = false, dark = false) {
  const copy = localeCopy[locale]
  await openGeneral(app)
  await savedLocale(app, locale)
  await app.page.evaluate(async () => { await document.fonts.ready })
  const dialog = app.page.getByRole('dialog')
  const general = dialog.getByRole('heading', { name: copy.general, exact: true })
  await expect(general).toBeVisible()
  await readable(general)
  if (checkContrast) await contrast(general, info, `${phase}-general-heading`)
  const section = languageSection(app)
  const heading = section.getByRole('heading', { name: copy.languageTitle, exact: true })
  await expect(heading).toHaveText(copy.languageTitle)
  await readable(heading)
  if (checkContrast) await contrast(heading, info, `${phase}-language-heading`)
  const language = section.getByRole('combobox', { name: copy.languageLabel, exact: true })
  await expect(language).toHaveText(copy.ownName)
  await readable(language.locator('[data-slot="select-value"]'))
  await readable(section.getByText(copy.languageLabel, { exact: true }))
  await expect(section.getByRole('combobox', { name: copy.timeLabel, exact: true })).toBeVisible()
  await readable(section.getByText(copy.timeLabel, { exact: true }))
  await noHorizontalOverflow(section, app)
  await capture(app, info, `${phase}-${locale}-general-language`)

  await expect(appearanceTab(app)).toHaveText(copy.appearance)
  await appearanceTab(app).click()
  const appearance = appearanceTitle(app)
  await expect(appearance).toHaveText(copy.appearance)
  await readable(appearance)
  const mode = dialog.locator('[data-appearance-row="mode"]')
  const darkRadio = mode.getByRole('radio', { name: copy.dark, exact: true })
  await expect(darkRadio).toBeVisible()
  await readable(darkRadio.locator('[data-appearance-mode-label]'))
  if (dark) await expect(darkRadio).toHaveAttribute('aria-checked', 'true')
  if (checkContrast) await contrast(appearance, info, `${phase}-appearance-heading`)
  await noHorizontalOverflow(dialog.locator('.codevalanche-desktop-settings-panel'), app)
  await capture(app, info, `${phase}-${locale}-appearance`)
  await dialog.getByRole('button', { name: copy.back, exact: true }).click()
  await expect(dialog).not.toBeVisible()

  await home(app)
  const projects = app.page.getByTestId('board-projects')
  await expect(projects).toHaveAttribute('aria-label', copy.projects)
  const projectsHeading = projects.getByRole('heading', { name: copy.projects, exact: true })
  await readable(projectsHeading)
  const newProject = projects.getByTestId('board-new')
  await expect(newProject).toHaveText(copy.newAction)
  await readable(newProject)
  await expect(projects.getByTestId('board-search')).toHaveAttribute('placeholder', copy.projectSearch)
  if (checkContrast) {
    await contrast(projectsHeading, info, `${phase}-projects-heading`)
    await contrast(newProject, info, `${phase}-projects-new`)
  }
  await noHorizontalOverflow(projects, app)
  await capture(app, info, `${phase}-${locale}-projects`)

  await app.page.getByTestId('sidebar-board-conversations').click()
  const tasks = app.page.getByTestId('board-conversations')
  await expect(tasks).toHaveAttribute('aria-label', copy.tasks)
  const tasksHeading = tasks.getByRole('heading', { name: copy.tasks, exact: true })
  await readable(tasksHeading)
  await expect(tasks.getByTestId('board-new')).toHaveText(copy.newAction)
  await readable(tasks.getByTestId('board-new'))
  await expect(tasks.getByTestId('board-search')).toHaveAttribute('placeholder', copy.taskSearch)
  if (checkContrast) {
    await contrast(tasksHeading, info, `${phase}-tasks-heading`)
    await contrast(tasks.getByTestId('board-new'), info, `${phase}-tasks-new`)
  }
  await noHorizontalOverflow(tasks, app)
  await capture(app, info, `${phase}-${locale}-tasks`)
  if (dark) await expect(app.page.locator('html')).toHaveAttribute('data-theme-variant', 'dark')
}

export async function languageJourney(app: JourneyApp, info: TestInfo, locale: Locale) {
  await app.page.setViewportSize({ width: 1280, height: 800 })
  await setLanguage(app, locale)
  await inspectScreens(app, info, locale, 'before-restart')
  await app.restart()
  await app.page.setViewportSize({ width: 1280, height: 800 })
  await enterGuest(app)
  await savedLocale(app, locale)
  await inspectScreens(app, info, locale, 'after-restart')
}

export async function chooseDark(app: JourneyApp, locale: Locale) {
  await openGeneral(app)
  await appearanceTab(app).click()
  const mode = app.page.locator('[data-appearance-row="mode"]')
  // First choose light, so a baseline already dark cannot satisfy the transition.
  await mode.locator('[role="radio"][data-value="light"]').click()
  await expect(app.page.locator('html')).toHaveAttribute('data-theme-variant', 'light')
  await mode.getByRole('radio', { name: localeCopy[locale].dark, exact: true }).click()
  await expect(mode.locator('[role="radio"][data-value="dark"]')).toHaveAttribute('aria-checked', 'true')
  await expect(app.page.locator('html')).toHaveAttribute('data-theme-mode', 'dark')
  await expect(app.page.locator('html')).toHaveAttribute('data-theme-variant', 'dark')
  await expect.poll(async () => {
    const result = await api(app, '/api/codevalanche/studio-ui-state')
    const stored = result.studioUiState.rendererPreferences[appearanceKey]
    return stored ? JSON.parse(stored).preference : null
  }, { timeout: 15_000, message: 'Tema aleasă în UI trebuie să ajungă în oglinda durabilă a profilului.' }).toBe('dark')
}

export async function durableTheme(app: JourneyApp) {
  const result = await api(app, '/api/codevalanche/studio-ui-state')
  const stored = result.studioUiState.rendererPreferences[appearanceKey]
  expect(typeof stored).toBe('string')
  expect(JSON.parse(stored).preference).toBe('dark')
  expect(await app.page.evaluate(key => localStorage.getItem(key), appearanceKey)).toBe(stored)
  return stored as string
}
