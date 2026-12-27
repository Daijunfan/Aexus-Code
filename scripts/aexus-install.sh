#!/usr/bin/env bash
# Copyright (c) Aexus Code contributors. All rights reserved.
# Licensed under the MIT License. See LICENSE.txt in the project root for license information.
set -euo pipefail
cd "$(dirname "$0")/.."

UPDATE_ARGS=()
for arg in "$@"; do
	case "$arg" in
		--allow-interrupt)
			UPDATE_ARGS+=("--allow-interrupt")
			;;
		*)
			echo "Error: Unknown argument '$arg'. Usage: $0 [--allow-interrupt]" >&2
			exit 1
			;;
	esac
done

ARCH_RAW="${AEXUS_ARCH:-$(uname -m)}"
case "$ARCH_RAW" in
	arm64|aarch64) ARCH="arm64" ;;
	x86_64|x64|amd64) ARCH="x64" ;;
	*)
		echo "Error: Unsupported macOS architecture '$ARCH_RAW'. Set AEXUS_ARCH=arm64 or AEXUS_ARCH=x64." >&2
		exit 1
		;;
esac

verify_ide_bin_dir() {
	local bin_dir="$1"
	local stage_label="$2"
	if [ ! -x "$bin_dir/code" ]; then
		echo "Error [$stage_label]: missing IDE CLI '$bin_dir/code'." >&2
		exit 1
	fi
}

build_dir="$PWD/../VSCode-darwin-${ARCH}"
source_app="$build_dir/Aexus Code.app"
target_app="/Applications/Aexus Code.app"

if [ ! -x "$source_app/Contents/MacOS/Aexus Code" ]; then
	echo "Error: Packaged app not found at '$source_app'." >&2
	echo "Run './scripts/aexus-env.sh pnpm run gulp vscode-darwin-${ARCH}' first." >&2
	exit 1
fi

# Validate before preparing an update.
verify_ide_bin_dir "$source_app/Contents/Resources/app/bin" "source pre-flight"

bot_root="$source_app/Contents/Resources/app/resources/aexus-bot"
for file in out/main/daemon.js out/renderer/index.html; do
	if [ ! -s "$bot_root/$file" ]; then
		echo "Error [source pre-flight]: missing Aexus Bot artifact '$bot_root/$file'." >&2
		exit 1
	fi
done
ELECTRON_RUN_AS_NODE=1 "$source_app/Contents/MacOS/Aexus Code" -e '
	for (const name of ["node-pty", "@napi-rs/canvas"]) {
		require(process.argv[1] + "/node_modules/" + name);
	}
' "$bot_root"

keychain_helper="$HOME/.local/share/aexus-code/keychain-access"
keychain_node="$HOME/.local/share/aexus-code/keychain-storage.node"
if [ -x "$keychain_helper" ] && [ -f "$keychain_node" ]; then
	codesign --verify --strict "$keychain_helper"
else
	echo "Info: Optional local keychain helper not found at '$keychain_helper'; skipping Keychain ACL pre-authorization."
fi

icon_bundle="$PWD/resources/darwin/Aexus Code.icon"
if [ -d "$icon_bundle" ] && command -v xcrun >/dev/null 2>&1 && xcrun --find actool >/dev/null 2>&1; then
	icon_tmp="$(mktemp -d "${TMPDIR:-/tmp}/aexus-actool.XXXXXX")"
	if xcrun actool "$icon_bundle" \
		--compile "$icon_tmp" \
		--output-format human-readable-text \
		--errors \
		--output-partial-info-plist "$icon_tmp/partial.plist" \
		--app-icon "Aexus Code" \
		--include-all-app-icons \
		--enable-on-demand-resources NO \
		--development-region en \
		--target-device mac \
		--minimum-deployment-target 13.0 \
		--platform macosx >/dev/null; then
		if [ -f "$icon_tmp/Assets.car" ]; then
			cp -f "$icon_tmp/Assets.car" "$source_app/Contents/Resources/Assets.car"
		fi
	fi
	rm -rf "$icon_tmp"
fi

signing_config="$HOME/.config/aexus-code/signing.json"
if [ -f "$signing_config" ] && [ -f "$PWD/scripts/aexus-sign.mts" ]; then
	echo "Signing '$source_app' using local signing config ($signing_config)..."
	./scripts/aexus-env.sh node scripts/aexus-sign.mts "$source_app"
else
	echo "Info: No local signing config at '$signing_config'; applying ad-hoc macOS signature."
	codesign --force --deep --sign - "$source_app"
fi

python3 scripts/macos/update.py "$source_app" ${UPDATE_ARGS[@]+"${UPDATE_ARGS[@]}"}

lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
for duplicate_app in "$source_app" "$PWD/.build/electron/Aexus Code.app"; do
	if [ -d "$duplicate_app" ]; then
		"$lsregister" -u "$duplicate_app" >/dev/null 2>&1 || true
		rm -rf "$duplicate_app"
	fi
done
rmdir "$build_dir" 2>/dev/null || true
mkdir -p "$HOME/.local/bin"
ln -sfn "$target_app/Contents/Resources/app/bin/code" "$HOME/.local/bin/aexus-code"
echo "Installer finished ($ARCH): $target_app"
