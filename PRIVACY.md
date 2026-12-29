# Privacy and network connections

Codevalanche stores conversations, projects and preferences on your computer.
A local copy can coexist with information sent to a service. Network services
can also see connection metadata such as an IP address and the time of a
request. The table below describes the data the desktop client sends.

## Updates and services

| Feature | What starts a connection | Information involved |
|---|---|---|
| Desktop updates | When an update feed is configured, the app checks it periodically and when you request a check. Turning off automatic downloads leaves periodic checks on. | The client requests a release feed and, when downloading, the selected package. |
| AI tools and connectors | You sign in, enable an integration, submit a task or authorize a tool. | A provider may receive account information, prompts, attachments, project context, tool inputs and results. Its own terms apply. |
| Models, voice resources and CLI updates | You request a download or use a feature with automatic updates enabled. | The client requests manifests and files for the selected tool or model. |
| New model checks | While the model list is in use, at most about every six hours after a successful check: the version Claude Code publishes (not when its automatic updates are off or an organization manages it), the model list of each API key you saved and left enabled, and, on Windows, the published version of the local engine. | npm and GitHub receive a plain request for a public file. A provider receives your saved key for it, as when you verify the key; no prompt is sent. |
| Accounts | You sign in, manage a profile or use a feature that needs an active session. | The account service processes sign-in, session, profile and consent information. Signing in and creating an account open a page on codevalanche.com, whose address carries the one-time sign-in request the account service also receives. |
| Remote access | You enable the feature and start pairing or use a paired device. | A relay carries encrypted messages and sees routing and connection metadata. The web client also checks account and session status. |
| Browser | You open a web page. | The visited site receives browser requests and any data you submit. |
| [Connected browser](docs/CONNECTED_BROWSER.md) | You select an installed profile for one turn and approve a site. | The selected agent and its provider can receive visible page content and approved screenshots from that profile, including signed-in pages. The browser sends ordinary site requests. The local extension stores a random profile identifier and remembered site decisions. |
| Request with a private key | An agent (Codex) asks for one, and you type the key in the card and allow it. | The site named in the card receives one HTTPS request with your key. The agent learns only whether it succeeded, never the key or the site's answer. |

## Optional reports, statistics and feedback

Error reports and usage statistics share the **Help improve the app** switch
where available. It starts off. You can turn it off again in Settings.
Sending written feedback requires a separate confirmation.

- **Error reports** contain the operating system, error code, screen, step,
  AI tool category, whole UTC hour and app version. The report table also
  records receipt time. Its schema has no fields for free text, account or
  installation identifiers, file paths or IP addresses. The supplied cleanup
  job targets rows older than 90 days. It runs daily if scheduled. The service
  also attempts cleanup on about 1% of accepted batches. Without a working
  schedule, older rows may remain until a later request triggers cleanup.
- **Usage statistics** can include an event ID, a randomly generated
  installation ID, the event name, exact time, app version and platform.
  Account-enabled builds can associate an app-open event with the signed-in
  account. The older configured service can also receive sign-in and first
  success events. These records have their own storage and retention settings.
- **Feedback** includes the category and text you confirm. When signed in,
  it can be linked to your account. Leave out credentials, private paths and
  other people's details.

Hosted services and independent builds can differ in configuration and log
retention. For questions about a specific deployment, contact its operator.
For Codevalanche, email [info@radovar.com](mailto:info@radovar.com).
