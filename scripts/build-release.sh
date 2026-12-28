#!/bin/sh
set -eu

target=x86_64-pc-windows-gnu
INTEGRATOR_TARGET="$target" pnpm package:integrator-runtime

if [ "${1:-}" = "--local" ]; then
  # Keep test installers separate from releases and their updater signatures.
  exec pnpm tauri build --target "$target" --config '{"productName":"mintcat-local","bundle":{"createUpdaterArtifacts":false}}'
fi

if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  key_file="${TAURI_SIGNING_PRIVATE_KEY_PATH:-${TAURI_KEY_FILE:-$HOME/.tauri/mintcat.key}}"
  if [ ! -r "$key_file" ]; then
    echo "Updater signing key not found. Set TAURI_KEY_FILE or use pnpm package --local for a test installer." >&2
    exit 1
  fi
  export TAURI_SIGNING_PRIVATE_KEY="$key_file"
fi
exec pnpm tauri build --target "$target"
