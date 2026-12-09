import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeRemoteProjectPath, toRemoteNativePath, type IAdeCloudHostBackendService } from '../common/adeCloudHosts.js';

const execute = promisify(execFile);
const posixLiteral = (text: string) => "'" + text.replace(/'/g, "'\\''") + "'";

// Only base64 data is embedded into PowerShell source. Decode text as UTF-8 in
// the remote process. This also preserves typographic quotes in Windows paths.
function psData(text: string): string {
	return "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + Buffer.from(text, 'utf8').toString('base64') + "'))";
}

function windowsRead(repo: string, object: string): string {
	// Windows PowerShell 5.1 runs on .NET Framework, without ArgumentList.
	// object contains forward slashes only. Quote it as a single CRT argument.
	const args = 'cat-file blob "' + object.replace(/"/g, '\\"') + '"';
	const script = [
		"$ErrorActionPreference='Stop'",
		'$info=New-Object System.Diagnostics.ProcessStartInfo',
		"$info.FileName=(Get-Command git.exe -CommandType Application | Select-Object -First 1).Source",
		'$info.WorkingDirectory=' + psData(repo),
		'$info.Arguments=' + psData(args),
		'$info.UseShellExecute=$false',
		'$info.RedirectStandardOutput=$true',
		'$git=[Diagnostics.Process]::Start($info)',
		'try { $git.StandardOutput.BaseStream.CopyTo([Console]::OpenStandardOutput()); $git.WaitForExit(); exit $git.ExitCode } finally { $git.Dispose() }',
	].join('\n');
	return 'powershell -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64');
}

/** Read only the selected Git blob. Host and SSH config come from the trusted catalog. */
export async function remoteRevision(cloud: IAdeCloudHostBackendService, args: unknown, signal: AbortSignal): Promise<string> {
	const p = args as { host: string; repo: string; file: string; ref: string };
	if (!p || [p.host, p.repo, p.file, p.ref].some(s => typeof s !== 'string' || !s || s.length > 8192 || /[\x00-\x1f\x7f]/.test(s)) ||
		!/^([/]|[A-Za-z]:[\\/]|\\\\)/.test(p.repo) || /(^[\\/]|^[A-Za-z]:|(^|[\\/])\.\.?([\\/]|$))/.test(p.file) ||
		!/^[\w][\w./@{}^~+-]{0,254}$/.test(p.ref)) { throw new Error('Invalid Git revision request'); }
	const object = p.ref + ':./' + p.file.replace(/\\/g, '/');
	if (p.host === 'local') {
		const opts = {encoding:'utf8',timeout:30000,maxBuffer:16 * 1024 * 1024,windowsHide:true,signal} as const;
		// Linked worktrees can live outside folders the IDE Git extension has opened.
		const prefix = ['--literal-pathspecs', '-C', p.repo];
		const { stdout: entries } = await execute('git', [...prefix, 'ls-tree', '-z', p.ref, '--', p.file], opts);
		if (!entries.length) { return ''; }
		return (await execute('git', [...prefix, 'cat-file', 'blob', object], opts)).stdout;
	}
	const host = await cloud.getHost(p.host);
	if (!host || !/^[\w][\w.:-]*$/.test(host.alias)) { throw new Error('Unknown SSH host'); }
	const repo = toRemoteNativePath(normalizeRemoteProjectPath(p.repo, host.os), host.os);
	if (host.os === 'windows' ? !/^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/.test(repo) : !p.repo.startsWith('/')) {
		throw new Error('Expected an absolute repository path for this host');
	}
	const command = host.os === 'windows' ? windowsRead(repo, object) :
		'git -C ' + posixLiteral(repo) + ' cat-file blob ' + posixLiteral(object);
	const config = await cloud.getEffectiveSshConfigPath();
	try {
		const { stdout } = await execute('ssh', ['-F', config, '-T', '-o', 'BatchMode=yes', '--', host.alias, command],
			{ encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal });
		return stdout;
	} catch { throw new Error('Cannot read the requested Git blob on ' + host.name); }
}
