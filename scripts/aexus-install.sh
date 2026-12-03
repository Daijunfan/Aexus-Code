#!/usr/bin/env bash
set -euo pipefail

# Aexus Code native macOS bundle packaging & installation script.
# Enforces AGENTS.md rules:
# - Only ONE retained app bundle: /Applications/Aexus Code.app
# - Stops only the running old Aexus Code GUI process before atomic replacement
# - Never opens the GUI window during installation
# - Cleans staging and any duplicate Aexus Code.app copies in build/out/tmp dirs

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="Aexus Code"
TARGET_APP="/Applications/${APP_NAME}.app"
SKIP_BUILD=0

for arg in "$@"; do
    case "$arg" in
        --skip-build)
            SKIP_BUILD=1
            ;;
        -h|--help)
            echo "Usage: $0 [--skip-build]"
            exit 0
            ;;
        *)
            echo "Unknown argument: $arg" >&2
            exit 1
            ;;
    esac
done

cd "${REPO_ROOT}"

if [[ "${SKIP_BUILD}" -eq 0 ]]; then
    echo "[aexus-install] Building dist binaries (aexus-app, aexus-cli)..."
    cargo build --profile dist -p aexus-app -p aexus-cli
fi

GUI_BIN="${REPO_ROOT}/target/dist/aexus-code-gui"
CLI_BIN="${REPO_ROOT}/target/dist/aexus-code"
ICON_SRC="${REPO_ROOT}/assets/AexusCode.icns"
EXTHOST_SRC="${REPO_ROOT}/assets/exthost"

if [[ ! -x "${GUI_BIN}" ]]; then
    echo "[aexus-install] Missing GUI binary: ${GUI_BIN}" >&2
    exit 1
fi
if [[ ! -x "${CLI_BIN}" ]]; then
    echo "[aexus-install] Missing CLI binary: ${CLI_BIN}" >&2
    exit 1
fi
if [[ ! -f "${ICON_SRC}" ]]; then
    echo "[aexus-install] Missing icon asset: ${ICON_SRC}" >&2
    exit 1
fi
if [[ ! -f "${EXTHOST_SRC}/main.js" ]]; then
    echo "[aexus-install] Missing exthost runtime: ${EXTHOST_SRC}/main.js" >&2
    exit 1
fi

STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aexus-code-stage.XXXXXX")"
cleanup() {
    rm -rf "${STAGING_DIR}"
}
trap cleanup EXIT

STAGED_APP="${STAGING_DIR}/${APP_NAME}.app"
mkdir -p "${STAGED_APP}/Contents/MacOS" "${STAGED_APP}/Contents/Resources"

cp -p "${GUI_BIN}" "${STAGED_APP}/Contents/MacOS/aexus-code-gui"
cp -p "${CLI_BIN}" "${STAGED_APP}/Contents/MacOS/aexus-code"
chmod +x "${STAGED_APP}/Contents/MacOS/aexus-code-gui" "${STAGED_APP}/Contents/MacOS/aexus-code"
cp -p "${ICON_SRC}" "${STAGED_APP}/Contents/Resources/AexusCode.icns"
cp -R "${EXTHOST_SRC}" "${STAGED_APP}/Contents/Resources/exthost"

cat > "${STAGED_APP}/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key>
    <string>Aexus Code</string>
    <key>CFBundleDisplayName</key>
    <string>Aexus Code</string>
    <key>CFBundleIdentifier</key>
    <string>com.aexus.code</string>
    <key>CFBundleExecutable</key>
    <string>aexus-code-gui</string>
    <key>CFBundleIconFile</key>
    <string>AexusCode</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>2.0.0</string>
    <key>CFBundleVersion</key>
    <string>200</string>
    <key>LSMinimumSystemVersion</key>
    <string>13.0</string>
    <key>LSApplicationCategoryType</key>
    <string>public.app-category.developer-tools</string>
    <key>NSPrincipalClass</key>
    <string>NSApplication</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSSupportsAutomaticGraphicsSwitching</key>
    <true/>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSAllowsLocalNetworking</key>
        <true/>
        <key>NSAllowsArbitraryLoadsInWebContent</key>
        <true/>
        <key>NSAllowsArbitraryLoads</key>
        <true/>
    </dict>
    <key>CFBundleDocumentTypes</key>
    <array>
        <dict>
            <key>CFBundleTypeName</key>
            <string>Source Code or Folder</string>
            <key>CFBundleTypeRole</key>
            <string>Editor</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>public.data</string>
                <string>public.content</string>
                <string>public.source-code</string>
                <string>public.plain-text</string>
                <string>public.folder</string>
                <string>public.directory</string>
            </array>
        </dict>
    </array>
    <key>CFBundleURLTypes</key>
    <array>
        <dict>
            <key>CFBundleURLName</key>
            <string>com.aexus.code.url</string>
            <key>CFBundleURLSchemes</key>
            <array>
                <string>aexus-code</string>
            </array>
        </dict>
    </array>
