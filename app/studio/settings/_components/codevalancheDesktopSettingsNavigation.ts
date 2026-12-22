import { buildCodevalancheSettingsRowSearchTerms } from "./codevalancheSettingsSearchSchema.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { normalizeConversationSearchNeedle } from "../../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"
import {
  Download, ChartColumn as BarChart3, Blocks, Cable, Cat, FolderKanban, GitBranch,
  HardDrive, Inbox, Info, Keyboard, ListChecks, Palette, SquareTerminal as TerminalSquare, Settings,
  MessageSquare, Earth as Globe2, Mic, MonitorCog, Zap, BookText, Network,
} from "@/components/ui/icons"
import type { CodevalancheDesktopSettingsClientResult } from "@/lib/desktop/settings/index.ts"
import type { CodevalancheDesktopSettingsSection } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import type { SegmentOption } from "@/components/ui/segmented-control"
import { readCodevalancheSettingsFormattingLocale, translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { isBrowserRemoteSettingsPolicy, isCodevalancheSettingsSearchEntryAllowed, isCodevalancheSettingsSectionAllowed, type CodevalancheSettingsSectionPolicy } from "../../../../lib/browser-remote/browserRemoteSettingsPolicy.ts"

/** The owner-only device page shared by mobile pairing and browser access. */
export function isCodevalanchePhoneCompanionSettingsSection(section: CodevalancheDesktopSettingsSection): boolean {
  return section === "connections"
}

/**
 * Maps any internal Settings section ID (including sub-tabs and deep links)
 * to the consolidated sidebar item that owns it in the 10-item navigation.
 */
export function resolveCodevalancheDesktopSettingsNavItemId(
  section: CodevalancheDesktopSettingsSection,
  sectionPolicy?: CodevalancheSettingsSectionPolicy,
): CodevalancheDesktopSettingsSection {
  switch (section) {
    case "general":
    case "activityInbox":
    case "power":
      return "general"
    case "appearance":
    case "companion":
      return "appearance"
    case "providers":
    case "localAi":
      return "providers"
    case "plugins":
    case "browser":
    case "computerUse":
      return "plugins"
    case "projects":
    case "sourceControl":
    case "recipes":
      return isCodevalancheSettingsSectionAllowed("projects", sectionPolicy) ? "projects" : "sourceControl"
    case "archive":
    case "import":
      return "archive"
    case "about":
    case "setupGuide":
    case "feedback":
      return "about"
    default:
      return section
  }
}

export function buildCodevalancheDesktopSettingsNavigation(
  input: {
    result: CodevalancheDesktopSettingsClientResult | null
    activeSection: CodevalancheDesktopSettingsSection
    sectionPolicy?: CodevalancheSettingsSectionPolicy
    /**
     * The phone companion preview flag (lib/desktop/codevalancheFeatureFlags.ts).
     * `false` removes Connections and its search entry; omitted keeps them.
     */
    phoneCompanionEnabled?: boolean
    webRemoteEnabled?: boolean
    /** Several PCs: Connections also holds Computers, on its own switch. */
    remotePcsEnabled?: boolean
  },
  settingsSearchQuery: string,
) {
  const workspaceItemId: CodevalancheDesktopSettingsSection =
    isCodevalancheSettingsSectionAllowed("projects", input.sectionPolicy) ? "projects" : "sourceControl"

  // Consolidated 10-item Settings navigation across 3 groups (zero vertical scroll):
  // - App (4): General (+ Power & Activity), Appearance (+ Companion), Shortcuts, Usage & Stats
  // - AI & Tools (3): Your AIs (+ Local models), Voice, Tools & Plugins (+ Browser & Computer use)
  // - Workspace & System (3): Workspace (Projects + Git/Terminal + Recipes), Data & Storage (Archive + Storage + Import), Help & About (About + Setup guide + Help)
  let navGroups: Array<{
    label: string
    items: Array<{
      id: CodevalancheDesktopSettingsSection
      label: string
      icon: typeof Settings
      description: string
    }>
  }> = [
    {
      label: settingsT("settings.navigation.group.app"),
      items: [
        {
          id: "general",
          label: settingsT("settings.common.general"),
          icon: Settings,
          description: settingsT("settings.navigation.workspaceDefaultsAndAccount"),
        },
        {
          id: "appearance",
          label: settingsT("settings.appearance.title"),
          icon: Palette,
          description: settingsT("settings.navigation.themeAndVisualPreferences"),
        },
        {
          id: "shortcuts",
          label: settingsT("settings.navigation.shortcutsShort"),
          icon: Keyboard,
          description: settingsT("settings.navigation.everyKeyBindingCodevalancheListensFor"),
        },
        {
          id: "profile",
          label: settingsT("settings.navigation.usageAndStats"),
          icon: BarChart3,
          description: settingsT("settings.navigation.yourLocalActivityStreaksAndUsage"),
        },
      ],
    },
    {
      label: settingsT("settings.navigation.group.aiTools"),
      items: [
        {
          id: "providers",
          label: settingsT("settings.aiConnections.title"),
          icon: Network,
          description: settingsT("settings.navigation.installedClisSubscriptionsApiKeysAndRuntimeStatus"),
        },
        {
          id: "voice",
          label: settingsT("settings.voice.title"),
          icon: Mic,
          description: settingsT("settings.navigation.dictationSpeechEnginesAndTranscriptionSupport"),
        },
        {
          id: "plugins",
          label: settingsT("settings.navigation.toolsAndPlugins"),
          icon: Blocks,
          description: settingsT("settings.plugins.navDescription"),
        },
      ],
    },
    {
      label: settingsT("settings.navigation.group.workspaceSystem"),
      items: [
        {
          id: workspaceItemId,
          label: settingsT("settings.navigation.workspaceHub"),
          icon: FolderKanban,
          description: settingsT("settings.navigation.diffsGitAndIntegratedTerminal"),
        },
        {
          id: "archive",
          label: settingsT("settings.navigation.dataAndStorage"),
          icon: HardDrive,
          description: settingsT("settings.navigation.autoArchiveInactiveConversationsAndRestoreArchivedOnes"),
        },
        {
          id: "about",
          label: settingsT("settings.navigation.helpAndAbout"),
          icon: Info,
          description: settingsT("settings.navigation.versionAndCompleteReleaseHistory"),
        },
        {
          id: "connections",
          label: settingsT("settings.connections.title"),
          icon: Cable,
          description: settingsT("settings.navigation.trustedDevicesThatCanViewOrControlThis"),
        },
      ],
    },
  ]

  navGroups = navGroups.map((group) => ({
    ...group,
    items: group.items
      .filter((item) => isCodevalancheSettingsSectionAllowed(item.id, input.sectionPolicy))
      .filter((item) => input.phoneCompanionEnabled !== false || input.webRemoteEnabled === true || input.remotePcsEnabled === true || !isCodevalanchePhoneCompanionSettingsSection(item.id))
      .map((item) => isBrowserRemoteSettingsPolicy(input.sectionPolicy) && item.id === "general"
        ? { ...item, description: settingsT("settings.languageAndTime.title") } : item),
  })).filter((group) => group.items.length > 0)

  const activeNavId = resolveCodevalancheDesktopSettingsNavItemId(input.activeSection, input.sectionPolicy)
  const activeSectionLabel = navGroups
    .flatMap((group) => group.items)
    .find((item) => item.id === activeNavId)?.label ?? settingsT("settings.navigation.settings")

  const normalizedSettingsSearchQuery = normalizeConversationSearchNeedle(settingsSearchQuery)
  const locale = readCodevalancheSettingsFormattingLocale()
  const localizedNeedle = normalizeConversationSearchNeedle(settingsSearchQuery.toLocaleLowerCase(locale))

  // The Voice section owns dictation as well. One search entry keeps all of
  // its discoverable terms without showing two identical destinations.
  const voiceSearchKeywords = "voice dictation microphone speech transcription transcribe audio speech engines installed provider support routing offline"

  // A section is found by the rows it holds, in the interface language AND in
  // English, plus retired page names so nothing becomes unfindable.
  const legacySectionRowSearchTerms: Partial<Record<CodevalancheDesktopSettingsSection, string>> = {
    providers: [
      "AI providers AI connections furnizori AI conexiuni AI",
      settingsT("settings.localModels.title"),
      settingsT("settings.navigation.modelsThatRunOnThisPc"),
      "local models local AI offline download models modele locale",
    ].join(" "),
    profile: [
      settingsT("settings.navigation.profile"),
      "profile usage stats activity heatmap streaks",
    ].join(" "),
    shortcuts: [
      settingsT("settings.shortcuts.title"),
      "keyboard shortcuts keybindings hotkeys",
    ].join(" "),
    plugins: [
      settingsT("settings.plugins.title"),
      "plugins mcp tools integrations supabase vercel",
    ].join(" "),
    recipes: [
      studioT("studio.recipes.title"),
      studioT("studio.recipes.add"),
      "recipes reusable prompts templates saved requests slash commands",
    ].join(" "),
    projects: [
      studioT("studio.projectSettings.navTitle"),
      studioT("studio.projectSettings.navDescription"),
      "projects workspace settings",
    ].join(" "),
    archive: [
      settingsT("settings.navigation.appArchive"),
      "archived chats archive storage disk space disk cleanup removed projects",
    ].join(" "),
    general: [
      settingsT("settings.languageAndTime.title"),
      settingsT("settings.language.label"),
      settingsT("settings.timeFormat.label"),
      "language languages interface language translation locale time format clock 12-hour 24-hour",
    ].join(" "),
    appearance: [
      settingsT("settings.appearance.rows.mode.label"),
      settingsT("settings.appearance.rows.theme.label"),
      settingsT("settings.appearance.modes.light.label"),
      settingsT("settings.appearance.modes.dark.label"),
      settingsT("settings.appearance.rows.uiFont.label"),
      settingsT("settings.appearance.rows.codeFont.label"),
      settingsT("settings.appearance.rows.uiDensity.label"),
      settingsT("settings.appearance.rows.chatFontSize.label"),
      settingsT("settings.appearance.rows.accent.label"),
      settingsT("settings.appearance.rows.contrast.label"),
      "theme mode dark mode light mode night colors colours palette font text size density accent contrast app icon",
    ].join(" "),
    about: [
      settingsT("settings.about.title"),
      "about version updates release history legal safe reset",
    ].join(" "),
  }

  const rowSearchTerms = buildCodevalancheSettingsRowSearchTerms(
    (key) => settingsT(key as Parameters<typeof settingsT>[0]),
    (section, key) => {
      if (input.phoneCompanionEnabled === false && key === "settings.surface.phoneNotifications") return false
      if (!isBrowserRemoteSettingsPolicy(input.sectionPolicy)) return true
      if (key.startsWith("settings.quickAsk.")) return false
      if (section !== "general") return true
      if (key.startsWith("settings.language") || key.startsWith("settings.timeFormat.")) return true
      return input.sectionPolicy.composer === true && [
        "settings.surface.defaultFollowUpBehavior", "settings.common.automaticallyContinueNonCriticalQuestions", "settings.common.waitBeforeContinuing",
      ].includes(key)
    },
  )
  const sectionRowSearchTerms = Object.fromEntries(
    Object.entries(rowSearchTerms).map(([section, terms]) => [
      section,
      `${terms} ${legacySectionRowSearchTerms[section as CodevalancheDesktopSettingsSection] ?? ""}`,
    ]),
  )

  const settingsSearchEntries: Array<{
    id: string
    label: string
    description: string
    group: string
    section: CodevalancheDesktopSettingsSection
    icon: typeof Settings
    keywords: string
  }> = [
    ...navGroups.flatMap((group) =>
      group.items.map((item) => ({
        id: item.id,
        label: item.label,
        description: item.description,
        group: group.label,
        section: item.id,
        icon: item.icon,
        keywords: `${item.label} ${item.description} ${group.label} ${item.id === "voice" ? voiceSearchKeywords : ""} ${sectionRowSearchTerms[item.id] ?? ""}`,
      })),
    ),
    // Sub-tab & consolidated section entries keep every individual feature directly discoverable
    // and open the exact target tab inside its parent page.
    {
      id: "companion",
      label: settingsT("settings.companion.title"),
      description: settingsT("settings.companion.navDescription"),
      group: settingsT("settings.appearance.title"),
      section: "companion",
      icon: Cat,
      keywords: `${settingsT("settings.companion.title")} ${settingsT("settings.companion.navDescription")} companion pet cat ${sectionRowSearchTerms.companion ?? ""}`,
    },
    {
      id: "browser",
      label: settingsT("settings.browser.title"),
      description: settingsT("settings.browser.navDescription"),
      group: settingsT("settings.navigation.toolsAndPlugins"),
      section: "browser",
      icon: Globe2,
      keywords: `${settingsT("settings.browser.title")} ${settingsT("settings.browser.navDescription")} browser links downloads history ${sectionRowSearchTerms.browser ?? ""}`,
    },
    {
      id: "computer-use",
      label: settingsT("settings.computerUse.title"),
      description: settingsT("settings.computerUse.navDescription"),
      group: settingsT("settings.navigation.toolsAndPlugins"),
      section: "computerUse",
      icon: MonitorCog,
      keywords: `${settingsT("settings.computerUse.title")} ${settingsT("settings.computerUse.navDescription")} computer use desktop automation ${sectionRowSearchTerms.computerUse ?? ""}`,
    },
    {
      id: "recipes",
      label: studioT("studio.recipes.title"),
      description: studioT("studio.recipes.navDescription"),
      group: settingsT("settings.navigation.workspaceHub"),
      section: "recipes",
      icon: BookText,
      keywords: `${studioT("studio.recipes.title")} ${studioT("studio.recipes.navDescription")} ${legacySectionRowSearchTerms.recipes ?? ""}`,
    },
    {
      id: "import",
      label: settingsT("common.import"),
      description: settingsT("settings.navigation.bringConversationsFromOtherAiApps"),
      group: settingsT("settings.navigation.dataAndStorage"),
      section: "import",
      icon: Download,
      keywords: `${settingsT("common.import")} ${settingsT("settings.navigation.bringConversationsFromOtherAiApps")} import chatgpt cursor claude codex ${sectionRowSearchTerms.import ?? ""}`,
    },
    {
      id: "activity-inbox",
      label: settingsT("settings.activityInbox.title"),
      description: settingsT("settings.activityInbox.navDescription"),
      group: settingsT("settings.common.general"),
      section: "activityInbox",
      icon: Inbox,
      keywords: `${settingsT("settings.activityInbox.searchKeywords")} ${sectionRowSearchTerms.activityInbox ?? ""}`,
    },
    {
      id: "software-updates",
      label: settingsT("settings.navigation.softwareUpdates"),
      description: settingsT("settings.navigation.checkDownloadAndRestartToInstallUpdates"),
      group: settingsT("settings.navigation.helpAndAbout"),
      section: "about",
      icon: Info,
      keywords: "software updates check restart install version about",
    },
    {
      id: "setup-guide",
      label: settingsT("settings.common.setupGuide"),
      description: settingsT("settings.navigation.whatIsSetUpOnThisMachineRe"),
      group: settingsT("settings.navigation.helpAndAbout"),
      section: "setupGuide",
      icon: ListChecks,
      keywords: `setup guide onboarding getting started checklist first run walkthrough what is configured am i set up ${sectionRowSearchTerms.setupGuide ?? ""}`,
    },
    {
      id: "provide-feedback",
      label: settingsT("settings.help.title"),
      description: settingsT("settings.navigation.prepareARedactedFeedbackReportToCopyOr"),
      group: settingsT("settings.navigation.helpAndAbout"),
      section: "feedback",
      icon: MessageSquare,
      keywords: `feedback account provider local ai performance stability device connection feature request copy save local report diagnostic diagnostics zip help ajutor ${sectionRowSearchTerms.feedback ?? ""}`,
    },
    {
      id: "notifications",
      label: settingsT("settings.common.notifications"),
      description: settingsT("settings.navigation.approvalCompletionFailureSoundAndSensitiveDetailRules"),
      group: settingsT("settings.common.general"),
      section: "general",
      icon: Settings,
      keywords: "notifications approval finished failures sound sensitive details",
    },
    {
      id: "composer-behavior",
      label: settingsT("settings.common.composer"),
      description: settingsT("settings.navigation.defaultFollowUpBehaviorAndAutomaticContinuationOf"),
      group: settingsT("settings.common.general"),
      section: "general",
      icon: MessageSquare,
      keywords: "composer follow-up followup behavior queue queued messages steer steering interaction "
        + "automatically continue non-critical questions wait before continuing countdown "
        + "run limit limits per run step steps token tokens budget stop stopped warning off",
    },
    {
      id: "keep-awake",
      label: settingsT("settings.navigation.keepThisPcAwakeDuringActiveTasks"),
      description: settingsT("settings.navigation.preventIdleSleepWhileTasksRunAndRead"),
      group: settingsT("settings.common.general"),
      section: "power",
      icon: Zap,
      keywords: `power sleep awake idle lid close laptop battery performance keep awake hardware acceleration graphics safe mode background activity proxy ${sectionRowSearchTerms.power ?? ""}`,
    },
    {
      id: "user-account",
      label: settingsT("settings.general.account.title"),
      description: settingsT("settings.navigation.profilePreferredNameEmailAndSignOut"),
      group: settingsT("settings.common.general"),
      section: "general",
      icon: Settings,
      keywords: "account user profile name avatar email logout sign out",
    },
    {
      id: "device-connections",
      label: settingsT("settings.navigation.deviceConnections"),
      description: settingsT("settings.navigation.addAndManageTrustedDevicesThatCanView"),
      group: settingsT("settings.navigation.group.workspaceSystem"),
      section: "connections",
      icon: Cable,
      keywords: input.webRemoteEnabled && !input.phoneCompanionEnabled
        ? "connections devices browser pairing access control this PC trusted mac multi pc"
        : "connections devices phone pairing access control this PC trusted mobile bridge",
    },
    {
      id: "terminal-shell",
      label: settingsT("settings.common.terminal"),
      description: settingsT("settings.navigation.integratedTerminalShell"),
      group: settingsT("settings.navigation.workspaceHub"),
      section: "sourceControl",
      icon: TerminalSquare,
      keywords: `terminal shell powershell cmd command prompt git bash location bottom right panel bottom panel side panel integrated terminal shell interactive session ${sectionRowSearchTerms.sourceControl ?? ""}`,
    },
    {
      id: "diff-whitespace",
      label: settingsT("settings.common.sourceControl"),
      description: settingsT("settings.navigation.ignoreWhitespaceChangesByDefaultInDiffs"),
      group: settingsT("settings.navigation.workspaceHub"),
      section: "sourceControl",
      icon: GitBranch,
      keywords: `source control diff whitespace ignore trim spaces indentation changes review git ${sectionRowSearchTerms.sourceControl ?? ""}`,
    },
  ]

  const everySearchWordIn = (text: string, needle: string): boolean => {
    if (text.includes(needle)) return true
    const words = needle.split(/\s+/u).filter(Boolean)
    return words.length > 1 && words.every((word) => text.includes(word))
  }

  const visibleSearchEntries = normalizedSettingsSearchQuery
    ? settingsSearchEntries
        .filter((entry) => isCodevalancheSettingsSearchEntryAllowed(entry.id, entry.section, input.sectionPolicy))
        .filter((entry) => input.phoneCompanionEnabled !== false || input.webRemoteEnabled === true || input.remotePcsEnabled === true || !isCodevalanchePhoneCompanionSettingsSection(entry.section))
        .filter((entry) => {
          const text = `${entry.label} ${entry.description} ${entry.group} ${entry.keywords}`
          const folded = normalizeConversationSearchNeedle(text)
          const localizedFolded = normalizeConversationSearchNeedle(text.toLocaleLowerCase(locale))
          return everySearchWordIn(folded, normalizedSettingsSearchQuery)
            || everySearchWordIn(localizedFolded, localizedNeedle)
        })
        .filter((entry, index, entries) => entries.findIndex((other) => other.section === entry.section && other.label === entry.label) === index)
        .slice(0, 10)
    : []

  return { navGroups, activeNavId, activeSectionLabel, normalizedSettingsSearchQuery, visibleSearchEntries }
}

/**
 * The sections that own preferences a restore can actually put back.
 *
 * Everything else either stores nothing (Setup Guide re-reads the machine on
 * every open; About is a read-out; Provide Feedback composes a report) or
 * stores something a reset must never touch (Connections holds device pairings,
 * Profile holds identity and activity). Those sections used to render the card
 * anyway, permanently disabled, explaining why it could not do anything.
 */
export const CODEVALANCHE_SETTINGS_SECTIONS_WITH_RESTORABLE_PREFERENCES: ReadonlySet<string> = new Set([
  "general",
  "appearance",
  // Not Local Models (owner, 20 Oct 2026): the card at the foot of its three
  // panes reset agent-role picks nobody could see on those panes, and listed
  // the roles it could not reset. Local Models resets its own runtime
  // settings with the small Reset to defaults beside them.
  "activityInbox",
  "shortcuts",
  // Browser: link destinations, full URL, annotation screenshots and the
  // agent's browser modes. Never the history or the remembered sites.
  "browser",
  // Voice: where speech becomes text, the language and the spoken-reply
  // preferences, all in the settings file since 2026-09-23. Never an engine
  // on disk or a saved key.
  "voice",
])

const CODEVALANCHE_DESKTOP_DEFERRED_SETTINGS_SECTIONS = new Set<CodevalancheDesktopSettingsSection>([
  "setupGuide",
  "profile",
  "providers",
  "voice",
  "about",
  "feedback",
])

export function isCodevalancheDesktopDeferredSettingsSection(
  section: CodevalancheDesktopSettingsSection,
): boolean {
  return CODEVALANCHE_DESKTOP_DEFERRED_SETTINGS_SECTIONS.has(section)
}

export function rememberCodevalancheDesktopSettingsSection(
  current: ReadonlySet<CodevalancheDesktopSettingsSection>,
  section: CodevalancheDesktopSettingsSection,
): ReadonlySet<CodevalancheDesktopSettingsSection> {
  if (!isCodevalancheDesktopDeferredSettingsSection(section) || current.has(section)) return current
  const next = new Set(current)
  next.add(section)
  return next
}

export function buildCodevalancheDesktopSettingsSubTabs(
  activeNavId: CodevalancheDesktopSettingsSection,
  sectionPolicy?: CodevalancheSettingsSectionPolicy,
): readonly SegmentOption<CodevalancheDesktopSettingsSection>[] {
  const allowed = (id: CodevalancheDesktopSettingsSection) => isCodevalancheSettingsSectionAllowed(id, sectionPolicy)
  if (activeNavId === "general") {
    return ([
      { value: "general", label: settingsT("settings.common.general"), testId: "settings-subtab-general" },
      { value: "activityInbox", label: settingsT("settings.navigation.tab.systemAndActivity"), testId: "settings-subtab-system-activity" },
    ] as const).filter((tab) => allowed(tab.value))
  }
  if (activeNavId === "appearance") {
    return ([
      { value: "appearance", label: settingsT("settings.navigation.tab.themeAndLayout"), testId: "settings-subtab-appearance" },
      { value: "companion", label: settingsT("settings.companion.title"), testId: "settings-subtab-companion" },
    ] as const).filter((tab) => allowed(tab.value))
  }
  if (activeNavId === "plugins") {
    return ([
      { value: "plugins", label: settingsT("settings.navigation.tab.pluginsAndMcp"), testId: "settings-subtab-plugins" },
      { value: "browser", label: settingsT("settings.browser.title"), testId: "settings-subtab-browser" },
      { value: "computerUse", label: settingsT("settings.computerUse.title"), testId: "settings-subtab-computer-use" },
    ] as const).filter((tab) => allowed(tab.value))
  }
  if (activeNavId === "projects" || activeNavId === "sourceControl") {
    return ([
      { value: "projects", label: studioT("studio.projectSettings.navTitle"), testId: "settings-subtab-projects" },
      { value: "sourceControl", label: settingsT("settings.navigation.tab.gitAndTerminal"), testId: "settings-subtab-git" },
      { value: "recipes", label: studioT("studio.recipes.title"), testId: "settings-subtab-recipes" },
    ] as const).filter((tab) => allowed(tab.value))
  }
  if (activeNavId === "archive") {
    return ([
      { value: "archive", label: settingsT("settings.navigation.tab.archivedAndStorage"), testId: "settings-subtab-archive" },
      { value: "import", label: settingsT("common.import"), testId: "settings-subtab-import" },
    ] as const).filter((tab) => allowed(tab.value))
  }
  if (activeNavId === "about") {
    return ([
      { value: "about", label: settingsT("settings.navigation.tab.aboutAndUpdates"), testId: "settings-subtab-about" },
      { value: "setupGuide", label: settingsT("settings.common.setupGuide"), testId: "settings-subtab-setup-guide" },
      { value: "feedback", label: settingsT("settings.navigation.tab.helpAndDiagnostics"), testId: "settings-subtab-help" },
    ] as const).filter((tab) => allowed(tab.value))
  }
  return []
}
