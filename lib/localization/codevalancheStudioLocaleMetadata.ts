import type { CodevalancheStudioLocaleKey } from "./codevalancheStudioLocaleKeys.ts"

/**
 * The run-status sentences a finished turn writes into a transcript.
 *
 * Measured on 0.2.6475, 2026-09-04: these read Romanian inside an English
 * interface because they were authored as server-side literals, and the
 * localization scanner reads only `.tsx`.
 */
export const CODEVALANCHE_STUDIO_RUN_STATUS_PLACEHOLDERS = {
  "studio.runStatus.codexQuotaRefusal": ["reset"],
  "studio.runStatus.codexQuotaRefusalNamed": ["window", "reset"],
  "studio.runStatus.filesTouched": ["files"],
  "studio.runStatus.runFailedBecause": ["reason"],
  "studio.runStatus.automationRunFailed": ["reason"],
  "studio.runStatus.workedOnRequestWithModel": ["model"],
  // Lot D — D6 (Q84, Q83).
  "studio.runStatus.receiptNoChangeEditAskedGitIgnored": ["paths"],
  "studio.runStatus.receiptNoChangeClaimedGitIgnored": ["paths"],
  "studio.runStatus.receiptWriteReportedNoChange": ["paths"],
  "studio.runStatus.receiptWriteReportedNoChangeGitIgnored": ["paths", "ignoredPaths"],
  "studio.runStatus.receiptPathsAndMore": ["paths", "count"],
  "studio.runStatus.failureProviderRateLimited": ["provider"],
  "studio.runStatus.failureProviderNoCredit": ["provider"],
  "studio.runStatus.failureLocalModelDownloadingNamed": ["model", "percent"],
  "studio.runStatus.failureLocalModelArchitectureNamed": ["architecture"],
  "studio.run.providerRateLimited": ["provider", "retry"],
  "studio.run.providerOverloaded": ["provider", "retry"],
  "studio.run.providerError": ["provider", "retry"],
  "studio.run.retryCountedIn": ["attempt", "max", "seconds"],
  "studio.run.retryCounted": ["attempt", "max"],
  "studio.run.retryIn": ["seconds"],
  "studio.run.connectionLost": ["retry"],
  // 9 Oct 2026: the RC-4 line for a typed refusal from the person's own engine.
  "studio.run.harnessRetrying": ["detail"],
  "studio.run.harnessError": ["detail"],
} as const

