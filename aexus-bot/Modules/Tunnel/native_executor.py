"""Private transport for Codex's native execution protocol. Not a model tool."""
import sys
# Runtime imports must not change a signed application bundle.
sys.dont_write_bytecode = True
import base64
import json
from pathlib import Path
import shlex
import signal
import subprocess
import threading

sys.path.insert(0, str(Path(__file__).resolve().parent))
from transport import ssh_args, ssh_env


def build_command(config):
    directory = config["directory"]
    cli_bin = config.get("cli_bin")
    if config["os"] == "windows":
        quote = lambda value: "'" + value.replace("'", "''") + "'"
        script = (
            ("$env:PATH=" + quote(cli_bin) + "+';'+$env:PATH;" if cli_bin else "")
            + "$ErrorActionPreference='Stop';"
            + "[Console]::OutputEncoding=[Text.UTF8Encoding]::new();"
            + "$OutputEncoding=[Console]::OutputEncoding;"
            + '<# $HOME\\.local\\bin;$env:APPDATA\\npm #>$env:PATH=$env:PATH+";"+$HOME+"\\.local\\bin;"+$env:APPDATA+"\\npm";'
            + f"Set-Location -LiteralPath {quote(directory)};"
            + "codex exec-server --listen stdio; exit $LASTEXITCODE"
        )
        encoded = base64.b64encode(script.encode("utf-16le")).decode()
        return "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encoded
    setup = (
        'export PATH="$PATH:$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:'
        '$HOME/.local/node-current/bin:/opt/homebrew/bin:/usr/local/bin";'
        'if [ -f "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh" >/dev/null 1>&2;'
        ' nvm use --silent default >/dev/null 1>&2 || true; fi;'
    )
    if cli_bin:
        setup += "export PATH=" + shlex.quote(cli_bin) + ':"$PATH";'
    script = setup + f"cd {shlex.quote(directory)} || exit 98; exec codex exec-server --listen stdio"
    return shlex.join(["bash", "-c", script])


def main():
    config = json.loads(sys.stdin.readline())
    command = build_command(config)
    process = subprocess.Popen(ssh_args(config) + [command], stdin=subprocess.PIPE, env=ssh_env(config))

    def stop(*_):
        process.terminate()

    signal.signal(signal.SIGTERM, stop)

    def forward():
        try:
            for line in sys.stdin:
                process.stdin.write(line.encode())
                process.stdin.flush()
        except BrokenPipeError:
            pass
        finally:
            process.stdin.close()

    threading.Thread(target=forward, daemon=True).start()
    return process.wait()


if __name__ == "__main__":
    sys.exit(main())
