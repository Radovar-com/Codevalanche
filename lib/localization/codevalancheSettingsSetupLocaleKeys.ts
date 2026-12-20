import type { CodevalancheLocaleKeyDefinition } from "./codevalancheLocaleKeys.ts"

export const CODEVALANCHE_SETTINGS_SETUP_LOCALE_KEY_DEFINITIONS = [
  {
    key: "settings.setup.check.skipped",
    description: "Setup Guide (Settings) and the walk's Models slide: headline of a check whose step the person skipped.",
  },
  {
    key: "settings.setup.check.skippedDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: a skipped check's detail; {detail} is the check's own full sentence, then this explains the skip.",
    placeholders: ["detail"],
  },
  {
    key: "settings.setup.check.nothingToConfigure",
    description: "Setup Guide (Settings) and the walk's Models slide: headline for a step that configures nothing.",
  },
  {
    key: "settings.setup.check.nothingToConfigureDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail for a step that only explains things.",
  },
  {
    key: "settings.setup.check.checkingDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail while a check is still reading.",
  },
  {
    key: "settings.setup.check.readFailedDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when a check's read failed; the raw reason is shown on the row's technical line, not here.",
  },
  {
    key: "settings.setup.check.privacy.checking",
    description: "Setup Guide (Settings) and the walk's Models slide: privacy check headline while reading.",
  },
  {
    key: "settings.setup.check.privacy.readFailed",
    description: "Setup Guide (Settings) and the walk's Models slide: privacy check headline when the read failed.",
  },
  {
    key: "settings.setup.check.privacy.notRead",
    description: "Setup Guide (Settings) and the walk's Models slide: privacy check headline before the person has read it.",
  },
  {
    key: "settings.setup.check.privacy.notReadDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: privacy check detail before the person has read it.",
  },
  {
    key: "settings.setup.check.privacy.readDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: privacy check detail once read.",
  },
  {
    key: "settings.setup.check.providers.checking",
    description: "Setup Guide (Settings) and the walk's Models slide: AI apps check headline while reading; Claude Code and Codex are product names.",
  },
  {
    key: "settings.setup.check.providers.readFailed",
    description: "Setup Guide (Settings) and the walk's Models slide: AI apps check headline when the read failed.",
  },
  {
    key: "settings.setup.check.providers.notCheckedRecently",
    description: "Setup Guide (Settings) and the walk's Models slide: AI apps check headline when the reading is old.",
  },
  {
    key: "settings.setup.check.providers.staleSignedInDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: old reading that showed signed-in apps; {tools} is a \" · \"-separated list of product names.",
    placeholders: ["tools"],
  },
  {
    key: "settings.setup.check.providers.staleDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: old reading that showed nothing signed in.",
  },
  {
    key: "settings.setup.check.providers.installedNotSignedIn",
    description: "Setup Guide (Settings) and the walk's Models slide: AI apps check headline: found, not signed in.",
  },
  {
    key: "settings.setup.check.providers.installedNotSignedInDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail for installed apps without a session; {tools} is a \" · \"-separated list of product names.",
    placeholders: ["tools"],
  },
  {
    key: "settings.setup.check.providers.noneConnected",
    description: "Setup Guide (Settings) and the walk's Models slide: AI apps check headline when nothing is installed or signed in.",
  },
  {
    key: "settings.setup.check.providers.noneConnectedDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when neither Claude Code nor Codex was found; names the three ways to connect an AI.",
  },
  {
    key: "settings.setup.check.providers.signedIn",
    description: "Setup Guide (Settings) and the walk's Models slide: AI apps check headline when signed in; {tools} is a \" · \"-separated list of product names.",
    placeholders: ["tools"],
  },
  {
    key: "settings.setup.check.providers.signedInDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when a signed-in session was observed.",
  },
  {
    key: "settings.setup.check.localAi.checking",
    description: "Setup Guide (Settings) and the walk's Models slide: local models check headline while measuring.",
  },
  {
    key: "settings.setup.check.localAi.readFailed",
    description: "Setup Guide (Settings) and the walk's Models slide: local models check headline when the read failed.",
  },
  {
    key: "settings.setup.check.localAi.installed",
    description: "Setup Guide (Settings) and the walk's Models slide: headline with the number of installed local models (label, then number — no plural agreement needed).",
    placeholders: ["count"],
  },
  {
    key: "settings.setup.check.localAi.installedRunningDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when a local model is installed and the engine answers.",
  },
  {
    key: "settings.setup.check.localAi.installedIdleDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when a local model is installed but the engine is not running yet.",
  },
  {
    key: "settings.setup.check.localAi.downloadFailed",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when the starter model download stopped.",
  },
  {
    key: "settings.setup.check.localAi.downloadFailedDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when the starter model download stopped.",
  },
  {
    key: "settings.setup.check.localAi.downloadQueued",
    description: "Setup Guide (Settings) and the walk's Models slide: headline while the starter model download waits to start.",
  },
  {
    key: "settings.setup.check.localAi.downloadRunning",
    description: "Setup Guide (Settings) and the walk's Models slide: headline while the starter model downloads (no percentage known).",
  },
  {
    key: "settings.setup.check.localAi.downloadRunningPercent",
    description: "Setup Guide (Settings) and the walk's Models slide: headline while the starter model downloads; {percent} is a whole number followed by the percent sign.",
    placeholders: ["percent"],
  },
  {
    key: "settings.setup.check.localAi.downloadPaused",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when the starter model download is paused (no percentage known).",
  },
  {
    key: "settings.setup.check.localAi.downloadPausedPercent",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when the starter model download is paused; {percent} is a whole number followed by the percent sign.",
    placeholders: ["percent"],
  },
  {
    key: "settings.setup.check.localAi.downloadActiveDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail while the starter model download is queued, running or paused.",
  },
  {
    key: "settings.setup.check.localAi.cannotRun",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when the machine is too small for the starter model.",
  },
  {
    key: "settings.setup.check.localAi.cannotRunDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when the machine is too small; {reason} is the measured reason sentence.",
    placeholders: ["reason"],
  },
  {
    key: "settings.setup.check.localAi.cannotRunReasonUnknown",
    description: "Setup Guide (Settings) and the walk's Models slide: fallback reason when the hardware measurement gave no sentence.",
  },
  {
    key: "settings.setup.check.localAi.freeSpaceUnmeasured",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when free disk space could not be measured.",
  },
  {
    key: "settings.setup.check.localAi.freeSpaceUnmeasuredDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when free space is unknown; {size} is the download size like \"4.2 GB\".",
    placeholders: ["size"],
  },
  {
    key: "settings.setup.check.localAi.freeSpaceUnmeasuredDetailNoSize",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when free space is unknown and the download size is unknown too.",
  },
  {
    key: "settings.setup.check.localAi.notEnoughSpace",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when the drive is too full for the starter model.",
  },
  {
    key: "settings.setup.check.localAi.notEnoughSpaceDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when the drive is too full; {size} and {free} are sizes like \"4.2 GB\".",
    placeholders: ["size","free"],
  },
  {
    key: "settings.setup.check.localAi.noModel",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when no local model is installed.",
  },
  {
    key: "settings.setup.check.localAi.noModelOfferDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: offer to install the starter model; {model} is its exact name, {size} a size like \"4.2 GB\".",
    placeholders: ["model","size"],
  },
  {
    key: "settings.setup.check.localAi.noModelOfferDetailNoSize",
    description: "Setup Guide (Settings) and the walk's Models slide: offer to install the starter model when its size is unknown; {model} is its exact name.",
    placeholders: ["model"],
  },
  {
    key: "settings.setup.check.localAi.noModelNoOfferDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when this build has no local model to offer.",
  },
  {
    key: "settings.setup.check.project.checking",
    description: "Setup Guide (Settings) and the walk's Models slide: project check headline while reading.",
  },
  {
    key: "settings.setup.check.project.readFailed",
    description: "Setup Guide (Settings) and the walk's Models slide: project check headline when the read failed.",
  },
  {
    key: "settings.setup.check.project.noneOpen",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when projects exist but none is open.",
  },
  {
    key: "settings.setup.check.project.noneYet",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when there is no project at all.",
  },
  {
    key: "settings.setup.check.project.noneOpenDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when projects exist but none is open (label, then number).",
    placeholders: ["count"],
  },
  {
    key: "settings.setup.check.project.noneYetDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when there is no project at all.",
  },
  {
    key: "settings.setup.check.project.open",
    description: "Setup Guide (Settings) and the walk's Models slide: headline naming the open project; {project} is its exact name.",
    placeholders: ["project"],
  },
  {
    key: "settings.setup.check.project.unnamed",
    description: "Setup Guide (Settings) and the walk's Models slide: stand-in name for an open project that has no name.",
  },
  {
    key: "settings.setup.check.project.openDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail once a project folder is open.",
  },
  {
    key: "settings.setup.check.firstTask.checking",
    description: "Setup Guide (Settings) and the walk's Models slide: first task check headline while reading.",
  },
  {
    key: "settings.setup.check.firstTask.readFailed",
    description: "Setup Guide (Settings) and the walk's Models slide: first task check headline when the read failed.",
  },
  {
    key: "settings.setup.check.firstTask.reviewed",
    description: "Setup Guide (Settings) and the walk's Models slide: headline with the number of reviewed changes (label, then number).",
    placeholders: ["count"],
  },
  {
    key: "settings.setup.check.firstTask.reviewedDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail once the person decided on a proposed change.",
  },
  {
    key: "settings.setup.check.firstTask.decisionAccepted",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line: the latest review decision was to accept; {path} is the file path, exact.",
    placeholders: ["path"],
  },
  {
    key: "settings.setup.check.firstTask.decisionRejected",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line: the latest review decision was to reject; {path} is the file path, exact.",
    placeholders: ["path"],
  },
  {
    key: "settings.setup.check.firstTask.waiting",
    description: "Setup Guide (Settings) and the walk's Models slide: headline with the number of changes waiting for a decision (label, then number).",
    placeholders: ["count"],
  },
  {
    key: "settings.setup.check.firstTask.waitingDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when a task proposed changes that wait for a decision.",
  },
  {
    key: "settings.setup.check.firstTask.waitingEvidence",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line with the number of files waiting for review (label, then number).",
    placeholders: ["count"],
  },
  {
    key: "settings.setup.check.firstTask.notRun",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when no task has run yet.",
  },
  {
    key: "settings.setup.check.firstTask.notRunDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail inviting the person to run the prepared read-only task.",
  },
  {
    key: "settings.setup.check.companion.checking",
    description: "Setup Guide (Settings) and the walk's Models slide: phone pairing check headline while reading.",
  },
  {
    key: "settings.setup.check.companion.readFailed",
    description: "Setup Guide (Settings) and the walk's Models slide: phone pairing check headline when the read failed.",
  },
  {
    key: "settings.setup.check.companion.unavailable",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when this build cannot pair a phone.",
  },
  {
    key: "settings.setup.check.companion.unavailableDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: fallback detail when this build cannot pair a phone.",
  },
  {
    key: "settings.setup.check.companion.paired",
    description: "Setup Guide (Settings) and the walk's Models slide: headline with the number of paired phones (label, then number).",
    placeholders: ["count"],
  },
  {
    key: "settings.setup.check.companion.pairedDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail once a phone is paired.",
  },
  {
    key: "settings.setup.check.companion.notPaired",
    description: "Setup Guide (Settings) and the walk's Models slide: headline when no phone is paired.",
  },
  {
    key: "settings.setup.check.companion.readyDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when pairing is ready and no phone is paired.",
  },
  {
    key: "settings.setup.check.companion.notReadyDetail",
    description: "Setup Guide (Settings) and the walk's Models slide: detail when the pairing service is not running; its raw status is on the technical line.",
  },
  {
    key: "settings.setup.evidence.pairing",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line: the pairing service's raw status word, exact, after a label.",
    placeholders: ["status"],
  },
  {
    key: "settings.setup.evidence.statusUnknown",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line: a status that was not reported.",
  },
  {
    key: "settings.setup.evidence.toolNotInstalled",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line for one AI app; {tool} is its exact name.",
    placeholders: ["tool"],
  },
  {
    key: "settings.setup.evidence.toolSignedIn",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line for one AI app; {tool} is its exact name and version.",
    placeholders: ["tool"],
  },
  {
    key: "settings.setup.evidence.toolNotSignedIn",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line for one AI app; {tool} is its exact name and version.",
    placeholders: ["tool"],
  },
  {
    key: "settings.setup.evidence.freeSpace",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line: free disk space; {size} is a size like \"40 GB\".",
    placeholders: ["size"],
  },
  {
    key: "settings.setup.evidence.freeSpaceUnmeasured",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line: free disk space could not be measured.",
  },
  {
    key: "settings.setup.evidence.hardwareRunnable",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line: the hardware check says the starter model can run.",
  },
  {
    key: "settings.setup.evidence.hardwareUnverified",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line: the hardware check has not answered yet.",
  },
  {
    key: "settings.setup.evidence.hardwareInsufficient",
    description: "Setup Guide (Settings) and the walk's Models slide: technical line: the hardware check says the starter model cannot run.",
  },
] as const satisfies readonly CodevalancheLocaleKeyDefinition[]
