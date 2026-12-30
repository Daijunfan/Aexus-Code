#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat <<'EOF'
Usage: scripts/aexus-sync-remote-server.sh <ssh-host> [--version <ver>] [--bundle-dir <dir>] [--side-by-side | --in-place]

Atomically syncs a built `out-vscode-reh-web-min` bundle and matching `product.json`
to `<ssh-host>:~/.aexus-code-server/bin/<ver>/`.

Modes:
  --side-by-side  Install into `bin/<ver>-commits/<commit12>/` (symlinking `node`,
                  `node_modules`, `extensions`, `package.json` from `bin/<ver>/`),
                  atomically switch `bin/<ver>/current-commit`, and NEVER kill any
                  running `inline-<ver>` daemon (zero-interruption).
  --in-place      Overwrite `bin/<ver>/out/` in place and restart `inline-<ver>`.
  (default: auto) Automatically uses `--side-by-side` whenever an existing
                  `inline-<ver>` daemon is running; otherwise `--in-place`.
EOF
}

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_HOST=""
VERSION=""
BUNDLE_DIR="$REPO_ROOT/out-vscode-reh-web-min"
SYNC_MODE="auto"

while [[ $# -gt 0 ]]; do
	case "$1" in
		-h|--help)
			usage
			exit 0
			;;
		--version)
			[[ $# -ge 2 ]] || { echo "Error: --version requires a value" >&2; exit 2; }
			VERSION="$2"
			shift 2
			;;
		--bundle-dir)
			[[ $# -ge 2 ]] || { echo "Error: --bundle-dir requires a value" >&2; exit 2; }
			BUNDLE_DIR="$2"
			shift 2
			;;
		--side-by-side)
			SYNC_MODE="side-by-side"
			shift
			;;
		--in-place)
			SYNC_MODE="in-place"
			shift
			;;
		-*)
			echo "Error: unknown option: $1" >&2
			usage >&2
			exit 2
			;;
		*)
			if [[ -z "$SSH_HOST" ]]; then
				SSH_HOST="$1"
				shift
			else
				echo "Error: unexpected positional argument: $1" >&2
				usage >&2
				exit 2
			fi
			;;
	esac
done

if [[ -z "$SSH_HOST" ]]; then
	echo "Error: <ssh-host> is required" >&2
	usage >&2
	exit 2
fi

if [[ ! -d "$BUNDLE_DIR" ]]; then
	echo "Error: bundle directory not found: $BUNDLE_DIR" >&2
	exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aexus-sync-remote.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

# Verify server-main.js and workbench.js share the exact same 40-char commit and build matching product.json.
node - "$REPO_ROOT" "$BUNDLE_DIR" "$VERSION" "$TMP_DIR/product.json" "$TMP_DIR/meta.tsv" <<'NODE'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [repoRoot, bundleDir, versionArg, outProductPath, outMetaPath] = process.argv.slice(2);
const serverMain = path.join(bundleDir, 'server-main.js');
const workbenchJs = path.join(bundleDir, 'vs', 'code', 'browser', 'workbench', 'workbench.js');

for (const file of [serverMain, workbenchJs]) {
	if (!fs.existsSync(file)) {
		console.error(`Error: required bundle file missing: ${file}`);
		process.exit(1);
	}
}

