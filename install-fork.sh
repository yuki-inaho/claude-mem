#!/usr/bin/env bash
#
# Install or update claude-mem from the yuki-inaho/claude-mem fork:
#
#   curl -fsSL https://raw.githubusercontent.com/yuki-inaho/claude-mem/main/install-fork.sh | bash
#
# `npx claude-mem install` installs the upstream build from npm. This builds the
# fork from source in a temporary folder, then runs the installer it built.
# Arguments go to that installer: `… | bash -s -- install --provider claude`.
# Without any, it updates an existing install and otherwise starts a new one.
#
# CLAUDE_MEM_FORK_REF picks another branch or tag, CLAUDE_MEM_FORK_URL another
# repository.

set -euo pipefail

FORK_URL="${CLAUDE_MEM_FORK_URL:-https://github.com/yuki-inaho/claude-mem.git}"
FORK_REF="${CLAUDE_MEM_FORK_REF:-main}"
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
DATA_DIR="${CLAUDE_MEM_DATA_DIR:-$HOME/.claude-mem}"
WORK_DIR=""

say() { printf '\n==> %s\n' "$*"; }
fail() { printf 'install-fork: %s\n' "$*" >&2; exit 1; }
cleanup() { if [ -n "$WORK_DIR" ]; then rm -rf "$WORK_DIR"; fi; }

need() { command -v "$1" >/dev/null 2>&1 || fail "$1 is required. Get it from $2 and run this again."; }

# Two updaters would put the upstream build back: claude-mem's own, and Claude
# Code's background update of the marketplace. Only files that exist are edited.
turn_off_upstream_updates() {
  node - "$DATA_DIR/settings.json" "$CLAUDE_DIR/plugins/known_marketplaces.json" <<'NODE'
const fs = require('fs');
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function edit(path, change) {
  if (!fs.existsSync(path)) return;
  const target = fs.realpathSync(path);
  let document;
  try {
    document = JSON.parse(fs.readFileSync(target, 'utf-8').replace(/^﻿/, ''));
    if (!isObject(document)) throw new Error('it is not a JSON object');
  } catch (error) {
    console.error(`install-fork: cannot read ${path}: ${error.message}. Fix it and run this again.`);
    process.exit(1);
  }
  const before = JSON.stringify(document);
  change(document);
  if (JSON.stringify(document) === before) return;
  const temporary = `${target}.install-fork-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: fs.statSync(target).mode & 0o777 });
  fs.renameSync(temporary, target);
}

const [settings, marketplaces] = process.argv.slice(2);
edit(settings, (document) => {
  // Same rule as src/shared/settings-document-shape.ts: the values are under
  // "env" only when claude-mem's own keys are there.
  const nested = isObject(document.env) && Object.keys(document.env).some((key) => key.startsWith('CLAUDE_MEM_'));
  (nested ? document.env : document).CLAUDE_MEM_AUTO_UPDATE = 'false';
});
edit(marketplaces, (document) => {
  if (isObject(document.thedotmack)) document.thedotmack.autoUpdate = false;
});
NODE
}

# The installer asks questions on a terminal. Under `curl … | bash` stdin is
# this script, so give the installer the terminal itself when there is one.
run_installer() {
  if [ -t 1 ] && { : </dev/tty; } 2>/dev/null; then
    node dist/npx-cli/index.js "$@" </dev/tty
  else
    node dist/npx-cli/index.js "$@" </dev/null
  fi
}

main() {
  need git https://git-scm.com
  need node https://nodejs.org
  need npm https://nodejs.org

  if [ "$#" -eq 0 ]; then
    if [ -f "$CLAUDE_DIR/plugins/marketplaces/thedotmack/plugin/.claude-plugin/plugin.json" ]; then
      set -- update
    else
      set -- install
    fi
  fi

  # Before the build, so that no update starts beside this one.
  turn_off_upstream_updates
  export CLAUDE_MEM_AUTO_UPDATE=false

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/claude-mem-fork.XXXXXX")"
  trap cleanup EXIT

  say "Getting $FORK_URL ($FORK_REF)"
  git clone --quiet --depth 1 --branch "$FORK_REF" "$FORK_URL" "$WORK_DIR/claude-mem"
  cd "$WORK_DIR/claude-mem"
  local revision
  revision="$(git rev-parse --short HEAD)"

  say "Building $revision (this can take a few minutes)"
  # Not `npm ci`: the repository has no root lockfile.
  npm install --ignore-scripts --no-audit --no-fund </dev/null
  npm run build </dev/null

  say "Running: claude-mem $*"
  run_installer "$@"
  cd /

  # Again, for the files a first install has just created.
  turn_off_upstream_updates
  say "Installed claude-mem from $FORK_URL ($FORK_REF, $revision)"
  echo "Run this script again to update. 'npx claude-mem update' would install the upstream build."
}

# On the last line, so a download that stops halfway runs nothing.
main "$@"
