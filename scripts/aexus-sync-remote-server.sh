#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat <<'EOF'
Usage: scripts/aexus-sync-remote-server.sh <ssh-host> [--version <ver>] [--bundle-dir <dir>] [--side-by-side | --in-place]

Atomically syncs a built `out-vscode-reh-web-min` bundle and matching `product.json`
to `<ssh-host>:~/.aexus-code-server/bin/<ver>/`.

Modes:
  --side-by-side  Stage into an immutable slot `bin/<ver>-commits/<commit12>-<hash8>/`
                  (symlinking `node`, `node_modules`, `extensions`, `package.json` from
                  `bin/<ver>/`), verify commit/files, atomically promote & flip
                  `bin/<ver>/current-commit`, and NEVER kill any running `inline-<ver>`
                  daemon (zero-interruption).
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

const outProductJson = JSON.stringify(outProduct, null, '\t') + '\n';
const bundleFiles = [];
function collectBundleFiles(dir, relPrefix) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const name = entry.name;
		if (name.startsWith('._')) {
			continue;
		}
		const fullPath = path.join(dir, name);
		const relPath = relPrefix ? `${relPrefix}/${name}` : name;
		if (entry.isDirectory()) {
			collectBundleFiles(fullPath, relPath);
		} else if (entry.isFile() && !name.endsWith('.map')) {
			bundleFiles.push({ relPath, fullPath });
		}
	}
}
collectBundleFiles(bundleDir, '');
bundleFiles.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

const bundleHasher = crypto.createHash('sha256');
for (const file of bundleFiles) {
	bundleHasher.update(file.relPath, 'utf8');
	bundleHasher.update('\0');
	bundleHasher.update(fs.readFileSync(file.fullPath));
	bundleHasher.update('\0');
}
bundleHasher.update('product.json\0', 'utf8');
bundleHasher.update(outProductJson, 'utf8');
const bundleHash8 = bundleHasher.digest('hex').slice(0, 8);
const slot = `${serverCommit.slice(0, 12)}-${bundleHash8}`;

fs.writeFileSync(outProductPath, outProductJson, 'utf8');
fs.writeFileSync(outMetaPath, `${version}\t${serverCommit}\t${slot}\n`, 'utf8');
NODE

IFS=$'\t' read -r RESOLVED_VERSION COMMIT SLOT < "$TMP_DIR/meta.tsv"

if [[ ! "$SLOT" =~ ^[0-9a-f]{12}-[0-9a-f]{8}$ ]]; then
	echo "Error: invalid immutable slot id: $SLOT" >&2
	exit 1
fi

STAGING_ID="$$-${RANDOM:-0}"
STAGING_NAME=".staging-${SLOT}-${STAGING_ID}"

# Verify target server installation root exists and resolve auto mode (side-by-side if any daemon is live).
EFFECTIVE_ACTION="$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_HOST" bash -s -- "$RESOLVED_VERSION" "$COMMIT" "$SLOT" "$STAGING_NAME" "$SYNC_MODE" <<'REMOTE_PREP'
set -euo pipefail
ver="$1"
commit="$2"
slot="$3"
staging_name="$4"
req_mode="$5"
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
	commits_dir="$HOME/.aexus-code-server/bin/${ver}-commits"
	slot_root="$commits_dir/$slot"
	mkdir -p "$commits_dir"
	if [[ -d "$slot_root" && -x "$slot_root/node" && -f "$slot_root/out/server-main.js" && -f "$slot_root/out/vs/code/browser/workbench/workbench.js" && -f "$slot_root/product.json" ]] && grep -Fq "\"commit\": \"$commit\"" "$slot_root/product.json"; then
		printf 'side-by-side-reuse\n'
	else
		staging_root="$commits_dir/$staging_name"
		rm -rf "$staging_root"
		mkdir -p "$staging_root/out"
		for item in node node_modules extensions package.json; do
			if [[ -e "$base_root/$item" || -L "$base_root/$item" ]]; then
				ln -sfn "../../$ver/$item" "$staging_root/$item"
			fi
		done
		printf 'side-by-side-stage\n'
	fi
else
	mkdir -p "$base_root/out"
	printf 'in-place\n'
fi
REMOTE_PREP
)"

if [[ "$EFFECTIVE_ACTION" != "side-by-side-stage" && "$EFFECTIVE_ACTION" != "side-by-side-reuse" && "$EFFECTIVE_ACTION" != "in-place" ]]; then
	echo "Error: failed to resolve sync mode on $SSH_HOST (got: $EFFECTIVE_ACTION)" >&2
	exit 1
fi

echo "[aexus-sync] host=$SSH_HOST version=$RESOLVED_VERSION commit=$COMMIT slot=$SLOT action=$EFFECTIVE_ACTION"

TMP_REMOTE_PRODUCT=".product.json.tmp.$$"

if [[ "$EFFECTIVE_ACTION" == "side-by-side-stage" || "$EFFECTIVE_ACTION" == "side-by-side-reuse" ]]; then
	if [[ "$EFFECTIVE_ACTION" == "side-by-side-stage" ]]; then
		REMOTE_STAGING_REL=".aexus-code-server/bin/${RESOLVED_VERSION}-commits/${STAGING_NAME}"

		# Sync full out-vscode-reh-web-min bundle into isolated staging directory (never mutating any live slot).
		COPYFILE_DISABLE=1 rsync -az --delete \
			--exclude='*.map' \
			--exclude='._*' \
			"$BUNDLE_DIR/" "$SSH_HOST:${REMOTE_STAGING_REL}/out/"

		# Upload product.json into staging directory.
		COPYFILE_DISABLE=1 rsync -az \
			"$TMP_DIR/product.json" "$SSH_HOST:${REMOTE_STAGING_REL}/product.json"
	fi

	ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_HOST" bash -s -- "$RESOLVED_VERSION" "$COMMIT" "$SLOT" "$STAGING_NAME" "$EFFECTIVE_ACTION" <<'REMOTE_FINISH_SBS'