export const CODEVALANCHE_STUDIO_REMAINING_PLACEHOLDERS = {
  // n10 lot de limbi 2: every bundle has always named these; only the declaration was silent.
  "studio.composer.referenceMissing": ["name"],
  "studio.projects.configuration.instructionsOver": ["count"],
  "studio.projects.configuration.seenFound": ["files"],
  "studio.projects.configuration.seenChanged": ["files"],
  "studio.projects.configuration.seenMissing": ["files"],
  "studio.projects.configuration.seenUnreadable": ["files"],
  "studio.runCard.question.progress": ["answered", "total"],
  "studio.voice.menu.listenTo": ["voice"],
  "studio.run.localModelQueued": ["model"],
  "studio.run.localModelWaitingTurn": ["model"],
  "studio.projectSettings.window.archiveConfirmTitle": ["name"],
  "studio.projectSettings.window.removeConfirmTitle": ["name"],
  "studio.projectSettings.window.folderAlready": ["folder"],
  "studio.projectSettings.window.checksFolder": ["folder"],
  "studio.projectSettings.window.budgetUsedTokens": ["limit", "percent", "used"],
  "studio.projectSettings.window.budgetUsedPlan": ["limit", "used"],
  "studio.projectSettings.window.budgetWindowUsedNow": ["used"],
  "studio.projectSettings.window.budgetWindowUsed": ["used"],
  "studio.projectSettings.window.barVerifierFor": ["agent"],
  "studio.projectSettings.window.budgetSince": ["when"],
  "studio.projectSettings.window.usageOther": ["count"],
  "studio.projectSettings.window.barShowMore": ["count"],
  "studio.projectSettings.window.barSelected": ["count"],
  "studio.projectSettings.window.barSelectCard": ["title"],
  "studio.decisions.emptyLine": ["canClose", "working"],
  "studio.decisions.ofN": ["index", "total"],
  "studio.decisions.doneLine": ["result", "title"],
  "studio.decisions.alreadyDecided": ["result"],
  "studio.decisions.groupTitle": ["count"],
  "studio.decisions.allowAll": ["count"],
  "studio.decisions.denyAll": ["count"],
  "studio.decisions.closedSome": ["closed", "kept"],
  "studio.onboarding.models.found.many.title": ["count"],
  "studio.onboarding.models.startsWith": ["tool"],
  "studio.onboarding.models.install.validating": ["tool"],
  "studio.onboarding.models.install.updating": ["tool"],
  "studio.onboarding.models.install.rechecking": ["tool"],
  // Lot G — G1 (UI-13 remainder).
  "studio.controls.paste.charCount": ["count"],
  // Hands-free first start (23 Oct 2026).
  "studio.remaining.voiceMode.ui.download": ["size"],
  "studio.remaining.voiceMode.ui.downloading": ["percent"],
  // Lot G — G1 (UI-14 part 2).
  "studio.controls.failureWithReason": ["message", "reason"],
  "studio.controls.projectMenu.nameTaken": ["name"],
  // Lot G — G1 (UI-14).
  "studio.controls.project.switchingTo": ["name"],
  // Lot G — G1 (UI-05b, UI-11).
  "studio.controls.goal.machineEvidence": ["count"],
  "studio.controls.changes.hunkLabel": ["header", "path"],
  "studio.controls.changes.visualCapture": ["label"],
  "studio.controls.sidebar.expandGroup": ["name"],
  "studio.controls.sidebar.collapseGroup": ["name"],
  "studio.controls.sidebar.groupOptions": ["name"],
  "studio.controls.sidebar.unarchiveChat": ["title"],
  "studio.controls.sidebar.deleteChat": ["title"],
  "studio.controls.sidebar.newConversationIn": ["name"],
  "studio.controls.editor.binaryFile": ["size"],
  "studio.controls.editor.notUtf8": ["path", "size"],
  "studio.controls.editor.tooLarge": ["size"],
  "studio.controls.editor.codeEditorFor": ["path"],
  "studio.controls.projectMenu.optionsFor": ["name"],
  "studio.controls.projectMenu.archivePartial": ["count"],
  // Lot G — G1 (UI-05).
  "studio.runCard.approval.scopeMcpTool": ["server", "tool"],
  // Live defect 3.
  "studio.runCard.fileSafety.deleted": ["count"],
  "studio.runCard.fileSafety.emptied": ["count"],
  "studio.runCard.fileSafety.emptiedRestoredHint": ["bytes"],
  "studio.message.attachmentPreview": ["name"],
  "studio.message.attachmentOpen": ["name"],
  "studio.message.imageOmittedNamed": ["alt"],
  "studio.message.imageUnavailableNamed": ["alt"],
  // Owner, 14 Oct 2026: videos in answers.
  "studio.message.videoOnSource": ["source"],
  "studio.message.videoPlayerTitle": ["source", "title"],
  "studio.message.videoOpen": ["source"],
  "studio.message.player.video": ["title"],
  "studio.message.player.time": ["current", "total"],
  // Lane R (13 Oct 2026).
  "studio.message.code.showAll": ["count"],
  "studio.message.code.regionNamed": ["language"],
  "studio.message.footnote.back": ["number"],
  "studio.message.link.line": ["line"],
  // Lot E — E5 (Q87).
  "studio.restart.tasksStopOnQuit": ["count"],
  "studio.transcript.forkedFrom": ["title"],
  "studio.composer.attachmentPicker.tooLarge": ["megabytes", "names"],
  "studio.composer.attachmentPicker.tooMany": ["count", "names"],
  "studio.composer.attachmentPicker.unreadable": ["names"],
  "studio.composer.attachmentPicker.folderTruncated": ["count"],
  "studio.run.localModelReadingPrompt": ["tokens", "seconds"],
  "studio.run.localModelReadingPromptUnsized": ["seconds"],
  "studio.run.localModelLoading": ["model"],
  "studio.recovery.checkLastStep": ["step"],
  "studio.steps.workedFor": ["duration"],
  "studio.steps.failedAfter": ["duration"],
  "studio.steps.count": ["count"],
  "studio.steps.omittedSteps": ["count"],
  "studio.git.listLimit": ["count"],
  "studio.steps.omittedLines": ["count"],
  "studio.steps.exitCode": ["code"],
  "studio.steps.compaction.tokensBefore": ["tokens"],
  "studio.steps.compaction.fromTo": ["label", "before", "after"], // #141
  "studio.steps.compaction.tokensAfter": ["tokens"],
  // UPF 1.5, review E1-BUDGET F9: a run-limit warning or stop.
  "studio.steps.runLimit.stepsWarning": ["current", "limit", "where"],
  "studio.steps.runLimit.stepsReached": ["current", "limit", "where"],
  "studio.steps.runLimit.tokensWarning": ["current", "limit", "where"],
  "studio.steps.runLimit.tokensReached": ["current", "limit", "where"],
  "studio.steps.workspaceBudget.tokensWarning": ["current", "limit"],
  "studio.steps.workspaceBudget.tokensReached": ["current", "limit"],
  // W6-INSTR: an instruction file Codevalanche passed to a model was shortened.
  "studio.instructionFile.shortened": ["file", "kept"],
  // 11 Oct 2026: the steps summary and the transcript's agents line.
  "studio.steps.summary.commands": ["count"],
  "studio.steps.summary.backgroundStarted": ["count"],
  "studio.steps.summary.backgroundFinished": ["count"],
  "studio.steps.summary.filesRead": ["count"],
  "studio.steps.summary.filesEdited": ["count"],
  "studio.steps.summary.filesCreated": ["count"],
  "studio.steps.summary.filesDeleted": ["count"],
  "studio.steps.summary.filesPending": ["count"],
  "studio.steps.summary.filesUnchanged": ["count"],
  "studio.steps.summary.searches": ["count"],
  "studio.steps.summary.webSearches": ["count"],
  "studio.steps.summary.pagesFetched": ["count"],
  "studio.steps.summary.browser": ["count"],
  "studio.steps.summary.computerUse": ["count"],
  "studio.steps.summary.questions": ["count"],
  "studio.steps.summary.approvals": ["count"],
  "studio.steps.summary.tools": ["count"],
  "studio.steps.summary.subagents": ["count"],
  // 13 Oct 2026 (lane A): a turn's steps between the answer's words.
  "studio.activity.turn.readFile": ["name"],
  "studio.activity.turn.editedFile": ["name"],
  "studio.activity.turn.createdFile": ["name"],
  "studio.activity.turn.deletedFile": ["name"],
  "studio.activity.turn.pendingFile": ["name"],
  "studio.activity.turn.unchangedFile": ["name"],
  "studio.activity.turn.failedCount": ["count"],
  "studio.activity.turn.answered": ["answer"],
  "studio.core.subagentsNamesWorking": ["names"],
  "studio.core.subagentsCountWorking": ["count"],
  "studio.core.subagentsCountEnded": ["count"],
  "studio.core.subagentTokens": ["tokens"],
  // Lot D — D3
  "studio.steps.omittedMessages": ["count"],
  // Codex's automatic reviewer ("Approve for me") and the warnings it reports (4 Oct 2026).
  "studio.steps.review.deniedWithReason": ["reason"],
  "studio.steps.review.notApproved": ["status"],
  "studio.steps.review.notApprovedWithReason": ["status", "reason"],
  "studio.companion.aria.pet": ["name"],
  "studio.companion.aria.play": ["name"],
  "studio.companion.best": ["value"],
  "studio.companion.streak": ["value"],
  "studio.companion.score": ["value"],
  "studio.previewAnnotation.pinOnPage": ["page"],
  "studio.previewAnnotation.chip.remove": ["label"],
  "studio.previewAnnotation.chip.openPicture": ["label"],
  "studio.previewAnnotation.chip.openDetails": ["label"],
  "studio.previewAnnotation.popover.showMore": ["count"],
  "studio.previewAnnotation.popover.picture": ["label"],
  "studio.previewAnnotation.turn.limitReached": ["limit"],
  "studio.core.aboutReleased": ["date"],
  "studio.core.aboutVersion": ["version"],
  // The harness chip in the model picker: what this computer has, and — when a
  // minimum with a named upstream authority exists — whether it is new enough
  // for the model beside it.
  "studio.core.harnessInstalledTitle": ["harness"],
  "studio.core.harnessInstalledVersion": ["version"],
  "studio.core.harnessNotInstalledTitle": ["harness"],
  "studio.core.harnessNotReadyTitle": ["harness"],
  "studio.core.harnessUpdateNeededTitle": ["model", "harness", "required", "detected"],
  "studio.core.harnessUpdateNeededVersion": ["version"],
  "studio.core.harnessVersionUnreadableTitle": ["harness", "model", "required"],
  "studio.core.agentPlanActivityEditing": ["target"],
  "studio.core.agentPlanActivityFetching": ["target"],
  "studio.core.agentPlanActivityReading": ["target"],
  "studio.core.agentPlanActivityRunning": ["target"],
  "studio.core.agentBackgroundWorkHeld": ["count"],
  "studio.core.agentBackgroundWorkReleased": ["count"],
  "studio.core.agentBackgroundWorkStopped": ["count"],
  "studio.core.agentBackgroundWorkStoppedByRestart": ["count"],
  "studio.core.agentBackgroundWorkStoppedAccountChanged": ["count"],
  "studio.core.agentBackgroundWorkStoppedSignedOut": ["count"],
  "studio.core.agentBackgroundWorkStoppedAccountUnreadable": ["count"],
  "studio.core.agentBackgroundWorkStoppedAccessRevoked": ["count"],
  "studio.core.agentBackgroundWorkStoppedSetupChanged": ["count"],
  "studio.core.agentBackgroundWorkStoppedOnError": ["count"],
  "studio.core.agentBackgroundWorkStoppedOther": ["count"],
  "studio.core.agentForegroundCommandHolding": ["target"],
  "studio.core.agentPlanActivitySearching": ["target"],
  "studio.core.agentPlanActivityTool": ["tool"],
  "studio.core.agentPlanActivityToolWithTarget": ["tool", "target"],
  "studio.core.agentPlanActivityWebSearch": ["target"],
  "studio.core.agentPlanActivityWriting": ["target"],
  "studio.core.agentPlanHeaderDone": ["duration"],
  "studio.core.agentPlanHeaderFailedWithReason": ["reason"],
  "studio.core.agentPlanHeaderWorking": ["duration"],
  "studio.liveStatus.runningCommand": ["command"],
  "studio.liveStatus.editingFile": ["target"],
  "studio.liveStatus.writingFile": ["target"],
  "studio.liveStatus.readingFile": ["target"],
  "studio.core.computerUseActionClick": ["x", "y"],
  "studio.core.computerUseActionDoubleClick": ["x", "y"],
  "studio.core.computerUseActionDrag": ["fromX", "fromY", "toX", "toY"],
  "studio.core.computerUseActionMiddleClick": ["x", "y"],
  "studio.core.computerUseActionPress": ["keys"],
  "studio.core.computerUseActionRightClick": ["x", "y"],
  "studio.core.computerUseActionTripleClick": ["x", "y"],
  "studio.core.computerUseActionType": ["count"],
  // Both computer-use prompts have always named the application in every
  // bundle; only the declaration was silent, so the placeholder check read
  // them as translations that had invented a token.
  "studio.core.computerUseAllowAgentToControlApplication": ["application"],
  "studio.core.computerUseApprovalTitle": ["application"],
  "studio.account.continueWithProvider": ["provider"],
  "studio.account.logInWithProvider": ["provider"],
  "studio.onboarding.stepLabel": ["position", "count", "title", "status"],
  "studio.onboarding.models.status.readFailed": ["reason"],
  "studio.onboarding.models.status.signedInAs": ["account"],
  "studio.onboarding.models.status.keyStored": ["provider"],
  "studio.onboarding.models.status.noKey": ["provider"],
  "studio.onboarding.models.status.downloading": ["percent"],
  "studio.onboarding.models.status.cannotRun": ["reason"],
  "studio.onboarding.models.status.notEnoughSpace": ["size", "free"],
  "studio.onboarding.models.status.fits": ["model", "size", "free"],
  "studio.onboarding.models.status.fitsUnmeasured": ["model", "size"],
  "studio.onboarding.evidence.freeSpace": ["free"],
  "studio.onboarding.evidence.installedCount": ["count"],
  "studio.onboarding.evidence.plan": ["plan"],
  "studio.onboarding.evidence.modelCount": ["count"],
  "studio.onboarding.checklist.itemLabel": ["title", "state", "detail"],
  "studio.onboarding.models.apiKey.saveFailed": ["reason"],
  "studio.onboarding.verify.ok.signedIn": ["tool"],
  "studio.onboarding.verify.ok.signedInAs": ["tool", "account"],
  "studio.onboarding.verify.ok.apiKey": ["provider"],
  "studio.onboarding.verify.ok.localAnswering": ["model"],
  "studio.onboarding.verify.ok.localInstalled": ["model"],
  "studio.onboarding.verify.failed.transport": ["reason"],
  "studio.onboarding.verify.failed.notInstalled": ["tool"],
  "studio.onboarding.verify.failed.rejected": ["tool"],
  "studio.onboarding.verify.failed.notSignedIn": ["tool"],
  "studio.onboarding.verify.failed.noKey": ["provider"],
  "studio.onboarding.verify.failed.keyRejected": ["provider"],
  "studio.onboarding.verify.failed.providerDisabled": ["provider"],
  "studio.onboarding.verify.failed.providerDegraded": ["provider"],
  "studio.onboarding.verify.failed.localDownloading": ["percent"],
  "studio.onboarding.verify.window.fiveHour": ["percent"],
  "studio.onboarding.verify.window.sevenDay": ["percent"],
  "studio.onboarding.verify.window.generic": ["percent", "window"],
  "studio.onboarding.project.sampleCreated": ["path"],
  "studio.onboarding.project.sampleReused": ["path"],
  "studio.onboarding.project.opened": ["path"],
  "studio.onboarding.project.registerFailed": ["reason"],
  "studio.onboarding.project.sampleFailed.pathTaken": ["path"],
  "studio.onboarding.task.reviewed": ["count"],
  "studio.onboarding.import.readFailed": ["reason"],
  "studio.onboarding.import.count": ["count"],
  "studio.onboarding.import.imported": ["imported", "source"],
  "studio.onboarding.import.failed": ["reason"],
  "studio.onboarding.import.syncFailed": ["reason"],
  "studio.terminal.closeSession": ["session"],
  "studio.terminal.viewportLabel": ["session"],
  // Owner, 12 Oct 2026: a second shell of the same kind is "PowerShell 2".
  "studio.terminal.sessionOrdinal": ["shell", "index"],
  "studio.terminal.find.count": ["current", "total"],
  // Owner, 14 Oct 2026: the ⋮ menu's scrollback sizes ("10,000 lines").
  "studio.terminal.menu.scrollbackLines": ["lines"],
  // BUG-P14 E-10 (A05): the size reads in the reader's number format and units ("64 B", "1.5 kB").
  "studio.terminal.output.gap": ["size"],
  // Lot D — D5 (Q82). Counts read as "Label: {count}" so no bundle has to agree
  // a sentence with a number.
  "studio.remaining.automation.attempt": ["attempt"],
  "studio.remaining.automation.attemptOf": ["attempt", "maxAttempts"],
  "studio.remaining.automation.catchUpNotice": ["scheduledFor"],
  "studio.remaining.automation.cooldownActive": ["relative"],
  // H-L6-04: a scheduled occurrence the native authority skipped or deferred.
  "studio.remaining.automation.occurrence.deferred": ["time", "reason"],
  "studio.remaining.automation.occurrence.skipped": ["time", "reason"],
  "studio.remaining.automation.relative.days": ["count"],
  "studio.remaining.automation.relative.future": ["relative"],
  "studio.remaining.automation.relative.hours": ["count"],
  "studio.remaining.automation.relative.minutes": ["count"],
  "studio.remaining.automation.relative.past": ["relative"],
  "studio.remaining.automation.retryAttemptsExhausted": ["count"],
  "studio.remaining.automation.retryWaiting": ["attempt", "relative"],
  "studio.remaining.automation.schedulerActive": ["relative"],
  "studio.remaining.automation.schedulerClockPaused": ["relative"],
  "studio.remaining.automation.stillNeeded": ["fields"],
  "studio.remaining.changedFiles.count": ["count"],
  "studio.remaining.changedFiles.hunkCommentCount": ["count"],
  "studio.remaining.changedFiles.lineCount": ["count"],
  "studio.remaining.changedFiles.regionCount": ["count"],
  "studio.remaining.changedFiles.reviewHunkCount": ["count", "path"],
  "studio.remaining.closeBrowserTab": ["title"],
  "studio.remaining.currentBrowserUrl": ["url"],
  "studio.remaining.browserConsentOpenSite": ["origin"],
  "studio.remaining.browserConsentDownload": ["filename","origin"],
  "studio.remaining.browserRemoveHistoryEntry": ["url"],
  "studio.remaining.git.changeSummary": ["stagedCount", "unstagedCount", "untrackedCount"],
  "studio.remaining.git.commitMessageMaxBytes": ["count"],
  "studio.git.selective.remainsStaged": ["paths"],
  "studio.remaining.git.committedFilesAsSha": ["count", "sha"],
  "studio.remaining.git.diffTotals": ["added", "deleted"],
  "studio.remaining.git.diffTotalsWithBinary": ["added", "deleted", "count"],
  "studio.remaining.import.cannotReread": ["label"],
  "studio.remaining.import.exportCannotBeReread": ["label"],
  "studio.remaining.import.forkedNewConversation": ["label"],
  "studio.remaining.import.forkedWithTitle": ["label", "title"],
  "studio.remaining.import.released": ["label"],
  "studio.remaining.import.sourceUnavailable": ["label"],
  "studio.remaining.import.syncedMessageCount": ["count", "label"],
  "studio.remaining.import.syncFrom": ["label"],
  "studio.remaining.import.syncFromNewCount": ["count", "label"],
  "studio.remaining.import.unknownOutcome": ["label"],
  "studio.remaining.import.upToDate": ["label"],
  "studio.remaining.ledger.agentRunCount": ["count"],
  "studio.remaining.ledger.hunkSnapshotCount": ["count"],
  "studio.remaining.ledger.showOlderCount": ["count"],
  "studio.remaining.ledger.toolCallCount": ["count"],
  "studio.remaining.scripts.stopNamed": ["name"],
  "studio.remaining.voice.downloadSize": ["size"],
  "studio.account.adoption.body": ["projects", "conversations", "email"],
  "studio.account.adoption.move": ["count"],
  "studio.sidebar.guestPendingCount": ["count"],
  "studio.core.chooseSource": ["model"],
  "studio.modelSource.apiKey": ["provider"],
  "studio.modelSource.localRuntime": ["runtime"],
  "studio.modelSource.googleAccount": ["provider"],
  "studio.git.discardConfirmQuestion": ["count"],
  "studio.git.hunkLabel": ["index", "added", "deleted"],
  "studio.git.changes.changesCounts": ["count", "added", "deleted"],
  "studio.git.changes.compareSummary": ["count", "added", "deleted", "base"],
  "studio.git.changes.compareEmpty": ["base"],
  "studio.git.changes.historyMeta": ["author", "when"],
  "studio.git.changes.historySummary": ["count", "added", "deleted"],
  "studio.controls.projectMenu.editorNotInstalled": ["editor"],
  "studio.controls.projectMenu.editorOpenFailed": ["editor"],
  "studio.files.openInEditorNamed": ["editor"],
  "studio.files.editorOpenFailed": ["editor"],
  "studio.git.watchActive": ["when"],
  "studio.git.watchMerged": ["method"],
  "studio.git.branchPrefixHint": ["prefix"],
  "studio.git.gitSaid": ["detail"],
  "studio.git.watchConversationTitle": ["number"],
  // Lane B1 (R3 first run, 25 Sep 2026).
  "studio.onboarding.models.status.toolNotInstalled": ["tool"],
  "studio.onboarding.models.action.install": ["tool"],
  "studio.onboarding.models.installFailed": ["tool", "reason"],
  "studio.onboarding.models.installedFinishSignIn": ["tool"],
  "studio.onboarding.models.installed": ["tool"],
  "studio.onboarding.models.signInFailed": ["tool"],
  "studio.onboarding.models.status.keyNeedsTool": ["provider", "tool"],
  "studio.onboarding.models.status.keyNotForChat": ["provider"],
  "studio.onboarding.verify.failed.needsTool": ["provider", "tool"],
  "studio.onboarding.models.detected.body": ["tool"],
  "studio.start.harness.notReady": ["name"],
  "studio.start.harness.notReadyDetail": ["name"],
  // Lane B4 (R3-8/9/14/15).
  "studio.git.selectFile": ["file"],
  "studio.remaining.noFilesMatchQuery": ["query"],
  "studio.start.agentMissingLabel": ["agent"],
  "studio.start.agentReadyLabel": ["agent"],
  "studio.start.folderUseQuestion": ["project"],
  "studio.start.projectDeleted": ["name"],
  // Lot C — C2.
  "studio.onboarding.models.local.downloadSize": ["size"],
  "studio.onboarding.models.local.memoryRecommended": ["memory"],
  "studio.onboarding.models.local.memoryMinimum": ["memory"],
  "studio.onboarding.models.downloadStartedFollow": ["section"],
  // Lot D — D2.
  "studio.remaining.automation.run.earlierSettingsTitle": ["revision", "current"],
  "studio.composer.modelReason.cannotStartHere": ["model"],
  // Live register 9 Oct 2026, #6: a send waits while files failed to upload.
  "studio.composer.submit.attachmentsFailed": ["count"],
  "studio.composer.attachmentUploadFailedFor": ["name"],
  // Live register 9 Oct 2026, #18: the chip's remove button names its file.
  "studio.composer.attachmentRemove": ["name"],
  // Codex reads no typed slash text: an unknown name is refused like its own TUI.
  "studio.composer.commandUnrecognized": ["command"],
  // #198 / #185 (13 Oct 2026): a question's countdown; the update notice's two versions.
  "studio.approval.expiresIn": ["time"],
  "studio.update.manualNotice": ["latest", "current"],
  // #206 (13 Oct 2026): the undo and queue confirmations.
  "studio.remaining.undoChanges": ["count"],
  "studio.remaining.undoConfirmTitle": ["count"],
  "studio.queue.clearAllCount": ["count"],
  "studio.queue.discardConfirmTitle": ["count"],
  // Ș6 (28 Nov 2026): every bundle already names these; only the declaration was silent.
  "studio.voice.cloudOffer.title": ["provider"],
  "studio.voice.cloudOffer.warning": ["provider"],
  "studio.voice.cloudOffer.accept": ["provider"],
  "studio.remaining.automation.stopDecided": ["reason"],
  "studio.remaining.automation.continueDecided": ["reason"],
  "studio.git.merge.button": ["number"],
  "studio.git.merge.done": ["number"],
  "studio.runCard.folder.workingIn": ["folder"],
  "studio.composer.followUpAlternateQueueHint": ["shortcut"],
  "studio.composer.followUpAlternateSteerHint": ["shortcut"],
  "studio.git.convPr.confirmTitle": ["count"],
  "studio.git.convPr.changedFiles": ["count"],
  "studio.git.convPr.commitsReady": ["count"],
  "studio.git.convPr.failedAt": ["reason", "step"],
  "studio.git.convPr.merged": ["number"],
  "studio.git.convPr.openPr": ["number"],
  "studio.git.convPr.prRef": ["number"],
  "studio.git.convPr.branchUpdated": ["branch"],
  "studio.git.convPr.openedToast": ["branch"],
  "studio.git.diffComment.trigger": ["line", "path"],
} as const satisfies Partial<Record<CodevalancheStudioLocaleKey, readonly string[]>>

