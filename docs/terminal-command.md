# Terminal command

On Windows, open **Settings → General → Add command to terminal**. Installation
uses the app's bundled Node runtime and the current user's PATH; no administrator
rights or separate Node installation are needed. Open a new terminal afterward.

```sh
codevalanche new "Build a small calendar"
codevalanche list
codevalanche open 1
codevalanche status
```

`new` uses the terminal's current folder, including spaces and Unicode names.
It creates a conversation and hands the exact text to the app's normal composer.
Model readiness and approvals still apply. Rapid requests wait for each composer;
if a request cannot send within 90 seconds, its text remains a draft for manual
submission. No model is selected or enabled by the command.

`list` shows the latest 20 conversations with observed state. “No active run”
does not claim success; waiting and stale runs have their own labels. `open` uses
the numbers from your last successful list and checks access again. Run `list`
after restarting the app. `status` reports whether the app answers and how many
conversations have a live run.

The app must already be running. Missing/invalid local credentials cause no HTTP
request or conversation creation. The CLI connects only to the existing API on
localhost; the API uses the existing private Studio proxy and current session.
No server or listening port is added. Credentials never appear in command output.
Messages follow the app's selected language, otherwise the operating system.

Use **Remove command from terminal** in the same Settings row to uninstall the
command before removing the desktop app. Removal preserves unrelated PATH entries
and refuses modified or foreign launcher files. Reinstall the command after moving
the desktop installation. Existing open shells may retain their previous PATH.

The POSIX launcher is prepared and quoting is tested, including spaces, apostrophes
and Unicode. Native macOS installation/PATH integration is not enabled yet.
Windows registry, cmd.exe, native window focus and packaged-install checks require
Windows validation; see `audit/ASTRA-97.md` for executed checks and limitations.
