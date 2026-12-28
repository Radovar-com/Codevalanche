# Changelog

The single source of truth for Codevalanche Desktop release notes. At publish time the
build pipeline extracts the **current version's** section below and embeds it into
`latest.yml`, so the in-app **Update** button shows these notes on hover and on the
GitHub release page. Keep entries short and user-facing.

## How to write an entry (standardized format)

Add one section per release, newest first:

```
## v<major.minor.patch> — <YYYY-MM-DD>

### New Features
- One short, user-facing sentence per feature.

### Improvements
- What got faster / clearer / smaller.

### Bug Fixes
- ⚠ Prefix a line with ⚠ for a critical callout (e.g. a version that cannot
  auto-update and must be reinstalled manually).
- A normal fix, phrased for a non-technical reader.
```

Rules:
- Section headers come from the fixed set **New Features / Improvements / Bug Fixes**
  (omit any that don't apply). The heading line itself is never shown in the card —
  the version + date come from the update feed.
- Keep each bullet to one line. No internal/engineering jargon.
- A leading `⚠` marks a bullet as a warning callout (rendered in amber with an icon).
- When the version is only known at build time (dev builds are numbered by commit
  count), head the section `## v{{VERSION}} — {{YYYY-MM-DD}}`. The build fills it with
  the version it builds and the build date in the notes it ships; afterwards replace
  the heading here with that exact line, so the next build does not claim it too.

---

## v1.1.93 — 2026-12-29

### New Features
- Arcade: 12 games in the side menu that work offline, each with its own page, plus a daily challenge, favorites and scores kept on this device.
- Create a game: pick one of six templates or write your own idea, choose the world, the hero and the difficulty, and your agent builds a small puzzle. A solver checks that it can be won before you play it.
- A video editor inside a project: layers for video, pictures, sound, titles and effects, with split, trim, speed, transitions and blend modes, and a history of up to 100 steps.
- On Windows, a montage of up to 5 minutes is exported as an MP4 made on your computer, sized for TikTok, Reels, Shorts or YouTube. On Linux, MP4 export and some effects may be missing in this version.
- Captions can be written or read from an SRT file. On Windows, speech can also be turned into captions on your computer.
- In the video editor, an agent's edits appear beside your own version, and you take or withdraw them one at a time.
- On Windows, "Record my app" records a window you choose, up to 5 minutes, for your montage.
- An agent can work in your own Chrome, Edge or Brave, through an extension you connect. You approve the sites. For Claude Code, Codex and Gemini CLI.
- New project starts with what you want to make: code, a video, a game, a document or an empty project.
- You and your agent can put an emoji under a message, with Claude, Codex and most other agents.
- A message you sent can be edited and sent again, with its file changes undone if you want. For Claude Code and Codex.
- Draw on an image, or on a frame of a video, before you send it to an agent.
- A private key can be used for one HTTPS request from a card, without the agent seeing it. For Codex.
- Projects can write to each other. The first message waits for your approval, and Project settings can turn this off.
- Optional notification sounds, also for a single task.

### Improvements
- Projects, Tasks, Pages, Arcade and Automations share one look, and you put them in the order you want by dragging them, or with the keyboard.
- A new Tasks page.
- Pages shows the pages and videos of every project in one place, opens faster, and can be searched by name and filtered by type.
- Automations shows each automation as a card, with its own page and recent runs, and offers ideas to start from.
- A message to the Coordinator shows who received it, and opens the conversation where it arrived.
- A document opens again at the place where you stopped reading.
- You can talk with the Coordinator while it works. Drafts and files stay apart from what you say.
- Helper agents have a panel on the right. You can write to a Codex helper or stop it; a Claude helper can be read.
- An agent can suggest follow-up tasks, and you start the ones you want.
- On Windows, agents keep working when you close the window; the app stays beside the clock.
- A very long Claude conversation can continue from excerpts, or in full.
- The first message is easier to reach, with a shorter guide, and with Meta, OpenRouter, Ollama or a smaller local model.
- The message box warns you when you paste something that looks like a secret key.
- A model's speed is one bolt in the Effort panel.
- The app asks the account service less often while nothing is running.
- Eight Korean texts are corrected by a native speaker.

### Bug Fixes
- A file you save while an agent is writing to it is no longer overwritten; the agent's write stops with a conflict.
- Stop keeps the last lines an agent wrote.
- Opening an old conversation for the first time on Windows no longer fails when two parts of the app read it at once.
- A conversation history left half written when the computer stopped opens again by itself.
- History no longer fails when two projects use the same folder.
- A message waiting on a new task follows it when it becomes a conversation.
- The local engine starts again from Recover and Restart, or says that it did not.
- When part of an imported history cannot be read, Import offers to try again.
- The library of local models and the search list agree about a model at the limit of your memory.
- A plugin installed from the Claude or Codex store is no longer shown as not saved, and a tool the app does not know no longer empties the list of tools.
- One damaged old terminal record no longer empties the list of terminals, and a long text no longer hides the activity page on the phone.
- The Git history says when a commit cannot be read.
- An archived conversation is not brought back into a project that you removed from the list.

## v1.1.92 — 2026-12-27

### New Features
- 48 more languages, 66 in all. Their texts are machine translated, and Settings says so.
- The list of interface languages can be searched, by any of a language's names.
- Project settings, Coordinator: "Ask me before merging". When it is on, an agent's own copy is merged only after you press Merge.
- Antigravity, Grok and Kimi models show the reasoning levels the agent offers, in the composer and in Settings.
- Claude Code can be installed from the app on Linux.

### Improvements
- New models from your connected agents appear without connecting them again.
- Antigravity lists every model its account has, and OpenCode shows its own current list.
- The Z.ai Coding Plan works with ZCode 4 and shows the models of your plan.
- Typing in a long conversation is faster.
- Undo prepares faster in large projects, looks at each file again right before it puts it back, and says which ones it left alone.
- Claude's first message no longer waits for the lists of models of the other apps.
- When an agent stops, the conversation shows the reason the agent gave, and offers another model when its limit is used up.
- An approval offers "don't ask again" when the agent itself offers it.
- The card of a Codex helper agent shows what the agent reported.
- A project's usage also counts the helpers a Claude turn started, and a conversation moved to another model uses that model's own limit.
- A new Coordinator's settings can be changed before the first message.
- Long lists of models can be searched in automations, in a project's agents, in the start plan and in the connection check.
- In the review of changes, Revert is offered for a new file only when the app made it and wrote its text. Other new files are still shown.
- The right-click menu of a conversation is shorter, and every action in the app's menus has an icon.
- Delete windows say in one or two sentences what is lost and what stays; long texts in errors and Settings are shorter.
- An agent's conversation shows the agent's own mark and its model's name in the chat list.
- Recommended local models respect the memory limit you set.
- An unclear Claude subscription check says it is unclear instead of asking you to sign in.
- Arabic day counts and names inside Arabic sentences read correctly.

### Bug Fixes
- An answer that was complete when the app closed no longer shows as stopped, and its agent no longer stays "working".
- An agent's result reaches the Coordinator also when the app was closed right after it arrived.
- After a crash, Restore and Undo leave the files you changed afterwards as they are, and name them.
- An Undo that had finished before the app closed is not done again at the next start.
- Restoring a checkpoint, or rejecting a change, keeps files the older version had not recorded, also in folders with unusual names.
- Undo on Windows follows the names of files and folders more closely.
- A message refused while you are in another conversation is kept, once, in its own conversation.
- A sent message no longer comes back in the box when you change conversations right after Send, or after the page closed unexpectedly.
- Words typed just before the window stopped come back in their box, and a draft is marked as saved once the saved copy is confirmed.
- Messages keep their order, and words you type are saved, after the computer's clock is set back.
- Pause, Resume and Stop on a goal show more exactly what the goal does, also when you return to its conversation.
- A goal set with /goal keeps the conversation linked beside it.
- The Activity panel opens the last conversation you chose.
- A short wait asked by a provider is no longer shown as a used-up limit.
- A command ended by Stop reads as stopped, and the notice about a stopped run goes away once a newer run answers.
- When a decision cannot be sent, its card comes back by itself.
- The Coordinator starts also when Claude Code is installed only through npm, and follows Automatic when you pick it after a restart on another model.
- A Coordinator on Automatic can have a scheduled task; its run ends, and the other automations go on.
- Before a merge, content that is not on this computer and cannot be read stops the merge instead of counting as empty.
- Codex answers the first message also in a worktree whose project is reached through a link or a mapped drive.
- A connected agent keeps its models when it answers without a list.
- A value you set for a project reaches the commands its agents run.
- Fetching before an agent starts follows the same rules as the Fetch button, and keeps your own Git sign-ins and proxies in ordinary projects.
- If the settings file goes missing while the app runs, Block and Ask for websites stay as you chose them.
- The Computer Use windows show their page and the Stop button.
- An update download you cancelled or paused stays that way.
- Vercel connects also when the data folder has permissions of its own.
- Opening a project in VS Code, Cursor or Windsurf no longer shows a warning first, and "Open in" no longer lists editors that were uninstalled.
- The file tree and the file search say when they are incomplete, and a skipped file is no longer listed as deleted.
- Saving a file no longer looks like a change made by someone else.
- "Take over" no longer appears with a single window after the disk refused a save, and a new conversation opens also while the disk is busy.
- Back and reload keep you in the conversation you were reading.
- The app opens also after it was closed by force the very first time it started.
- On Linux, messages go through again after a power cut or after everything was closed by force.
- Fix from a pull request goes under the words in your box, and a line comment stays with the pull request of its own branch.
- Searching again keeps the undo of the last replacement.
- Prices, folded sections, copied commands, tables with escaped text and links to Figma are read as they are written.
- The line with the last reply no longer stays empty in the chat list when an agent finishes.
- More messages appear in the language you chose instead of English, and the window buttons follow a change of language at once.
- Empty fields follow the direction of the interface, and menus in Settings fit their longest choice.

## v1.1.91 — 2026-12-26

### New Features
- Pages have their own place in the left menu, with a preview of each one.
- The Tasks page shows work in columns, and a project opens with one click on its card.
- With the Codex models that offer it, an agent can work in Persistent mode until the job is done.
- Settings show your Claude limits and when they reset.
- The app is now available in Tamil too, its 18th language.
- Ctrl and the mouse wheel make the whole window larger or smaller.

### Improvements
- The conversation says what is being prepared while you wait for an agent's first message.
- The first message of the day no longer waits for a long check of the project's files.
- On Automatic, Codex and Claude continue the same conversation instead of starting over with every message.
- Project instructions stay in view while an agent works, and one button sends the current ones to the agents already at work.
- Before an agent starts you can see which rules and notes it receives, and the team panel can show the work of one agent only.
- Questions show the recommended answer.
- With no model chosen, a new conversation opens on the model Claude recommends.
- The Effort picker shows its moving stream at every step, faster with each one.
- Menus open over the built-in browser at once; the page stays live underneath.
- Usage & Stats counts every answer again, says since when it counts, and shows a dash instead of a zero for what it cannot know.
- Each provider and agent shows its own mark.
- The Changes panel explains when to review a file and a folder together.
- A folder on the network, or a linked settings file, is now explained in plain words.
- Korean texts read more naturally.
- On Linux, the Terminal opens and the row under the message box shows in full.

### Bug Fixes
- Stop works from the very first moment of an answer, also when there is text in the message box or a message follows at once.
- Stop also stops the helper agents that Codex started.
- With Codex on Automatic and full access, the first message in a new Git project is no longer refused.
- On Automatic, the agents a Coordinator starts now begin their work.
- A message the agent refuses comes back to its own conversation's box, next to what you typed since, and is kept when you switch projects.
- A message goes to the conversation on screen when you press Send, and everything you type right after "+" stays in the new message.
- A file sent while an agent works reaches the right conversation, and sending a message again keeps its files with it.
- A queued message joins the conversation it was written in, and editing it keeps the draft and attachments you were working on.
- A project whose folder was moved stays open, says what happened and lets you choose the new place.
- A project stays in the list while its agent waits for a usage limit.
- An agent you answered after a restart keeps working instead of showing as stopped.
- Codex continues the conversation after you change its access, voice or instructions, and checks the selected account again if the sign-in changes.
- After recovery, the previous turn shows Undo when its file history is ready, and Undo works again after a task passed on by the Coordinator.
- An automation's conversation opened while it works shows the live answer and its approval, and goes on with the model that did the work.
- When the AI service is down, the message says so, and an answer that broke off part way says why.
- When you switch models, the latest request takes priority over older examples in a limited context window.
- Importing a conversation again keeps its questions and replies together.
- A test run in which every test was skipped no longer counts as passed.
- Files in a Git commit follow the selection you reviewed, and Git changes load in very large repositories.
- Pull request status takes pending, failed and incomplete checks into account.
- Snapshot reviews stay open when the app cannot verify the restored files.
- "Check the address" no longer appears above a preview that works, and "Multiple turns used this folder" no longer appears for an answer in words only.
- Tasks outside a project no longer show a branch name, and a closed terminal shows no exit code.
- After the first setup, your first message works in the project you chose.
- The empty space above "Working" is gone, and the Coordinator's end line counts only the time its agents worked.
- "Run on" no longer gets in the way of Send in an existing conversation.
- Linux: an agent whose answer failed no longer keeps its folder busy, and the app no longer asks to unlock the keyring when nothing was ever saved there.

## v1.1.90 — 2026-12-22

### New Features
- Answer every agent that waits for you from one list at the top of the window, without switching projects.
- After a repair, Codevalanche can run the agent's test on the old and the new code and say whether the repair really worked.

### Bug Fixes
- ⚠ Claude Code and Codex no longer receive the app's own settings. In 1.1.89 one of them could make `npm install` skip or remove a project's development packages; if packages went missing, run `npm install` again.

## v1.1.89 — 2026-12-22

### New Features
- Opus 5.6 and Sonnet 5.6 are available, and the next Claude models appear in the list once Claude Code offers them.
- With an API key, new models from that provider are offered directly in the chat.
- On Windows, the app can bring a newer local engine from a signed list, without reinstalling.
- Attach an image and a local model with vision support can read it.

### Improvements
- On Windows, the app brings Claude Code up to date while it is idle, unless you turned CLI updates off.
- The Limits left bar shows how much you have left, not how much you used.

## v1.1.88 — 2026-12-21

### New Features
- Come back to a conversation and the older messages you loaded, and the summary you opened, are still there.

### Improvements
- Stop takes effect within milliseconds.
- Long conversations do less work while you type or while an agent is running.
- Starting a local model through Claude Code no longer waits for the full model list.

### Bug Fixes
- A message sent just as an answer ends starts a new turn or waits in the queue, instead of going to a run that is already over.
- Notifications you read stay read, even when two views report different counts.
- On Linux X11, secondary windows work again.

## v1.1.87 — 2026-12-20

### New Features
- Correct a queued message in place, or withdraw it, before the agent picks it up.
- See the tightest current limit of the AI account you selected.
- Keep your own dictation rules in Voice settings.
- Preview ZCode and T3 Code v2 conversations before importing them.

### Improvements
- Drafts are saved at once, even while Git is busy in another project.
- Coming back to a project is almost twice as fast.
- Your message leaves sooner, and typing stays smooth while an answer streams.

### Bug Fixes
- Stop stays visible when a terminal approval wraps on a scaled display.
- If the app closes before a Send or a Stop is confirmed, reopening shows what really happened, without sending anything twice.

## v1.1.86 — 2026-12-19

### New Features
- Codevalanche now runs on Linux too: a 64-bit `.deb` package for Debian and Ubuntu based desktops.
- Settings > Help & Diagnostics lists the processes the app runs and lets you stop one.
- Annotate a page in the built-in browser (Ctrl+Shift+X) to point the agent at an exact element.

### Improvements
- Stop and your next message work on long conversations with hundreds of replies.
- Computer use keeps the existing text when it edits a Notepad document, and no longer treats buttons that are turned off as actions.
- Phone access stays off until you turn it on.
- A clear message, in every language, when the Codex folder cannot be prepared.

### Bug Fixes
- Starting a local model conversation through Codex no longer fails while Codex cleans up temporary files.
- On Linux, typing fast and then sending, or switching conversations, no longer loses letters.
- A conversation opens with the model you chose for it instead of a default.
- Reconnecting an account is reported only after it is saved.
- The annotation outline stays on its target at every display scale.
- On Linux, the window's close button quits the app again.

## v1.1.85 — 2026-12-15

### New Features
- Talk with your agent: it starts answering sooner, stops the moment you interrupt, and keeps its full model and reasoning level.
- While you talk with an agent, music playing in other apps on Windows turns down and comes back when you finish.
- Pages: comments sit in the margin beside the page, a small bar on the page lets you ask the agent, and a side panel shows Properties, Code and Tweaks.
- Point at an element on a page to put it beside the chat composer, with its real size.
- An agent's page revision arrives as separate proposals you can accept or refuse one by one.
- Save a page as Markdown, with its charts as pictures.

### Improvements
- Computer use is faster: fewer steps and much less text sent per task, quicker screenshots and clicks, and it steps aside when you move the mouse.
- One clear microphone button, with setup and conversation told apart.
- Dictation recognizes names from your project more often.
- Talking with an agent costs almost no more than writing to it.
- Pages compare large documents much faster and redraw their cards without new pictures.
- The processor stays almost idle while the app listens for your voice.

### Bug Fixes
- A local model that can read images no longer shows a false warning on pictures you attach.
- Telling the agent to wait no longer makes it read the previous answer aloud.
- Working indicators on a page no longer stay on after Stop.
- Saving a page as Markdown works for large pages and in every language.

## v1.1.84 — 2026-12-13

### New Features
- A new welcome screen helps you set up your first project and connect your AI accounts.
- Pi agents also accept a message sent while they are still working.
- Pages and boards: agents can publish pages in your project, and you can comment on them in place.

### Improvements
- Much lower CPU use while agents sit idle after finishing their work.
- Codex loads its specialist tools only when it needs them, so each message sends less text.
- Stop now confirms only the turn you stopped, and the conversation stays ready for your next message.
- Undo is limited to the one turn you pick.
- Local models choose between your graphics card and processor more carefully and reuse earlier turns.
- If an update fails to start, the app goes back to the version you had.

### Bug Fixes
- Words you type while a message is being sent stay in the box instead of disappearing.
- Deleted conversations no longer come back after a restart.
- Disconnecting or replacing a connector no longer gets stuck.

## v1.1.75 — 2026-11-24

### New Features
- New project and New task open the same window everywhere, and the task starts in the folder you chose.
- A favorite model can name its account, and the model button shows which account it uses when you have two.
- Before your voice goes to a cloud provider, the app asks you once and says who receives it.

### Improvements
- Delete chat now also removes the chat's words from the search index, the agent's history and the window's form suggestions, and the session files Claude Code and Codex saved for it on this computer, including chats deleted before. Another project's chat with the same name keeps everything. If the app is closed right after, this finishes a few minutes after the next start.
- Voice no longer uses your cloud key unless you turn it on, and only the cloud provider you accepted receives it.
- Remove project also clears its chats from the agent's history and the AI tools' session files.
- Claude Code's own statistics are off when it runs on a local model or another provider's key.
- Provider icons are the companies' official logos.
- Menus, tabs and search work over an open board; Ctrl+K works on the start screen.

### Bug Fixes
- A message sent right after a turn, or with a double click, leaves once and the box empties.
- Messages waiting in the queue are delivered after a restart.
- An agent's question cut by a restart is answered, not asked again.
- The first Escape in the Commit editor closes only the editor.
- A message steered into a running turn keeps its own bubble.
- A message sent while the agent was starting no longer shows twice for a moment.
- A turn Claude Code starts on its own shows as an event line, not as your message.
- Agents started by the Coordinator get the task it wrote, not the project goal, and reply in the language of the task.
- Tab confirmations stay open, and archived or renamed chats update their tab.
- A chat deleted while open beside the Coordinator closes its pane.
- A queued message that has just started shows once, not twice.
- A double send, or Enter followed by a click, sends once and never stops the message just sent.
- Remove project works right after talking to an agent, without waiting for it to close.
- A Coordinator correction shows as one "From Coordinator" message, also after reopening.
- An agent you stopped stays stopped until you ask it to continue.
- Turning the microphone off in voice mode releases it, and dictation keeps your edits during a phrase.

## v1.1.74 — 2026-11-23

### Improvements
- Antigravity now follows Google's terms for personal accounts: it gets only what you type, runs Gemini models only, gets no tools from the app, and is not used by the Coordinator, Missions, automations or handoffs to it. Its limits stay in Antigravity.
- Commit & PR moved from the conversation header into Activity, as a row like the others.
- A message the app could not confirm checks itself and is sent again once, never twice.
- Agents started by the Coordinator show their text and a Stop button while they work, and stay "working" until their turn really ends.
- The Coordinator prepares agents' copies in parallel and keeps the effort you chose.

### Bug Fixes
- Activity shows the folder's changes and Git status again instead of "not available".
- An answer no longer shows twice when it finishes, and your sent message no longer jumps.
- A new project on the same folder no longer reads or writes another project's memory.
- A message from the Coordinator to its agents is kept in each agent's chat.
- Deleting a project is no longer refused because of another project's work.
- Deleting the project you were in no longer leaves a black window at the next start.
- Closing the app no longer hangs after cleanup.

## v1.1.73 — 2026-11-22

### New Features
- Antigravity works as an agent: it uses the agy already on your PC with your Google sign-in, and its limits show under Limits left.
- Commit & PR in one click from the conversation, with a live PR and CI bar; review, approve, merge and comment on changed lines from the PR panel.
- Hand a conversation over between any two agents, and helpers can ask the Coordinator a question.
- Labels, Snooze and "To review" on conversation cards; export a conversation as Markdown or with /export.
- Open a project, a conversation or a file in VS Code, Cursor or Windsurf.
- The Git pane shows each commit's files and compares your branch with another.
- A plan made in plan mode gets an Implement plan button; the agent's task list is kept per conversation.
- Your own MCP servers reach agents over ACP too.

### Improvements
- A new look: navigation rail, cleaner tabs, side panels in frames of their own, refreshed themes and palette.
- Each model shows its maker's mark, including models run through an agent app, and credits show as whole numbers.
- Project monograms are readable in light and dark.
- The browser keeps your sign-in after a restart and opens sign-in popups in their own window.
- A conversation's terminal and its output are still there after a restart.
- Preview names the program holding a port; Fix CI starts the agent from each failing check's log.
- Screen readers announce more, and answers can be read aloud.

### Bug Fixes
- Continue after reopening the app picks the run up again in the same conversation.
- Approval cards name the command or file instead of showing raw data.
- The second pane's picker no longer offers the Coordinator already open beside it.
- Codex starts again once if it does not answer at start-up; newer Claude Code versions no longer fail a run.
- An empty old "Side chat" row no longer shows in the project list.

## v1.1.72 — 2026-11-20

### Improvements
- Preview finds your project's page by itself.
- Pressing "Create PR" again shows the pull request that is already open instead of making a new one.
- The terminal takes the keyboard on the first click, and Ctrl+F searches inside the terminal.
- The app is lighter and writes less to disk; its history is kept under 200 MB and stays complete after a restart.

### Bug Fixes
- A message is sent only once, even if you press Enter twice.
- After Stop, the next message in the same conversation gets an answer.
- If the app closes while a message is starting, it continues after the restart with one message and one answer, without duplicates.
- The agent works in the folder you chose and shows which folder it is.

## v1.1.71.3 — 2026-11-19

### Improvements
- This version contains lots 2, 3, 4 and 5 on top of 1.1.71.
- LOT-4 (P1-6): opening an old message from search in a long conversation loads the missing page and keeps the message in place on arrival, while a reply streams and on return.
- LOT-4 (P2-10, with the 8948b63899 supplement): an agent copy can start from the last commit or from the local files; the agent row reports the source, the number of files and the path, including skipped large files and links.
- LOT-4 (A36): a results library keeps saved results across restarts for reuse, isolated per project even when two projects share a folder.
- LOT-5 (P2-8): opening Changes from Files with the keyboard and coming back keeps focus and position, also when the file no longer exists.
- LOT-5 (P3-2): GitLab branches show the merge request and pipeline state, before and after Refresh, including an empty list and temporary unavailability.
- LOT-5 (P2-5): GitHub pull requests show running checks by name, the time of the next read and the change after the answer; mixed projects show where the last successful read came from.

## v1.1.71.2 — 2026-11-19

### Improvements
- LOT-2: the foundation lot (F1 push rule, F2 installer bench, F3 test selection, F4 resume and draft witness, F5 message contract, Q3 runtime inventory), with the F2 2e2a10b9a5 and F5 473615394e supplements.
- LOT-3 (P2-12): Test generation keeps a proof of the request, the model that answered and the time; the proof is cleared when the connection changes and an unreadable receipt is flagged.
- LOT-3 (P2-7): a fragment can be edited from Changes; the rest of the file and the Git index are kept, and a concurrent edit shows a conflict.
- LOT-3 (P2-9): local model rows show their source (LM Studio, Ollama, OpenAI-compatible), including favourites with the same name; the Windows bench ties model and provider to one row.
- LOT-3 (P2-3): a finished conversation can be exported and imported into another project. The export includes the title and the user and assistant messages with their text and time; steps, commands, tool results and the model used stay in the original conversation.

## v1.1.71 — 2026-11-19

### New Features
- Decisions: approve or reject right on the card, including single requests inside a group.
- Local projects work without the GitHub CLI or a GitHub sign-in.

### Improvements
- The same delegation shows only once in the conversation, and reports open from their arrow.
- Studio uses the approved color palettes: 16 themes and 23 variants, with Anthracite as the default.
- Voice mode: faster and more reliable listening and spoken replies, and short spoken commands in more languages.
- Long commands show their progress while they run, and the Coordinator uses less on small tasks.
- The conversation journal now has a size limit.

### Bug Fixes
- After Stop, a queued message is no longer sent into the stopped run; the message queue resumes after a failed turn.
- The Coordinator no longer freezes when agents work without their own copy.
- Codex updates itself automatically again, and an update that fails to start goes back to the previous version.
- Opening the app twice brings up the running window instead of starting a second copy.
- Undo history survives a damaged or cut-short entry.
- Tokens and passwords no longer show in the terminal, copied text or update diagnostics.
- A file you just attached is sent with a fast message instead of being dropped.
- Local models on a clean Windows find the Visual C++ runtime shipped with the app.
- Studio panels load even when no preview is running.
- Fixes from outside reviews: permissions, Stop, resume after restart, folders and held messages.

## v1.1.70.7 — 2026-11-18

### Improvements
- Voice mode: faster and more reliable listening and spoken replies.
- Voice mode: short spoken commands and phrases in more languages are recognized.
- Voice mode: the hidden voice instruction never shows in the conversation, in both the app and the native engine.

## v1.1.70.6 — 2026-11-18

### Bug Fixes
- After Stop, a queued message is no longer sent into the stopped run; a stuck Steer no longer stays "sending".
- A scheduled automation that was turned off does not start its waiting run.
- Older conversations resume in their assigned project subfolder.
- Opening the app twice brings up the running window instead of starting a second copy.
- Undo history keeps its complete entries even if the file was cut short.
- More kinds of tokens are hidden in the live terminal.
- Usage from the previous account disappears after switching accounts.
- A full disk no longer pauses journal cleanup for a day; a paused model download keeps its Resume after restart.

## v1.1.70.5 — 2026-11-18

### Bug Fixes
- Test builds offer the automatic Codex update again.
- Undo history is kept when one entry is damaged; an empty store is restored from its backup.
- Tokens and passwords no longer show in copied terminal text or update diagnostics.
- A file you just attached is sent with a fast message instead of being dropped.
- A provider hiccup while checking a key no longer marks the key as wrong.
- Restart engine, local models, downloaded updates and terminal tabs behave reliably.
- An interrupted Codex update that fails to start goes back to the previous version.

## v1.1.70.4 — 2026-11-18

### Bug Fixes
- The Coordinator no longer freezes when agents work without their own copy.
- Codex updates itself automatically again.
- The message queue resumes after a failed turn.
- External review fixes: permissions, resume after restart, folders and held messages.

### Improvements
- The conversation journal now has a size limit.

## v1.1.70.2 — 2026-11-18

### Improvements
- Studio uses the approved color palettes: 16 themes and 23 variants, with Anthracite as the default.

## v1.1.70.1 — 2026-11-17

### Improvements
- Long commands show their progress while they run.
- The Coordinator uses less on small tasks.

### Bug Fixes
- Fixes from an outside review of 1.1.70: permissions, Stop, each agent's own copy of the project, the queue, and picking work back up after a restart.

## v1.1.70 — 2026-11-17

### New Features
- Projects: the Coordinator gives each agent its own copy of the project, so agents work side by side without waiting on each other. Their work comes back as a merge you can undo.
- The Coordinator has the same permission chip as agents, with each AI's own level names. On a level that asks, a push asks you first; on full access it goes through.

### Improvements
- One size scale across the app: rows, tabs, titles and small text line up everywhere.
- The Coordinator's conversation is calmer: agent reports fold into one line, with a short summary.
- Security update for the web engine inside the app.

### Bug Fixes
- Stop on the Coordinator or an agent no longer stays stuck on Canceling.
- After the app restarts, interrupted work picks up by itself, and a stopped agent stays stopped.
- Checks the Coordinator runs on Windows now use Git Bash, like the Coordinator itself; checks written for cmd still run in cmd.
- Your rows in a project's MEMORY.md reach the agents, including dated rows.
- An agent working in a repository inside a larger project folder now starts and gets the right folder.
- Queued agents say what they wait for, and the agents log lists the files each turn changed.

## v1.1.69 — 2026-11-13

### Bug Fixes
- In a project, a task the Coordinator hands to a worker in the same folder now starts instead of ending with no answer. The worker runs without its own Undo while the Coordinator's turn is open.
- Deleting a conversation now erases its data for good after you confirm, and a folder Windows keeps locked no longer makes the delete fail. A copy of the conversation keeps its own images.
- Stop sits at the end of the message box while an agent works, in chats and in the Coordinator.
- Side chat is no longer offered on a project's Coordinator. A copied conversation names its source and the time of the copy, without raw markers.

### Improvements
- Tabs and panels share one frame, and the selected tab flows into the area below it. In the dark theme, the selected sidebar card shows its outline again.
- The project sidebar keeps tasks in place while you work and regroups them when things are calm. You can choose a grouped or a flat list.
- Task conversations no longer show status rows about where the agent works or where its result went. Task agent panels offer dictation only.

## v1.1.68 — 2026-11-13

### Bug Fixes
- Settings › Computer use no longer turns the whole window into "This page couldn't load" when the app cannot read Computer use's status; the page says it is unavailable instead.
- A run that could not start because another agent is working in the same folder now says so, in your language, instead of "The run ended without producing an answer".

## v1.1.67 — 2026-11-13

### Bug Fixes
- A task whose agent could not start no longer stays queued for hours; it ends and the queue moves on.
- A dialog opened from a menu no longer sits under its own dimmed background and closes on the first click.
- "Your AIs" scrolls to the exact account it was opened for.

## v1.1.66 — 2026-11-13

### Bug Fixes
- A message sent straight to a project agent now runs in that agent's own working folder.
- Agents work in the project folder by default; the Coordinator gives an agent its own copy only when several agents would change the same files, and an unchanged copy is removed by itself.
- A task working again no longer shows its previous result's band.
- Voice no longer reads out its hidden instruction and answers in the conversation's language.
- Files added to a message while an agent is working are kept, and Stop on a finished turn stops the turn that followed it.

## v1.1.65 — 2026-11-13

### Bug Fixes
- Project tasks kept open beside the Coordinator now refresh their activity and answers after delegated work starts.
- Existing project tasks restore their assigned model and account while keeping unsent messages.
- Send stays in the same position when an agent starts or finishes working.
- A new task request clears verification of the previous answer until the Coordinator checks the new result.

## v1.1.64 — 2026-11-13

### Bug Fixes
- Keep a delegated task's own model and project access when opening it beside the Coordinator.
- Preserve messages sent while Claude finishes background work so the agent can continue answering them.
- Hide internal background-start prompts from new conversation entries.
- Clear the Coordinator's working indicator after short runs finish, fail or stop.
- Refresh an open delegated task when its Coordinator starts another round, keeping both message drafts intact.
- Update local tool-server dependencies with security fixes.

## v1.1.63 — 2026-11-12

### New Features
- Open a delegated task beside its Coordinator and use both conversations without switching away.

### Improvements
- Project conversations show final replies without repeating background coordination notices.
- Saving Settings keeps the navigation and Close button in place.
- The message box describes the selected Queue or Steer behaviour accurately.

### Bug Fixes
- Keep incoming messages responsive while an agent's streamed output is being saved, and preserve uncertain deliveries without sending them twice.
- Accept consecutive messages during model startup and keep old unconfirmed messages from replacing newer drafts.
- Show a running task's activity and Stop control while its older history loads.
- Keep background Coordinator updates behind a message the owner has already started.
- Continue conversations in large project folders without failing when reusing an agent session.
- Refresh a Coordinator's completed answer and activity state when background agents reply.
- Discover all available delegation models and keep each worker's own model and project permissions.
- Show saved local model names correctly in Tasks and finish clearing old stopped-run approvals after startup.

## v1.1.62 — 2026-11-12

### Improvements
- Finishing a report keeps the project and its Coordinator open for your next message.
- The global running-work banner has been removed; task progress and approvals remain in their conversations and Tasks.

### Bug Fixes
- Closing or reopening a delegated task updates Tasks and keeps your choice after restarting the app.
- Stopping an old run closes its pending approvals after an app restart, so they no longer appear beside replacement work.

## v1.1.61 — 2026-11-12

### Improvements
- The Coordinator conversation stays focused, without repeated task cards, plans or saved-turn notices; tasks and approvals remain in the task sidebar and their conversations.

### Bug Fixes
- Delegated agents use the project's approved access by default, while explicit approval settings for a task stay in place.
- Background-work notices follow the current project and return when new work starts.
- Internal agent working folders no longer appear as project edits or participate in a turn's undo and recovery.

## v1.1.60 — 2026-11-12

### Bug Fixes
- Agents started by a project's Coordinator appear in Tasks alongside your other conversations.
- The Coordinator uses the project's approved access without asking again for command approvals; delegated tasks keep their own permissions.
- Tasks refresh when agents are created and when the sidebar is reopened, including when an older list was cached.
- The Coordinator keeps the project's approved additional folders when it resumes work.

## v1.1.59 — 2026-11-12

### Bug Fixes
- A local model answers the second and third message too: each turn takes the engine in order and gives it back when it ends, stops or waits for your approval.
- A conversation waiting for the local engine says what it waits for: another conversation's turn, the model loading, or the prompt being read.
- Closing a conversation stops its local runs, a model that cannot load says so quickly, and the engine restarts by itself after a crash.
- Includes everything from 1.1.55 to 1.1.58, which were not released on their own.

## v1.1.58 — 2026-11-11

### Bug Fixes
- Local models answer in conversations: a run reads the local engine's address the way the engine publishes it, and when it cannot it says why.
- No black console window flashes any more while the app updates its tools, previews an Android device or starts its local engine.
- Includes everything from 1.1.55 to 1.1.57, which were not released on their own.

## v1.1.57 — 2026-11-11

### New Features
- A project's Coordinator is on from the moment the project is made, and the goal of an old mission becomes the first line of its Instructions, once.
- The Coordinator answers in the language of your latest message.
- Includes everything from 1.1.55 and 1.1.56, which were not released on their own.

### Improvements
- A local model runs with any agent that can run it, or the app says why it cannot.
- A run that fails before it starts says the reason in plain words, and a conversation whose last run failed shows red and waits for you instead of sitting under Done.

### Bug Fixes
- Local models work again in conversations: Your AIs and the conversations now share one local engine instead of starting two on the same port.
- An agent whose project copy cannot be made shows as failed with the reason, and Try again makes the copy again.
- A project whose Coordinator has not started yet shows an empty Usage view instead of an error.
- On a new profile, Your AIs no longer shows a red error or favorites that load forever.
## v1.1.56 — 2026-11-11

### New Features
- Missions become Projects: each project has its own Coordinator in the sidebar, which you can turn off and on again and which continues where it left off.
- Your AIs shows Connections and Local models as two sides of one page under your favorites, in the same look as the rest of Settings; models downloaded on this PC show in the model list again.
- Voice mode answers with a natural voice that comes with the app, with nothing to download, and says when it is thinking.
- Experimental: voice mode can listen only to your own voice and ignore other voices in the room.
- Includes everything from 1.1.55, which was not released on its own.

### Improvements
- The low-disk warning and the optional error reports now also work in the desktop app.
- When you no longer need a voice answer, the app stops working on it at once instead of finishing it in the background.

### Bug Fixes
- ⚠ 1.1.55 did not record in its log what the window was doing when it stopped answering, nor what voice mode heard; 1.1.56 records both again.
- The natural voice no longer switches to the Windows voice on quotation marks or @ in an answer.
- The coordinator's composer no longer shows a folder line; each agent still shows where it works.

## v1.1.55 — 2026-11-10

### New Features
- Your AIs: each subscription shows its own limits, a saved Codex reset can be used with one click (each reset shows when it was received and when it expires), model lists show only current chat models, newest first, and Delete always asks first.
- Empty Projects, Tasks and Missions pages explain what lives there and offer the one button that makes the first.
- Optional error reports, behind the single "Help improve the app" switch.

### Improvements
- Much less memory with a long history: opening an old conversation no longer loads every conversation, the history tidy-up streams instead of loading it all, and listing conversations reads each one once per change.
- The app opens faster: the first reads after start are reused instead of repeated.
- Attachments work with every agent.
- Plainer words across the app, labels in normal sentence case, and support codes stay out of what people read.
- Vendor tokens are masked in more places, and updates verify more strictly before they install.
- A lighter look: smaller composer buttons and spacing, smaller copy and fork buttons under messages, and no Save as recipe under answers.
- When the app window stops answering, the app log now records what it was doing, so a freeze can be explained without asking you.

### Bug Fixes
- Voice mode: the first thing said in a new conversation no longer stops it, one failed check no longer leaves the Windows voice in place for good, and the words being said stay in one place while the agent works.
- "No longer offered" no longer appears for a newer saved model or a worker without its own model.
- A Your AIs usage read that never answers gives up after 20 seconds and offers Refresh.
- The PR panel shows "Creating…" and "Fix requested" where the buttons were.
- Automations on ACP, OpenCode, Pi or Muse are no longer refused after saving; Z.ai Coding Plan shows its installation.
- A request that never answers no longer stops the Running list, Local AI downloads or turn steps for good.
- The app starts on a fresh Windows: no more "VCRUNTIME140.dll was not found" error from its helpers, voice or speech-to-text.
- When a provider limits requests (too many requests), the chat says so plainly in your language instead of "ended without producing an answer".
- Each helper's task in the Overview shows the model the helper runs on, not the coordinator's.

## v1.1.36 — 2026-11-08

### New Features
- New task asks where the agent should work: no folder, a recent project, or any folder or project.
- List or Tiles is remembered for each page, and the Artifacts panel gains search, type filters and a path you can click back through.
- Annotations show as a small chip with the details one hover away, and the agent receives richer details about the element.

### Bug Fixes
- The account no longer shows Reconnecting while agents run, and lists no longer fail when an agent's state moves during a read.
- The main Claude/Codex card in Your AIs shows its usage again.
- A waiting message says why it waits, and the sidebar shows Retry instead of loading forever.
- Deleting a project closes its tabs, the Changes panel is simpler, task recaps are written by a model, and several sidebar layout fixes.

## v1.1.35 — 2026-11-08

### New Features
- Right-click a project or task tab to get the same menu as in the sidebar, even when the sidebar is closed.

## v1.1.34 — 2026-11-08

### New Features
- Switch projects from the project name at the top of the sidebar, with a search box when you have more than five.
- Missions can be shown as a list or as tiles, like Projects.
- Drag project and task tabs into the order you want; the order is kept.
- A "New" line marks the first unread reply in the coordinator chat and the side chat.
- When the coordinator starts agents, a card for each one appears under its reply and opens that thread.
- With Metadata on, each task shows a one-line recap of the agent's last reply.
- Settings > Storage shows what the app keeps on this computer and warns when the disk is nearly full.
- Android projects get a Simulator panel, and agents can drive the emulator.
- Coordinator settings look like the main Settings, with a side menu; Memory files open as a preview you can edit, delete or ask the coordinator about.

### Improvements
- Errors in Browser, Changes, Pull requests, Side chat, Artifacts and Terminal have proper spacing and a Retry button.
- A mission's icon is now its own, separate from the project's.
- The coordinator explains in one or two sentences what to click when an agent waits for you.

### Bug Fixes
- Switching projects no longer reloads the whole window.
- Deleting a project also stops and clears its runs.
- The task "..." menu opens on the first click.
- Idle projects no longer show a "quiet" badge, and the simulator buttons that did nothing are gone.

## v1.1.33 — 2026-11-08

### New Features
- Chat backgrounds fill the whole window, and the picker shows a live preview. The Waves, Grid and Constellation backgrounds are gone.
- Missions show their state with simple status icons.
- Handing a conversation to another agent is one icon button next to the activity view, with a divider in the chat and the real provider icons.

### Bug Fixes
- An agent's first message in a large folder no longer fails with "Run failed" while the app is still preparing the folder.
- After a failed message, Repeat and new messages in the same conversation work again instead of failing at once.
- Claude's usage (5-hour and weekly) updates after every message again, and the usage page no longer waits on Codex.

### Improvements
- An agent stopped by a provider's usage limit shows as waiting and resumes the same task by itself once the limit resets.
- Long agent histories no longer slow every new step, and switching conversations no longer piles up memory.
- Sending a message to an agent no longer flashes console windows on screen.
- Many small fixes: typing with an input method, searching names with accents, translated labels, update checks, automations after a project is removed, and contrast in the dark theme.

## v1.1.32 — 2026-11-08

### Bug Fixes
- An agent's first message in a large folder no longer fails with "Run failed" while the app is still preparing the folder.
- After a failed message, Repeat and new messages in the same conversation work again instead of failing at once.
- Claude's usage (5-hour and weekly) updates after every message again, and the usage page no longer waits on Codex.

### Improvements
- An agent stopped by a provider's usage limit shows as waiting and resumes the same task by itself once the limit resets.
- Long agent histories no longer slow every new step, and switching conversations no longer piles up memory.
- Sending a message to an agent no longer flashes console windows on screen.
- Many small fixes: typing with an input method, searching names with accents, translated labels, update checks, automations after a project is removed, and contrast in the dark theme.

## v1.1.31 — 2026-11-08

### Improvements
- An agent stopped by a provider's usage limit shows as waiting and resumes the same task by itself once the limit resets.
- Long agent histories no longer slow every new step, and switching conversations no longer piles up memory.
- Sending a message to an agent no longer flashes console windows on screen.
- Many small fixes: typing with an input method, searching names with accents, translated labels, update checks, automations after a project is removed, and contrast in the dark theme.

## v1.1.30 — 2026-11-08

### Improvements
- An agent stopped by a provider's usage limit shows as waiting and resumes the same task by itself once the limit resets.
- Long agent histories no longer slow every new step, and switching conversations no longer piles up memory.
- Many small fixes: typing with an input method, searching names with accents, translated labels, update checks, automations after a project is removed, and contrast in the dark theme.

## v1.1.29 — 2026-11-05

### Improvements
- Keep the processor quiet while idle: workspace and journal folders are re-checked once a second instead of ten times.

## v1.1.28 — 2026-11-05

### Bug Fixes
- Start agent runs again: the native runtime now registers its own backend generation, so messages no longer return to the composer with `backend_lifecycle_not_ready`.

### Improvements
- Offer the animated ASCII canvases as project and conversation backgrounds (still in previews, at most 30 fps, paused when hidden, static with reduced motion).

## v1.1.27 — 2026-11-05

### Improvements
- Restore calculated workspace state from authenticated snapshots while checking the full history in the background.
- Let the window close while durable saving and service cleanup finish in the background.

### Bug Fixes
- Preserve project goals and reuse the created project when retrying setup.
- Keep newer icon, cover and search choices when older requests finish late.
- Show recoverable file, clipboard and saving failures without hiding successful changes.
- Restore consistent keyboard navigation in project tabs and icon choices.

## v1.1.26 — 2026-11-05

### Bug Fixes
- Account sign-in and session restoration no longer depend on Node.
- Switching accounts, signing out and continuing as Guest use the built-in account engine.
- Background checks and connection updates no longer contact the retired Node service.

## v1.1.25 — 2026-11-05

### Bug Fixes
- Busy requests wait their turn instead of failing immediately.
- Temporary project loading failures retry automatically while keeping the requested project.
- The terminal starts directly from its included native component.
- Release history accepts installation timestamps and profiles follow the local time zone.

## v1.1.22 — 2026-11-04

### Improvements
- Starts and responds faster, without requiring Node.
- Undo, approvals and Codex continuation work reliably after a restart or an unexpected close.
- Local models use one address and a model list.
- Rebuilt Missions return the agent's result to the Coordinator for a final summary.
- Export logs with one button; error messages follow your selected language.

## v1.1.1 — 2026-10-29

### New Features
- Your AIs in Settings: sign in to your agents, add your keys and check each connection, with more than one account or key per provider.
- More agents: Grok Build, OpenCode, Kimi Code and others from the public catalog.
- Coordinator mode for projects (experimental): one agent plans the work and hands parts to other agents and models, each in its own chat.
- Publish your site on GitHub Pages or Vercel from the chat; connect Supabase, Notion, Vercel and Cloudflare.
- See how much of your Claude and Codex plans is left and when each limit resets; continue on a local model or hand the task to another agent.
- Recipes, tasks from a GitHub issue, before-and-after screenshots as proof, and diagrams in answers.

### Improvements
- Much of the app now runs on its own built-in engine and does less work in the background; agent runs move over in the next updates.
- Undo all the changes of one agent turn at once; a real code editor; every shortcut with Ctrl+/.
- While the agent works, send a message to change its course or stop the answer; each message shows as its own bubble.
- High contrast, text size and less motion in Settings; the installer speaks 17 languages.
- Before a very long conversation, the app suggests a new one with a summary.

## v1.1.0 — 2026-10-22

### New Features
- Connections in Settings: add and check your agents, keys and cloud services in one place.
- Automatic model choice: each agent uses the model it recommends; you can still pick an exact model.
- Add more agents from the Public agent catalog; a notice says the program comes from a third-party publisher and does not receive your keys.
- Coordinator mode for projects (experimental): one agent plans the work and hands parts to other agents and models, each in its own chat.

### Improvements
- Activity shows what project agents do, as short cards.
- When a connection cannot start a task, the message points you to Connections to fix it.

### Bug Fixes
- A conversation in the sidebar stops spinning as soon as its task ends, even while you were in another chat.

## v1.0.1 — 2026-10-20

### New Features
- After each update, a short card shows what changed; the full list is in Settings, under About.

### Improvements
- Checking for updates says plainly when no new version is out yet, instead of showing a connection error.
- Long answers from DeepSeek, ZCode and Gemini no longer freeze the app; Stop always responds right away.
- When the agent asks you to choose, each choice shows its short explanation.
- The access button under the message box says "Full access", the same words as its menu.
- A very large folder that is slow to read shows one quiet line with Retry in Activity.
- The effort slider particles move faster, and faster still in Fast mode.
- Companion cards are smaller, so you see more of the collection at once.

## v1.0.0 — 2026-10-20

### New Features
- First public early-access release of Codevalanche for Windows.
- Work with Claude Code, Codex and Gemini CLI side by side, or with models running on your own PC.
- Local models get their real context window, sized to the memory your PC has free.
- Every local model has its own settings, all on Automatic to start.
- Switch agent or model mid-conversation and keep the history, steering and attachments.
- Computer Use (beta, off until you turn it on): an agent can work in desktop apps across all your monitors.
- Voice dictation and read-aloud, on your PC by default.
- Codevalanche account with Google or email sign-in, and an account page to manage sessions.
- Send feedback from the app; keys and personal paths are removed before it leaves.

### Improvements
- Updates are signed and checked before they install, and install when you close the app.
- Keys and sign-ins are stored encrypted on your PC.
- Agents ask before acting outside the project folder in a new project.
- See how much of your Claude and Codex limits you have used, right in Settings.
- Local Models is easier to read: cleaner names, a fixed tab bar and simpler Runtime settings.
- The Companion page shows your chosen companion large, with the collection below.
- Agents see the same environment variables as your own terminal.

### Bug Fixes
- ⚠ The installer is not yet signed with a company certificate. Windows may show "Windows protected your PC": choose More info, then Run anyway.
- A saved Claude model that was retired now moves to its newest version instead of showing a warning.
- The window can be moved, minimized and closed on the sign-in screen.

## v0.2.7049 — 2026-09-08

### Bug Fixes
- Update the sidebar account name immediately after signing in or signing out.
- Prevent a delayed session response from restoring an outdated Guest label.

## v0.2.7048 — 2026-09-08

### Improvements
- Desktop sign-in connects to the same Codevalanche account used on the website.
- Restore your saved account on startup and renew sign-in while the app remains open.
- Keep Guest access available before sign-in and after signing out.

### Bug Fixes
- Prevent an active account from changing to Guest when its sign-in needs renewal.

## v0.2.7047 — 2026-09-08

### Bug Fixes
- Reduced memory and processing overhead while an agent streams large command results.
- Show active command progress instead of repeatedly replacing it with a generic running message.

## v0.2.7045 — 2026-09-08

### New Features
- The app icon shows unread replies and clears them as conversations are read.
- Optional feedback submission and usage analytics can connect to a configured Codevalanche account service.

### Improvements
- Refined companion appearance, animation, and interactions.
- Improved workspace navigation, file editing, and background conversation continuity.
- Simplified Settings and kept startup diagnostics in the local diagnostic report.
- Updated account entry and feedback text across the supported languages.

### Bug Fixes
- Account sign-in reports configuration failures instead of silently doing nothing.
- Companion mood changes no longer rely on a continuous one-second timer.
- Corrected integration mismatches between Settings, translations, and keyboard shortcuts.

## v0.1.36 — 2026-08-23

### New Features
- Codex runs through its own CLI: the model, reasoning effort, and native behaviour are the CLI's, and Codevalanche no longer substitutes an execution policy of its own.
- The model picker makes the runtime an explicit choice — local, BYOK, and hosted agents each name the harness that will execute them.
- Grok Build ships inside the app as a packaged harness whose exact bytes are hash-verified at startup; there is nothing separate to install.
- Dictation transcribes on your own machine through a bundled Whisper engine.
- A paired iPhone now receives run events as push notifications.

### Improvements
- Local models are admitted from measured hardware headroom rather than a fixed list, and a superseded install serves a run instead of refusing every one.
- Queued follow-ups survive a restart and rebase onto the run they were waiting behind.
- Settings links reach the card they point at, and controls that no longer exist were removed rather than left dead.

### Bug Fixes
- Fixed a workspace search pattern that could freeze the app — a crafted 41-character glob took 5.8 seconds, and each extra character multiplied it.
- Fixed a finished Codex turn being thrown away, with its message, diff, and usage, whenever the CLI had asked for an approval first.
- Fixed a recoverable provider error ending a run the CLI would have retried on its own.
- Fixed slash commands being refused before they ever reached the harness.
- Fixed text longer than 5,000 characters pasted during a run being consumed and then dropped.
- Fixed conversations appearing under a phantom "General" project.

## v0.1.35 — 2026-08-12

### New Features
- Voice Dictation adds recording, transcription controls, provider routing, and local model management to the composer.
- Conversation Sync imports and refreshes supported external conversations without writing back to their source.
- Local Models adds managed-engine discovery, richer model controls, and animated provider identities in the model picker.

### Improvements
- Conversations have clearer grouping and navigation, while the composer keeps model, permission, voice, and send controls in one compact flow.
- Provider usage-limit notices now explain when a limit is reached and keep recovery actions close to the conversation.
- Local discovery follows managed-engine port overrides and preserves explicit external endpoint choices.

### Bug Fixes
- Fixed concurrent conversation syncs overwriting each other's imported state or missing a trailing source update.
- Fixed risky Edit-mode workspace changes applying without the approval promised by the selected permission mode.
- Fixed development sign-in redirects accepting paths that could escape the Codevalanche origin.

## v0.1.34 — 2026-08-09

### New Features
- Activity now combines the complete environment view with Codevalanche outputs, subagents, browser sessions, sources, and background work.
- Profile now includes account identity, activity analytics, sharing, insights, plugins, and model usage.
- AI Providers now reports installed CLI health and offers supported install, update, re-check, and configuration actions.

### Improvements
- Local AI now uses the Rust EngineHost, terminal, contained-file, and measured hardware tuning paths by default.
- Release history, desktop automations, and selected Claude plugin skills are now available from their real runtime authorities.

### Bug Fixes
- Fixed appearance colors, typography, contrast, themes, preview, reset, and clipboard behavior across Codevalanche surfaces.
- Fixed project re-selection, sidecar ownership, account identity, voice retry cleanup, Activity closing, and Git action routing.

## v0.1.33 — 2026-08-08

### New Features
- A redesigned sign-in experience brings the complete Codevalanche login flow into the desktop app.
- Appearance settings now include theme packs, editable colors, contrast, typography, density, motion, and time format controls.

### Improvements
- Theme changes preview immediately, persist between sessions, and can be reverted safely.
- Sign-in options now follow the configured authentication methods across web and desktop.

### Bug Fixes
- Fixed theme selections beyond light and dark not applying across the Codevalanche interface.
- Fixed custom fonts and 12/24-hour preferences not reaching all supported surfaces.

## v0.1.32 — 2026-07-08

### New Features
- Hover the **Update** button in the title bar to preview what's new before you install.

### Improvements
- Leaner installer and a smaller on-disk footprint.