export const CODEVALANCHE_STUDIO_REMAINING_PLURAL_KEYS = new Set<CodevalancheStudioLocaleKey>([
  // Live register 9 Oct 2026, #6.
  "studio.composer.submit.attachmentsFailed",
  "studio.remaining.undoChanges",
  "studio.remaining.undoConfirmTitle",
  "studio.queue.discardConfirmTitle",
  // Lot E — E5 (Q87).
  "studio.restart.tasksStopOnQuit",
  "studio.account.adoption.move",
  "studio.sidebar.guestPendingCount",
  "studio.git.discardConfirmQuestion",
  "studio.core.computerUseActionType",
  "studio.remaining.automation.relative.days",
  "studio.remaining.automation.relative.hours",
  "studio.remaining.automation.relative.minutes",
  "studio.remaining.automation.retryAttemptsExhausted",
  "studio.remaining.changedFiles.count",
  "studio.remaining.changedFiles.hunkCommentCount",
  "studio.remaining.changedFiles.lineCount",
  "studio.remaining.changedFiles.regionCount",
  "studio.remaining.changedFiles.reviewHunkCount",
  "studio.remaining.git.committedFilesAsSha",
  "studio.remaining.git.diffTotalsWithBinary",
  "studio.remaining.import.syncedMessageCount",
  "studio.remaining.import.syncFromNewCount",
  "studio.remaining.ledger.agentRunCount",
  "studio.remaining.ledger.hunkSnapshotCount",
  "studio.remaining.ledger.showOlderCount",
  "studio.remaining.ledger.toolCallCount",
  "studio.steps.count",
  "studio.steps.summary.commands",
  "studio.steps.summary.backgroundStarted",
  "studio.steps.summary.backgroundFinished",
  "studio.steps.summary.filesRead",
  "studio.steps.summary.filesEdited",
  "studio.steps.summary.filesCreated",
  "studio.steps.summary.filesDeleted",
  "studio.steps.summary.filesPending",
  "studio.steps.summary.filesUnchanged",
  "studio.steps.summary.searches",
  "studio.steps.summary.webSearches",
  "studio.steps.summary.pagesFetched",
  "studio.steps.summary.browser",
  "studio.steps.summary.computerUse",
  "studio.steps.summary.questions",
  "studio.steps.summary.approvals",
  "studio.steps.summary.tools",
  "studio.steps.summary.subagents",
  "studio.activity.turn.failedCount", // 13 Oct 2026 (lane A)
  "studio.core.subagentsNamesWorking",
  "studio.core.subagentsCountWorking",
  "studio.core.subagentsCountEnded",
  "studio.controls.paste.charCount", // Lot G — G1 (UI-13 remainder)
  // Live defect 3.
  "studio.runCard.fileSafety.deleted",
  "studio.runCard.fileSafety.emptied",
])

