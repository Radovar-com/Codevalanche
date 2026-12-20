# Security policy

Codevalanche runs on your computer, next to your files, your CLI sign-ins and,
if you allow it, your desktop. We take security reports seriously.

## How to report

Email **security@radovar.com**, or use GitHub's private vulnerability reporting
("Report a vulnerability" under the Security tab of this repository).
Never put vulnerability details in public issues, discussions or pull requests.

Please include what you found, steps to reproduce, the app version
(Settings > About) and your operating system. Do not include passwords, keys or
other people's data; if you came across them, just tell us that they exist and
where.

Please keep the issue private until we have answered and had reasonable time to
ship a fix (target: 90 days, faster for severe issues).

## What to expect

- We confirm receipt within a few working days.
- We keep you updated and tell you when the fix is released.
- If you wish, we credit you in the release notes. There is no paid bounty.
- We will not take legal action against good-faith research that stays within
  the scope below and gives us time to fix.

## In scope

- The Codevalanche desktop app and its installer.
- The update channel (signed feed and signature checks).
- Codevalanche accounts and the account website.
- The phone bridge (pairing, remote commands).
- The agent sandbox, confirmations for dangerous actions, Computer Use.

## Out of scope

- Bugs in Claude Code, Codex, Gemini CLI or other third-party tools: report
  them to their makers.
- Attacks that need an already compromised computer or administrator rights.
- Denial of service, spam, social engineering.

## Supported versions

Only the latest release receives security fixes.