</dict>
</plist>
EOF

echo "[aexus-install] Signing and validating staged application..."
codesign --force --deep --sign - "${STAGED_APP}"
codesign --verify --deep --strict "${STAGED_APP}"
"${STAGED_APP}/Contents/MacOS/aexus-code" --help >/dev/null

# Stage on the destination filesystem. macOS renamex_np(RENAME_SWAP) atomically
# exchanges nonempty application directories, unlike rm -rf followed by mv.
# The currently installed app is never removed if staging/signing/swap fails.
command -v python3 >/dev/null || { echo "[aexus-install] python3 is required for atomic replacement" >&2; exit 1; }
TARGET_TMP="/Applications/.${APP_NAME}.app.installing.$$"
if [[ -e "${TARGET_TMP}" || -L "${TARGET_TMP}" ]]; then
    echo "[aexus-install] Unexpected staging path exists: ${TARGET_TMP}" >&2
    exit 1
fi
mv "${STAGED_APP}" "${TARGET_TMP}"

swap_app() {
    python3 - "$1" "$2" <<'PY'
import ctypes
import os
import sys
source, destination = map(os.fsencode, sys.argv[1:])
if not os.path.lexists(destination):
    os.rename(source, destination)
else:
    lib = ctypes.CDLL(None, use_errno=True)
    rename = lib.renamex_np
    rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(source, destination, 0x00000002) != 0:  # RENAME_SWAP
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
PY
}

echo "[aexus-install] Stopping any running ${APP_NAME} instance..."
GUI_PATTERN='^/Applications/Aexus Code\.app/Contents/MacOS/aexus-code-gui([[:space:]]|$)'
pkill -TERM -f "${GUI_PATTERN}" || true
for _ in {1..50}; do
    if ! pgrep -f "${GUI_PATTERN}" >/dev/null; then
        break
    fi
    sleep 0.2
done
if pgrep -f "${GUI_PATTERN}" >/dev/null; then
    echo "[aexus-install] Old GUI did not exit; refusing to replace an active application" >&2
    rm -rf "${TARGET_TMP}"
    exit 1
fi

echo "[aexus-install] Atomically installing to ${TARGET_APP}..."
if ! swap_app "${TARGET_TMP}" "${TARGET_APP}"; then
    rm -rf "${TARGET_TMP}"
    exit 1
fi
if ! codesign --verify --deep --strict "${TARGET_APP}" || ! "${TARGET_APP}/Contents/MacOS/aexus-code" --help >/dev/null; then
    # Restore the old bundle on a post-swap failure, if one existed.
    if [[ -e "${TARGET_TMP}" || -L "${TARGET_TMP}" ]]; then
        swap_app "${TARGET_TMP}" "${TARGET_APP}"
        rm -rf "${TARGET_TMP}"
    else
        rm -rf "${TARGET_APP}"
    fi
    echo "[aexus-install] Installed application validation failed" >&2
    exit 1
fi
# The displaced old bundle is removed immediately after successful verification.
rm -rf "${TARGET_TMP}"

CLI_TARGET="${TARGET_APP}/Contents/MacOS/aexus-code"
mkdir -p "${HOME}/.local/bin"
ln -sf "${CLI_TARGET}" "${HOME}/.local/bin/aexus-code"
echo "[aexus-install] Linked CLI at ${HOME}/.local/bin/aexus-code -> ${CLI_TARGET}"
if [[ -d "/usr/local/bin" && -w "/usr/local/bin" ]]; then
    ln -sf "${CLI_TARGET}" "/usr/local/bin/aexus-code"
    echo "[aexus-install] Linked CLI at /usr/local/bin/aexus-code -> ${CLI_TARGET}"
fi

# Remove any duplicate Aexus Code.app copies in repo build/out/tmp or interrupted staging directories,
# and clean stale release/dist/tmp build outputs (never touching source code, user settings, or extensions).
for dir in "${REPO_ROOT}/build" "${REPO_ROOT}/out" "${REPO_ROOT}/dist" "${REPO_ROOT}/tmp" "${REPO_ROOT}/target"; do
    if [[ -d "${dir}" ]]; then
        find "${dir}" -maxdepth 4 -type d -name "${APP_NAME}.app" -exec rm -rf {} + 2>/dev/null || true
    fi
done
rm -rf "${REPO_ROOT}/target/release" "${REPO_ROOT}/target/dist" "${REPO_ROOT}/target/tmp"
find "${TMPDIR:-/tmp}" -maxdepth 1 -type d -name 'aexus-code-stage.*' ! -path "${STAGING_DIR}" -exec rm -rf {} + 2>/dev/null || true
find "/Applications" -maxdepth 1 -type d \( -name "${APP_NAME} *.app" -o -name ".${APP_NAME}.app.installing.*" \) ! -path "${TARGET_APP}" -exec rm -rf {} + 2>/dev/null || true

echo "[aexus-install] Installed ${TARGET_APP} cleanly (background, no GUI launched)."