export const CODEVALANCHE_STUDIO_R13_MESSAGE_DEFINITIONS = {
  "studio.count.attachments": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.prompts": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.branches": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.worktrees": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.pullRequests": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.files": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.consoleErrors": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.networkFailures": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.activeDays": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.toolCalls": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.queuedFollowUps": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.moreAffectedPaths": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.importedFollowUps": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.mergedConflicts": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.committingFiles": {
    "placeholders": [
      "count",
      "paths"
    ],
    "plural": true
  },
  "studio.count.previewProblems": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.count.tokens": {
    "placeholders": [
      "count"
    ],
    "plural": true
  },
  "studio.profile.noTokensOnDate": {
    "placeholders": [
      "date"
    ]
  },
  "studio.preview.consoleClean": {},
  "studio.preview.networkClean": {},
  "studio.bytes.noNetChange": {},
  "studio.count.noFilesChanged": {}
} as const

export const CODEVALANCHE_STUDIO_R13_UI_DEFINITIONS = {
  "studio.favorites.clearSearch": {},
  "studio.favorites.loading": {},
  "studio.favorites.unavailable": {},
  "studio.favorites.allModels": {},
  "studio.favorites.back": {},
  "studio.remaining.automation.error.runInFlight": {},
  "studio.remaining.automation.error.anotherRunning": {},
  "studio.remaining.automation.error.hostedStartRefused": {},
  "studio.remaining.automation.error.workspaceUnavailable": {},
  "studio.remaining.automation.error.modelUnqualified": {},
  "studio.remaining.automation.error.connectionUnavailable": {},
  "studio.remaining.automation.error.harnessUnavailable": {},
  "studio.remaining.automation.error.reasoningUnavailable": {},
  "studio.remaining.automation.error.nativePermissionRequired": {},
  "studio.remaining.automation.error.dispatchRefused": {},
  "studio.remaining.automation.error.stateUnavailable": {},
  "studio.remaining.automation.error.iterationLimit": {},
  "studio.remaining.automation.error.stateUnsettled": {},
  "studio.remaining.automation.error.failed": {},
  "studio.remaining.automation.error.loadFailed": {},
  "studio.remaining.automation.error.historyFailed": {},
  "studio.remaining.automation.error.updateFailed": {},
  "studio.remaining.automation.error.deleteFailed": {},
  "studio.remaining.automation.error.cancelFailed": {},
  "studio.remaining.automation.error.retryFailed": {},
  "studio.remaining.automation.error.showDetails": {},
  "studio.remaining.automation.error.hideDetails": {},
  "studio.remaining.automation.retry.automationChanged": {},
  "studio.runStatus.failureNativeRuntimeIdentity": {},
  "studio.runStatus.failureCompactThread": {},
  "studio.runStatus.failureCompactIncomplete": {},
  "studio.runStatus.failureCompactFailed": {},
  "studio.runStatus.failureCompactArguments": {},
  "studio.runStatus.failureClaudeModelId": {},
  "studio.context.compactSession": {},
  "studio.context.nativeAutoCompactionSupported": {},
  "studio.context.autoCompactionUnknown": {},
  "studio.context.autoCompactAt": {
    "placeholders": [
      "threshold"
    ]
  },
  "studio.context.autoCompactAtRemaining": {
    "placeholders": [
      "threshold",
      "tokens"
    ]
  },
  "studio.context.autoCompactLearnedAt": {
    "placeholders": [
      "threshold"
    ]
  },
  "studio.context.autoCompactLearnedAtRemaining": {
    "placeholders": [
      "threshold",
      "tokens"
    ]
  },
  "studio.context.autoCompactLearnedHint": {},
  "studio.context.limit.session": {},
  "studio.context.limit.weekly": {},
  "studio.context.limit.weeklyAllModels": {},
  "studio.context.limit.weeklyModel": {
    "placeholders": [
      "model"
    ]
  },
  "studio.context.limit.window": {},
  "studio.context.limit.resetsInMinutes": {
    "placeholders": [
      "minutes"
    ]
  },
  "studio.context.limit.resetsInHours": {
    "placeholders": [
      "hours"
    ]
  },
  "studio.context.limit.resetsInHoursMinutes": {
    "placeholders": [
      "hours",
      "minutes"
    ]
  },
  "studio.context.limit.resetsOnWeekday": {
    "placeholders": [
      "day",
      "time"
    ]
  },
  "studio.context.limit.resetsOnDate": {
    "placeholders": [
      "date",
      "time"
    ]
  },
  "studio.context.limit.percent": {
    "placeholders": [
      "percent"
    ]
  },
  "studio.context.limit.staleTitle": {
    "placeholders": [
      "time"
    ]
  },
  "studio.activity.output": {},
  "studio.activity.outputs": {},
  "studio.activity.attention": {},
  "studio.activity.now": {},
  "studio.activity.otherTasks": {},
  "studio.activity.previewServer": {},
  "studio.activity.stopPreviewServer": {},
  "studio.activity.terminal": {},
  "studio.preview.deviceSelector": {},
  "studio.profile.lifetimeTokens": {},
  "studio.profile.peakDay": {},
  "studio.profile.totalPrompts": {},
  "studio.profile.currentStreak": {},
  "studio.profile.longestStreak": {},
  "studio.profile.mostUsedReasoning": {},
  "studio.profile.mostActiveHour": {},
  "studio.profile.mostWorkedProject": {},
  "studio.profile.totalThreads": {},
  "studio.context.noMeasurement": {},
  "studio.automation.deleteDescription": {},
  "studio.context.effectiveOnPc": {
    "placeholders": [
      "tokens"
    ]
  },
  "studio.context.effectiveWithMaximum": {
    "placeholders": [
      "tokens",
      "maximum"
    ]
  },
  "studio.context.retainedLive": {
    "placeholders": [
      "tokens"
    ]
  },
  "studio.context.retainedCompleted": {
    "placeholders": [
      "tokens"
    ]
  },
  "studio.context.effectiveUnavailable": {},
  "studio.context.effectiveWindow": {
    "placeholders": [
      "tokens"
    ]
  },
  "studio.context.occupancy": {
    "placeholders": [
      "percent"
    ]
  },
  "studio.context.telemetryUnavailable": {},
  "studio.context.ratioWindowUnknown": {
    "placeholders": [
      "used"
    ]
  },
  "studio.context.effectiveRatio": {
    "placeholders": [
      "used",
      "window"
    ]
  },
  "studio.context.effectiveShort": {
    "placeholders": [
      "tokens"
    ]
  },
  "studio.composer.selectProjectForCommand": {},
  "studio.composer.modelsLoading": {},
  "studio.composer.controlUnavailable": {},
  "studio.composer.fastUnavailable": {},
  "studio.composer.noChangesToReview": {},
  "studio.composer.waitForSubmission": {},
  "studio.composer.commandUnavailableInView": {}
} as const