set -euo pipefail
ver="$1"
commit="$2"
slot="$3"
staging_name="$4"
action="$5"
base_root="$HOME/.aexus-code-server/bin/$ver"
commits_dir="$HOME/.aexus-code-server/bin/${ver}-commits"
slot_root="$commits_dir/$slot"
staging_root="$commits_dir/$staging_name"

is_pid_live_server() {
	local pid_file="$1"
	[[ -f "$pid_file" ]] || return 1
	local pid
	pid="$(cat "$pid_file" 2>/dev/null || true)"
	[[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && ps -p "$pid" -o args= 2>/dev/null | grep -Fq "server-main.js"
}

verify_slot_dir() {
	local dir="$1"
	[[ -x "$dir/node" ]] || { echo "Error: missing node in $dir" >&2; return 1; }
	[[ -f "$dir/out/server-main.js" ]] || { echo "Error: missing out/server-main.js in $dir" >&2; return 1; }
	[[ -f "$dir/out/vs/code/browser/workbench/workbench.js" ]] || { echo "Error: missing workbench.js in $dir" >&2; return 1; }
	[[ -f "$dir/product.json" ]] || { echo "Error: missing product.json in $dir" >&2; return 1; }
	grep -Fq "\"commit\": \"$commit\"" "$dir/product.json" || { echo "Error: product.json commit mismatch in $dir" >&2; return 1; }
	grep -Fq "$commit" "$dir/out/server-main.js" || { echo "Error: server-main.js commit mismatch in $dir" >&2; return 1; }
	grep -Fq "$commit" "$dir/out/vs/code/browser/workbench/workbench.js" || { echo "Error: workbench.js commit mismatch in $dir" >&2; return 1; }
}

if [[ "$action" == "side-by-side-stage" ]]; then
	if ! verify_slot_dir "$staging_root"; then
		rm -rf "$staging_root"
		exit 1
	fi
	if [[ -d "$slot_root" ]] && verify_slot_dir "$slot_root" 2>/dev/null; then
		# Identical immutable slot already present intact; never mutate it.
		rm -rf "$staging_root"
	else
		if [[ -d "$slot_root" ]]; then
			slot_live=0
			shopt -s nullglob
			for run_dir in "$HOME/.aexus-code-server/run/inline-${ver}-${slot}" "$HOME/.aexus-code-server/run/inline-${ver}-${slot}"-[sr][0-9]*; do
				if [[ -d "$run_dir" ]] && is_pid_live_server "$run_dir/server.pid"; then
					slot_live=1
					break
				fi
			done
			shopt -u nullglob
			if [[ "$slot_live" -eq 1 ]]; then
				rm -rf "$staging_root"
				echo "Error: existing slot $slot_root failed validation while a live server-main.js daemon is still running; refusing to mutate live slot" >&2
				exit 1
			fi
			rm -rf "$slot_root"
		fi
		mv "$staging_root" "$slot_root"
	fi
else
	verify_slot_dir "$slot_root"
fi

tmp_cur="$base_root/.current-commit.tmp.$$"
printf '%s\n' "$slot" > "$tmp_cur"
mv -f "$tmp_cur" "$base_root/current-commit"

pruned=0
kept_live=0
active_run_prefix="inline-${ver}-${slot}"
shopt -s nullglob
for dir in "$commits_dir"/*; do
	[[ -d "$dir" ]] || continue
	slug="$(basename "$dir")"
	[[ "$slug" != "$slot" ]] || continue
	has_live=0
	for run_dir in "$HOME/.aexus-code-server/run/inline-${ver}-${slug}" "$HOME/.aexus-code-server/run/inline-${ver}-${slug}"-[sr][0-9]*; do
		[[ -d "$run_dir" ]] || continue
		run_base="$(basename "$run_dir")"
		if [[ "$run_base" == "$active_run_prefix" || "$run_base" == "${active_run_prefix}-"* ]]; then
			continue
		fi
		if is_pid_live_server "$run_dir/server.pid"; then
			has_live=1
			break
		fi
	done
	if [[ "$has_live" -eq 1 ]]; then
		kept_live=$((kept_live + 1))
	else
		rm -rf "$dir"
		for run_dir in "$HOME/.aexus-code-server/run/inline-${ver}-${slug}" "$HOME/.aexus-code-server/run/inline-${ver}-${slug}"-[sr][0-9]*; do
			[[ -d "$run_dir" ]] || continue
			run_base="$(basename "$run_dir")"
			if [[ "$run_base" == "$active_run_prefix" || "$run_base" == "${active_run_prefix}-"* ]]; then
				continue
			fi
			rm -rf "$run_dir"
		done
		pruned=$((pruned + 1))
	fi
done
shopt -u nullglob

echo "[aexus-sync] side-by-side updated: $slot_root (current-commit=$slot, action=$action, pruned=$pruned, kept_live=$kept_live)"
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