function extractCommit(file) {
	const text = fs.readFileSync(file, 'utf8');
	const commits = new Set();
	const re = /commit\s*:\s*["']([0-9a-f]{40})["']|"commit"\s*:\s*"([0-9a-f]{40})"/g;
	let match;
	while ((match = re.exec(text)) !== null) {
		commits.add(match[1] || match[2]);
	}
	if (commits.size !== 1) {
		console.error(`Error: expected exactly 1 40-char commit in ${file}, found ${commits.size}: ${[...commits].join(', ')}`);
		process.exit(1);
	}
	return [...commits][0];
}

const serverCommit = extractCommit(serverMain);
const workbenchCommit = extractCommit(workbenchJs);
if (serverCommit !== workbenchCommit) {
	console.error(`Error: commit mismatch between server-main.js (${serverCommit}) and workbench.js (${workbenchCommit})`);
	process.exit(1);
}

const repoProduct = JSON.parse(fs.readFileSync(path.join(repoRoot, 'product.json'), 'utf8'));
const repoPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const version = versionArg || repoProduct.aexusVersion;
if (!version || !/^[A-Za-z0-9._-]+$/.test(version)) {
	console.error(`Error: invalid or missing Aexus version: ${version}`);
	process.exit(1);
}

const dateFile = path.join(bundleDir, 'date');
const buildDate = fs.existsSync(dateFile) ? fs.readFileSync(dateFile, 'utf8').trim() : new Date().toISOString();

const outProduct = {
	...repoProduct,
	commit: serverCommit,
	date: buildDate,
	version: repoPkg.version,
};

const nlsKeysPath = path.join(bundleDir, 'nls.keys.json');
const nlsMessagesPath = path.join(bundleDir, 'nls.messages.json');
if (fs.existsSync(nlsKeysPath) && fs.existsSync(nlsMessagesPath)) {
	outProduct.nlsMetadataHash = crypto.createHash('sha256')
		.update(serverCommit)
		.update('\0')
		.update(fs.readFileSync(nlsKeysPath))
		.update('\0')
		.update(fs.readFileSync(nlsMessagesPath))
		.digest('hex');
}

fs.writeFileSync(outProductPath, JSON.stringify(outProduct, null, '\t') + '\n', 'utf8');
fs.writeFileSync(outMetaPath, `${version}\t${serverCommit}\n`, 'utf8');
NODE

IFS=$'\t' read -r RESOLVED_VERSION COMMIT < "$TMP_DIR/meta.tsv"
COMMIT12="${COMMIT:0:12}"

if [[ ! "$COMMIT12" =~ ^[0-9a-f]{12}$ ]]; then
	echo "Error: invalid commit prefix: $COMMIT12" >&2
	exit 1
fi

# Verify target server installation root exists and resolve auto mode (side-by-side if any daemon is live).
EFFECTIVE_MODE="$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_HOST" bash -s -- "$RESOLVED_VERSION" "$COMMIT12" "$SYNC_MODE" <<'REMOTE_PREP'
set -euo pipefail
ver="$1"
commit12="$2"
req_mode="$3"
base_root="$HOME/.aexus-code-server/bin/$ver"
if [[ ! -d "$base_root" ]]; then
	echo "Error: remote server directory not found: $base_root" >&2
	exit 1
fi
if [[ ! -x "$base_root/node" ]]; then
	echo "Error: remote server node binary not found: $base_root/node" >&2
	exit 1
fi

is_pid_live_server() {
	local pid_file="$1"
	[[ -f "$pid_file" ]] || return 1
	local pid
	pid="$(cat "$pid_file" 2>/dev/null || true)"
	[[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && ps -p "$pid" -o args= 2>/dev/null | grep -Fq "server-main.js"
}

mode="$req_mode"
if [[ "$mode" == "auto" ]]; then
	mode="in-place"
	if is_pid_live_server "$HOME/.aexus-code-server/run/inline-$ver/server.pid"; then
		mode="side-by-side"
	else
		shopt -s nullglob
		for run_dir in "$HOME/.aexus-code-server/run/inline-$ver"-*; do
			if is_pid_live_server "$run_dir/server.pid"; then
				mode="side-by-side"
				break
			fi
		done
		shopt -u nullglob
	fi
fi

if [[ "$mode" == "side-by-side" ]]; then
	commit_root="$HOME/.aexus-code-server/bin/${ver}-commits/${commit12}"
	mkdir -p "$commit_root/out"
	for item in node node_modules extensions package.json; do
		if [[ -e "$base_root/$item" || -L "$base_root/$item" ]]; then
			ln -sfn "../../$ver/$item" "$commit_root/$item"
		fi
	done
else
	mkdir -p "$base_root/out"
fi

printf '%s\n' "$mode"
REMOTE_PREP
)"

if [[ "$EFFECTIVE_MODE" != "side-by-side" && "$EFFECTIVE_MODE" != "in-place" ]]; then
	echo "Error: failed to resolve sync mode on $SSH_HOST (got: $EFFECTIVE_MODE)" >&2
	exit 1
fi

echo "[aexus-sync] host=$SSH_HOST version=$RESOLVED_VERSION commit=$COMMIT mode=$EFFECTIVE_MODE"

TMP_REMOTE_PRODUCT=".product.json.tmp.$$"

if [[ "$EFFECTIVE_MODE" == "side-by-side" ]]; then
	REMOTE_TARGET_REL=".aexus-code-server/bin/${RESOLVED_VERSION}-commits/${COMMIT12}"

	# Sync full out-vscode-reh-web-min bundle into side-by-side commit slot.
	COPYFILE_DISABLE=1 rsync -az --delete \
		--exclude='*.map' \
		--exclude='._*' \
		"$BUNDLE_DIR/" "$SSH_HOST:${REMOTE_TARGET_REL}/out/"

	# Atomically upload product.json into side-by-side commit slot.
	COPYFILE_DISABLE=1 rsync -az \
		"$TMP_DIR/product.json" "$SSH_HOST:${REMOTE_TARGET_REL}/$TMP_REMOTE_PRODUCT"

	ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_HOST" bash -s -- "$RESOLVED_VERSION" "$COMMIT12" "$TMP_REMOTE_PRODUCT" <<'REMOTE_FINISH_SBS'
set -euo pipefail
ver="$1"
commit12="$2"
tmp_product="$3"
base_root="$HOME/.aexus-code-server/bin/$ver"
commits_dir="$HOME/.aexus-code-server/bin/${ver}-commits"
commit_root="$commits_dir/$commit12"

mv -f "$commit_root/$tmp_product" "$commit_root/product.json"

tmp_cur="$base_root/.current-commit.tmp.$$"
printf '%s\n' "$commit12" > "$tmp_cur"
mv -f "$tmp_cur" "$base_root/current-commit"

pruned=0
kept_live=0
shopt -s nullglob
for dir in "$commits_dir"/*; do
	[[ -d "$dir" ]] || continue
	slug="$(basename "$dir")"
	[[ "$slug" != "$commit12" ]] || continue
	run_dir="$HOME/.aexus-code-server/run/inline-${ver}-${slug}"
	pid=""
	if [[ -f "$run_dir/server.pid" ]]; then
		pid="$(cat "$run_dir/server.pid" 2>/dev/null || true)"
	fi
	if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && ps -p "$pid" -o args= 2>/dev/null | grep -Fq "server-main.js"; then
		kept_live=$((kept_live + 1))
	else
		rm -rf "$dir"
		if [[ -d "$run_dir" ]]; then
			rm -rf "$run_dir"
		fi
		pruned=$((pruned + 1))
	fi
done
shopt -u nullglob

echo "[aexus-sync] side-by-side updated: $commit_root (current-commit=$commit12, pruned=$pruned, kept_live=$kept_live)"
REMOTE_FINISH_SBS
	exit 0
fi

# In-place mode: sync into bin/<ver>/out/, clear current-commit pointer, and restart inline-<ver>.
COPYFILE_DISABLE=1 rsync -az --delete \
	--exclude='*.map' \
	--exclude='._*' \
	"$BUNDLE_DIR/" "$SSH_HOST:.aexus-code-server/bin/$RESOLVED_VERSION/out/"

COPYFILE_DISABLE=1 rsync -az \
	"$TMP_DIR/product.json" "$SSH_HOST:.aexus-code-server/bin/$RESOLVED_VERSION/$TMP_REMOTE_PRODUCT"

ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_HOST" bash -s -- "$RESOLVED_VERSION" "$TMP_REMOTE_PRODUCT" <<'REMOTE_FINISH'
set -euo pipefail
ver="$1"
tmp_product="$2"
root="$HOME/.aexus-code-server/bin/$ver"
run="$HOME/.aexus-code-server/run/inline-$ver"

mv -f "$root/$tmp_product" "$root/product.json"
rm -f "$root/current-commit"

stopped_pid=""
if [[ -f "$run/server.pid" ]]; then
	oldpid="$(cat "$run/server.pid" 2>/dev/null || true)"
	if [[ -n "$oldpid" ]] && kill -0 "$oldpid" 2>/dev/null && ps -p "$oldpid" -o args= 2>/dev/null | grep -Fq "server-main.js"; then
		kill "$oldpid" 2>/dev/null || true
		for _ in $(seq 1 30); do
			if ! kill -0 "$oldpid" 2>/dev/null; then
				break
			fi
			sleep 0.1
		done
		if kill -0 "$oldpid" 2>/dev/null; then
			kill -9 "$oldpid" 2>/dev/null || true
		fi
		stopped_pid="$oldpid"
	fi
fi
rm -f "$run/server.sock" "$run/server.stamp" "$run/server.pid"
echo "[aexus-sync] remote updated: $root (stopped_pid=${stopped_pid:-none})"
REMOTE_FINISH
