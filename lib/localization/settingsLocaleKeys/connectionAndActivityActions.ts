export const SETTINGS_CONNECTION_AND_ACTIVITY_ACTIONS_LOCALE_KEYS = [
  {
    key: "settings.connections.error.remoteRelayNotConfigured",
    description: "Connections Settings explanation: Using your phone from outside your home network is not set up in this version of Codevalanche.",
  },
  {
    key: "settings.connections.error.mobileTunnelUnavailable",
    description: "Connections Settings explanation: The phone connection could not start. Reinstall Codevalanche, then try again.",
  },
  {
    key: "settings.connections.error.relayConnectFailed",
    description: "Connections Settings explanation: Codevalanche could not reach the service that connects your phone. Check your internet connection, then restart Codevalanche.",
  },
  {
    key: "settings.connections.error.relayAuthInvalid",
    description: "Connections Settings explanation: The service that connects your phone did not accept Codevalanche's sign-in. Restart Codevalanche; if it keeps happening, contact support.",
  },
  {
    key: "settings.connections.error.portInUse",
    description: "Connections Settings explanation: Another program is using the connection Codevalanche needs for your phone. Close it, then restart Codevalanche.",
  },
  {
    key: "settings.connections.error.bridgeModuleMissing",
    description: "Connections Settings explanation: This install is missing the part that connects your phone. Reinstall Codevalanche.",
  },
  {
    key: "settings.connections.error.registryUnreadable",
    description: "Connections Settings explanation: The list of paired phones could not be read. Restart Codevalanche; if it keeps happening, pair your phone again.",
  },
  {
    key: "settings.connections.error.invalidConfiguration",
    description: "Connections Settings explanation: The phone connection started with settings it could not use. Restart Codevalanche; if it keeps happening, contact support.",
  },
  {
    key: "settings.connections.error.unknown",
    description: "Connections Settings explanation: The phone connection did not start. Restart Codevalanche; if it keeps happening, contact support.",
  },
  {
    key: "settings.connections.error.lanPairingRequiresTls",
    description: "Connections Settings explanation: Codevalanche is not ready to pair a phone yet. Restart Codevalanche; if it keeps happening, reinstall it.",
  },
  {
    key: "settings.connections.error.lanPairingNoNetwork",
    description: "Connections Settings explanation: This computer is not on a network a phone could reach. Join the same Wi-Fi as your phone, then try again.",
  },
  {
    key: "settings.connections.error.lanPairingEnvelopeUnavailable",
    description: "Connections Settings explanation: This install is missing the part that pairs phones. Reinstall Codevalanche.",
  },
  {
    key: "settings.connections.error.lanPairingEnvelopeInvalid",
    description: "Connections Settings explanation: Codevalanche could not make a safe pairing code. Restart Codevalanche; if it keeps happening, contact support.",
  },
  {
    key: "settings.connections.error.couldNotOpenPairing",
    description: "Connections Settings explanation: Could not open pairing: {error}",
    placeholders: ["error"],
  },
  {
    key: "settings.connections.error.remoteRelayUnavailable",
    description: "Connections Settings explanation: The service that connects your phone did not answer. Check your internet connection, then try again.",
  },
  {
    key: "settings.connections.error.lanPairingNonceUnavailable",
    description: "Connections Settings explanation: Codevalanche could not mint the one-time value that keeps a pairing code single-use, so it published nothing.",
  },
  {
    key: "settings.connections.error.hostAuthorityUnavailable",
    description: "Connections Settings explanation: This build ships no bridge runtime, so device pairing cannot start.",
  },
  {
    key: "settings.connections.error.unauthorizedSender",
    description: "Connections Settings explanation: Codevalanche did not recognize that phone. Remove the phone, then pair it again.",
  },
  {
    key: "settings.connections.error.bridgeNotReady",
    description: "Connections Settings explanation: The phone connection is still starting. Wait a moment, then try again.",
  },
  {
    key: "settings.connections.error.bridgeRequestFailed",
    description: "Connections Settings explanation: Codevalanche could not reach the bridge on this computer, so the request never answered.",
  },
  {
    key: "settings.import.conversationsFound",
    description: "How many conversations an import source contains.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.providers.duration.weekly",
    description: "Provider usage window label for a weekly rate limit.",
  },
  {
    key: "settings.providers.duration.weeklyAllModels",
    description: "Provider usage window label for the weekly limit that covers every model.",
  },
  {
    key: "settings.providers.duration.fiveHour",
    description: "Provider usage window label for a five-hour rate limit.",
  },
  { key: "settings.providers.duration.daily", description: "Usage card: a limit window of one day." },
  { key: "settings.providers.duration.monthly", description: "Usage card: a limit window of one month." },
  { key: "settings.providers.duration.hours", description: "Usage card: a limit window of a whole number of hours.", placeholders: ["count"] },
  { key: "settings.providers.duration.days", description: "Usage card: a limit window of a whole number of days.", placeholders: ["count"] },
  {
    key: "settings.providers.percent",
    description: "Provider usage percentage formatted in the interface locale.",
    placeholders: ["count"],
  },
  {
    key: "settings.providers.resetsInMinutes",
    description: "Provider usage window reset countdown in minutes.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.providers.resetsInHours",
    description: "Provider usage window reset countdown in hours.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.providers.resetsInHoursMinutes",
    description: "Provider usage window reset countdown with hours and minutes.",
    placeholders: ["hours","minutes"],
  },
  {
    key: "settings.providers.resetsAt",
    description: "Provider usage window reset date and time.",
    placeholders: ["date","time"],
  },
  {
    key: "settings.providers.noReading",
    description: "Provider usage card state when no reading exists.",
  },
  {
    key: "settings.providers.windowLimit",
    description: "Provider usage limit label with the provider-reported window.",
    placeholders: ["window"],
  },
  {
    key: "settings.providers.windowStatus",
    description: "Provider usage window and its current status.",
    placeholders: ["window","status"],
  },
  {
    key: "settings.providers.windowUnknownNow",
    description: "Provider usage window whose current status is unknown.",
    placeholders: ["window"],
  },
  {
    key: "settings.providers.windowUnknownNowLastSeen",
    description: "Provider usage window whose current status is unknown, with its last observed status.",
    placeholders: ["window","status"],
  },
  {
    key: "settings.providers.live",
    description: "Provider usage freshness state backed by current evidence.",
  },
  {
    key: "settings.providers.stale",
    description: "Provider usage freshness state when evidence is stale.",
  },
  {
    key: "settings.providers.staleLastSeen",
    description: "Provider usage stale state with the last-seen relative time.",
    placeholders: ["time"],
  },
  {
    key: "settings.providers.cacheRead",
    description: "Cached tokens read during the last provider turn.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.providers.cacheWrite",
    description: "Cached tokens written during the last provider turn.",
    placeholders: ["count"],
    plural: true,
  },
  {
    key: "settings.providers.cacheDetails",
    description: "Parenthetical cached-token details on the last-turn summary.",
    placeholders: ["details"],
  },
  {
    key: "settings.providers.localHistoryTokens",
    description: "Claude usage card: fresh tokens (input + output) Claude Code recorded in its own local session history over the last 24 hours, 7 days and 30 days; each placeholder is an already formatted compact number.",
    placeholders: ["day","week","month"],
  },
  {
    key: "settings.providers.lastTurnTokens",
    description: "Fresh tokens used by the last provider turn, plus optional cache details.",
    placeholders: ["count","cache"],
    plural: true,
  },
  { key: "settings.about.rollout.canary", description: "About update audit label for a canary rollout." },
  { key: "settings.about.rollout.staged", description: "About update audit label for a staged rollout." },
  { key: "settings.about.rollout.general", description: "About update audit label for a general rollout." },
  { key: "settings.connections.never", description: "A connected device has never been seen." },
  { key: "settings.profileShare.postText", description: "Default authored text for a shared Codevalanche activity card." },
  { key: "settings.profileShare.redditTitle", description: "Default Reddit title for a shared Codevalanche activity card." },
  {
    key: "settings.activityInbox.title",
    description: "Activity Inbox Settings copy: Activity Inbox",
  },
  {
    key: "settings.activityInbox.navDescription",
    description: "Activity Inbox Settings copy: What the Activity overlay is allowed to show",
  },
  {
    key: "settings.activityInbox.searchKeywords",
    description: "Activity Inbox Settings copy: activity inbox overlay panel sections modules visibility repository pull request editor recap pinned messages text markers project instructions notepad usage outputs computer use browser sources background processes restore points provider health aggregate usage environment file",
  },
  {
    key: "settings.activityInbox.defaultOpen.label",
    description: "Activity Inbox Settings copy: Open Activity when Codevalanche starts",
  },
  {
    key: "settings.activityInbox.defaultOpen.description",
    description: "Activity Inbox Settings copy: Shows the Activity overlay once when the app opens. Otherwise it opens only when you click its icon.",
  },
  {
    key: "settings.activityInbox.groups.workspace.label",
    description: "Activity Inbox Settings copy: Workspace",
  },
  {
    key: "settings.activityInbox.groups.conversation.label",
    description: "Activity Inbox Settings copy: This conversation",
  },
  {
    key: "settings.activityInbox.groups.codevalanche.label",
    description: "Activity Inbox Settings copy: Codevalanche",
  },
  {
    key: "settings.activityInbox.modules.repository.label",
    description: "Activity Inbox Settings copy: Repository",
  },
  {
    key: "settings.activityInbox.modules.repository.description",
    description: "Activity Inbox Settings copy: The GitHub repository this workspace is connected to.",
  },
  {
    key: "settings.activityInbox.modules.pull_request.label",
    description: "Activity Inbox Settings copy: Pull request",
  },
  {
    key: "settings.activityInbox.modules.pull_request.description",
    description: "Activity Inbox Settings copy: The open pull request for the current branch, its checks and its review comments.",
  },
  {
    key: "settings.activityInbox.modules.pinned_messages.label",
    description: "Activity Inbox Settings copy: Pinned messages",
  },
  {
    key: "settings.activityInbox.modules.pinned_messages.description",
    description: "Activity Inbox Settings copy: Messages you pinned from the transcript.",
  },
  {
    key: "settings.activityInbox.modules.codevalanche_outputs.label",
    description: "Activity Inbox Settings copy: Codevalanche outputs",
  },
  {
    key: "settings.activityInbox.modules.codevalanche_outputs.description",
    description: "Activity Inbox Settings copy: Files and artifacts the agent produced in this conversation.",
  },
  {
    key: "settings.activityInbox.modules.computer_use.label",
    description: "Activity Inbox Settings copy: Computer Use",
  },
  {
    key: "settings.activityInbox.modules.computer_use.description",
    description: "Activity Inbox Settings copy: The live Computer Use session and its Picture-in-Picture window.",
  },
  {
    key: "settings.activityInbox.modules.browser.label",
    description: "Activity Inbox Settings copy: Browser",
  },
  {
    key: "settings.activityInbox.modules.browser.description",
    description: "Activity Inbox Settings copy: The running preview server and the browser panel that opens it.",
  },
  {
    key: "settings.activityInbox.modules.background_processes.label",
    description: "Activity Inbox Settings copy: Background processes",
  },
  {
    key: "settings.activityInbox.modules.background_processes.description",
    description: "Activity Inbox Settings copy: Preview servers, terminals and agents still running in this workspace.",
  },
  {
    key: "settings.activityInbox.modules.machine_load.label",
    description: "Activity Inbox Settings copy: Machine load (this PC's processor, memory and disks)",
  },
  {
    key: "settings.activityInbox.modules.machine_load.description",
    description: "Activity Inbox Settings copy: Processor, memory and free disk space on this PC, measured only while the panel is open.",
  },
] as const
