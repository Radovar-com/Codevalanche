# Pinned tools for a Linux cloud session: `. scripts/cloud/env.sh` in every new shell.
export CV_NODE_ROOT="${CV_NODE_ROOT:-$HOME/.cv-tools/node-24.24.0}"
export PATH="$CV_NODE_ROOT/bin:$HOME/.cargo/bin:$PATH"
export NEXT_TELEMETRY_DISABLED=1
if [ -f "$HOME/.cv-tools/playwright-browsers" ]; then
  PLAYWRIGHT_BROWSERS_PATH="$(cat "$HOME/.cv-tools/playwright-browsers")"
  export PLAYWRIGHT_BROWSERS_PATH
fi
