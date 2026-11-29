#!/usr/bin/env bash
set -euo pipefail

# Aexus Code native macOS bundle packaging & installation script.
# Enforces AGENTS.md rules:
# - Only ONE retained app bundle: /Applications/Aexus Code.app
# - Force-kills running old Aexus Code process before atomic replacement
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
    echo "[aexus-install] Building release binaries (aexus-app, aexus-cli)..."
    cargo build --release -p aexus-app -p aexus-cli
fi

GUI_BIN="${REPO_ROOT}/target/release/aexus-code-gui"
CLI_BIN="${REPO_ROOT}/target/release/aexus-code"
ICON_SRC="${REPO_ROOT}/assets/AexusCode.icns"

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
    <key>NSHighResolutionCapable</key>
    <true/>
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

echo "[aexus-install] Stopping any running ${APP_NAME} instance..."
pkill -9 -f "/Applications/Aexus Code.app" || true

echo "[aexus-install] Atomically installing to ${TARGET_APP}..."
TARGET_TMP="/Applications/.${APP_NAME}.app.installing.$$"
rm -rf "${TARGET_TMP}"
mv "${STAGED_APP}" "${TARGET_TMP}"
rm -rf "${TARGET_APP}"
mv "${TARGET_TMP}" "${TARGET_APP}"

echo "[aexus-install] Ad-hoc signing ${TARGET_APP}..."
codesign --force --deep --sign - "${TARGET_APP}"
codesign --verify --deep --strict "${TARGET_APP}"

CLI_TARGET="${TARGET_APP}/Contents/MacOS/aexus-code"
if [[ -d "/usr/local/bin" && -w "/usr/local/bin" ]]; then
    ln -sf "${CLI_TARGET}" "/usr/local/bin/aexus-code"
    echo "[aexus-install] Linked CLI at /usr/local/bin/aexus-code -> ${CLI_TARGET}"
else
    mkdir -p "${HOME}/.local/bin"
    ln -sf "${CLI_TARGET}" "${HOME}/.local/bin/aexus-code"
    echo "[aexus-install] Linked CLI at ${HOME}/.local/bin/aexus-code -> ${CLI_TARGET}"
fi

# Remove any duplicate Aexus Code.app copies in repo build/out/tmp directories.
for dir in "${REPO_ROOT}/build" "${REPO_ROOT}/out" "${REPO_ROOT}/dist" "${REPO_ROOT}/tmp" "${REPO_ROOT}/target"; do
    if [[ -d "${dir}" ]]; then
        find "${dir}" -maxdepth 4 -type d -name "${APP_NAME}.app" -exec rm -rf {} + 2>/dev/null || true
    fi
done

echo "[aexus-install] Installed ${TARGET_APP} cleanly (background, no GUI launched)."
