/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as http from 'http';
import * as net from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from '../../../base/common/path.js';
import { randomBytes } from 'crypto';
import { ChildProcess, spawn } from 'child_process';
import { app, BrowserWindow, globalShortcut, nativeTheme, screen } from 'electron';
import { RunOnceScheduler } from '../../../base/common/async.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { ILogService } from '../../log/common/log.js';
import { IWindowsMainService, OpenContext } from '../../windows/electron-main/windows.js';
import { IEnvironmentMainService } from '../../environment/electron-main/environmentMainService.js';

type SecretaryEngineId = 'claude' | 'codex' | 'antigravity';

interface IPopupMessage {
	readonly id: string;
	readonly role: 'user' | 'assistant';
	text: string;
	thinking?: string;
	engine: SecretaryEngineId;
	readonly createdAt: number;
	error?: string;
}

interface IPopupPersistedState {
	engine: SecretaryEngineId;
	sessionIds: Partial<Record<SecretaryEngineId, string>>;
	messages: IPopupMessage[];
}

const STATE_DIR = path.join(os.homedir(), '.local', 'state', 'aexus-code');
const SOCKET_PATH = path.join(STATE_DIR, 'secretary-hotkey.sock');
const HISTORY_PATH = path.join(STATE_DIR, 'secretary-popup-state.json');
const SECRETARY_CWD = path.join(os.homedir(), '.aexus-code', 'secretary');

function buildAugmentedPath(): string {
	const home = os.homedir();
	const extras = [
		path.join(home, '.local', 'bin'),
		path.join(home, '.local', 'node-current', 'bin'),
		path.join(home, '.npm-global', 'bin'),
		path.join(home, '.claude', 'local'),
		path.join(home, '.gemini', 'bin'),
		'/opt/homebrew/bin',
		'/usr/local/bin',
		'/usr/bin',
		'/bin',
	];
	const current = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
	const merged: string[] = [];
	for (const p of [...extras, ...current]) {
		if (p && !merged.includes(p)) {
			merged.push(p);
		}
	}
	return merged.join(path.delimiter);
}

async function resolveExecutable(candidates: readonly string[]): Promise<string | undefined> {
	const pathDirs = buildAugmentedPath().split(path.delimiter);
	for (const name of candidates) {
		if (path.isAbsolute(name)) {
			try {
				await fs.promises.access(name, fs.constants.X_OK);
				return name;
			} catch { /* continue */ }
			continue;
		}
		for (const dir of pathDirs) {
			const full = path.join(dir, name);
			try {
				await fs.promises.access(full, fs.constants.X_OK);
				return full;
			} catch { /* continue */ }
		}
	}
	return undefined;
}

const HIDDEN_POPUP_DESTROY_DELAY_MS = 3 * 60 * 1000;

export class SecretaryQuickWindowMainService extends Disposable {
	private popupWindow: BrowserWindow | undefined;
	private readonly hiddenDestroyTimer = this._register(new RunOnceScheduler(() => this.destroyHiddenPopupWindow(), HIDDEN_POPUP_DESTROY_DELAY_MS));
	private httpServer: http.Server | undefined;
	private httpPort = 0;
	private readonly authToken = randomBytes(24).toString('hex');
	private socketServer: net.Server | undefined;
	private registeredGlobalShortcut = false;
	private state: IPopupPersistedState;
	private activeChild: ChildProcess | undefined;
	private activeStreamId: string | undefined;
	private readonly sseClients = new Set<http.ServerResponse>();

	constructor(
		private readonly windowsMainService: IWindowsMainService,
		private readonly environmentMainService: IEnvironmentMainService,
		private readonly logService: ILogService,
	) {
		super();
		this.state = { engine: 'claude', sessionIds: {}, messages: [] };
		void this.loadState();
		void this.startSocketServer();
		this.tryRegisterGlobalShortcut();
		const onThemeChange = () => this.broadcastEvent('theme', { dark: nativeTheme.shouldUseDarkColors });
		nativeTheme.on('updated', onThemeChange);
		this._register({ dispose: () => nativeTheme.off('updated', onThemeChange) });
	}

	private async loadState(): Promise<void> {
		try {
			const raw = await fs.promises.readFile(HISTORY_PATH, 'utf8');
			const parsed = JSON.parse(raw) as Partial<IPopupPersistedState>;
			const engine: SecretaryEngineId = parsed.engine === 'codex' || parsed.engine === 'antigravity' ? parsed.engine : 'claude';
			if (this.state.messages.length === 0) {
				this.state = {
					engine,
					sessionIds: parsed.sessionIds && typeof parsed.sessionIds === 'object' ? parsed.sessionIds : {},
					messages: Array.isArray(parsed.messages) ? parsed.messages.slice(-40) : [],
				};
			}
		} catch {
			// Ignore missing or unreadable history file on initial load.
		}
	}

	private saveState(): void {
		const trimmed: IPopupPersistedState = {
			engine: this.state.engine,
			sessionIds: this.state.sessionIds,
			messages: this.state.messages.slice(-40),
		};
		void (async () => {
			try {
				await fs.promises.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
				await fs.promises.writeFile(HISTORY_PATH, JSON.stringify(trimmed, null, 2), { mode: 0o600 });
			} catch { /* ignore */ }
		})();
	}

	private async startSocketServer(): Promise<void> {
		try {
			await fs.promises.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
			try { await fs.promises.unlink(SOCKET_PATH); } catch { /* ignore */ }
			const server = net.createServer(conn => {
				let buf = '';
				conn.on('data', chunk => {
					buf += String(chunk);
					if (buf.includes('\n')) {
						const cmd = buf.trim().toLowerCase();
						buf = '';
						if (cmd === 'toggle' || cmd === '') {
							void this.handleGlobalTrigger();
						} else if (cmd === 'show') {
							void this.showPopup();
						}
						conn.end('ok\n');
					}
				});
				conn.on('error', () => { /* ignore */ });
			});
			server.on('error', err => {
				this.logService.warn('[SecretaryQuickWindow] Unix socket error:', err);
			});
			server.listen(SOCKET_PATH, () => {
				void fs.promises.chmod(SOCKET_PATH, 0o600).catch(() => { /* ignore */ });
			});
			this.socketServer = server;
		} catch (err) {
			this.logService.warn('[SecretaryQuickWindow] Failed to start Unix socket:', err);
		}
	}

	private tryRegisterGlobalShortcut(): void {
		// If the lightweight macOS LaunchAgent hotkey daemon is installed, it owns Cmd+J
		// globally (even when Aexus Code is quit) and signals our Unix socket.
		// Still attempt Electron globalShortcut registration as a clean fallback when the daemon isn't running.
		try {
			if (!globalShortcut.isRegistered('CommandOrControl+J')) {
				this.registeredGlobalShortcut = globalShortcut.register('CommandOrControl+J', () => {
					void this.handleGlobalTrigger();
				});
			}
		} catch (err) {
			this.logService.trace('[SecretaryQuickWindow] globalShortcut.register skipped:', err);
		}
	}

	async handleGlobalTrigger(): Promise<void> {
		// If our floating popup is currently visible & focused, hide it immediately.
		if (this.popupWindow && !this.popupWindow.isDestroyed() && this.popupWindow.isVisible() && this.popupWindow.isFocused()) {
			this.popupWindow.hide();
			return;
		}
		// If a main Aexus Code workbench window is focused (user is actively inside Aexus Code),
		// toggle the right-sidebar Secretary instead of opening a floating popup.
		const focusedNative = BrowserWindow.getFocusedWindow();
		const mainWindows = this.windowsMainService.getWindows();
		const focusedMain = focusedNative
			? mainWindows.find(w => w.win && !w.win.isDestroyed() && w.win.id === focusedNative.id && w.win.isVisible() && !w.win.isMinimized())
			: undefined;
		if (focusedMain) {
			focusedMain.sendWhenReady('vscode:runAction', CancellationToken.None, {
				id: 'workbench.action.ade.toggleSecretary',
				from: 'keybinding',
			});
			return;
		}
		await this.togglePopup();
	}

	async togglePopup(): Promise<void> {
		if (this.popupWindow && !this.popupWindow.isDestroyed() && this.popupWindow.isVisible()) {
			this.popupWindow.hide();
			return;
		}
		await this.showPopup();
	}

	async showPopup(): Promise<void> {
		this.hiddenDestroyTimer.cancel();
		await this.ensureHttpServer();
		if (!this.popupWindow || this.popupWindow.isDestroyed()) {
			this.popupWindow = this.createPopupWindow();
		}
		this.positionOnActiveDisplay(this.popupWindow);
		this.popupWindow.show();
		this.popupWindow.focus();
		if (process.platform === 'darwin') {
			app.focus({ steal: true });
		}
		this.broadcastEvent('focus', {});
	}

	private destroyHiddenPopupWindow(): void {
		if (!this.popupWindow || this.popupWindow.isDestroyed() || this.popupWindow.isVisible()) {
			return;
		}
		if (this.activeChild) {
			this.hiddenDestroyTimer.schedule();
			return;
		}
		const win = this.popupWindow;
		this.popupWindow = undefined;
		win.destroy();
	}

	private positionOnActiveDisplay(win: BrowserWindow): void {
		const cursor = screen.getCursorScreenPoint();
		const display = screen.getDisplayNearestPoint(cursor);
		const area = display.workArea;
		const [w, h] = win.getSize();
		const x = Math.round(area.x + (area.width - w) / 2);
		const y = Math.round(area.y + Math.max(48, Math.min(120, (area.height - h) * 0.22)));
		win.setPosition(x, y, false);
	}

	private createPopupWindow(): BrowserWindow {
		const isDark = nativeTheme.shouldUseDarkColors;
		const win = new BrowserWindow({
			width: 480,
			height: 620,
			minWidth: 380,
			minHeight: 420,
			maxWidth: 720,
			maxHeight: 860,
			show: false,
			frame: false,
			transparent: process.platform === 'darwin',
			vibrancy: process.platform === 'darwin' ? 'under-window' : undefined,
			visualEffectState: process.platform === 'darwin' ? 'active' : undefined,
			backgroundColor: process.platform === 'darwin' ? '#00000000' : (isDark ? '#111215' : '#ffffff'),
			roundedCorners: true,
			hasShadow: true,
			alwaysOnTop: true,
			skipTaskbar: true,
			fullscreenable: false,
			resizable: true,
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
				sandbox: true,
				devTools: false,
			},
		});
		if (process.platform === 'darwin') {
			win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
			win.setAlwaysOnTop(true, 'floating');
		}
		win.on('close', e => {
			if (!this._store.isDisposed) {
				e.preventDefault();
				win.hide();
			}
		});
		win.on('show', () => {
			this.hiddenDestroyTimer.cancel();
		});
		win.on('hide', () => {
			this.hiddenDestroyTimer.schedule();
		});
		win.on('closed', () => {
			this.hiddenDestroyTimer.cancel();
			if (this.popupWindow === win) {
				this.popupWindow = undefined;
			}
		});
		void win.loadURL(`http://127.0.0.1:${this.httpPort}/?token=${this.authToken}`);
		return win;
	}

	private async ensureHttpServer(): Promise<void> {
		if (this.httpServer && this.httpPort > 0) {
			return;
		}
		const http = await import('http');
		const server = http.createServer((req, res) => {
			void this.handleHttpRequest(req, res);
		});
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', () => {
				const addr = server.address();
				if (addr && typeof addr !== 'string') {
					this.httpPort = addr.port;
					this.httpServer = server;
					resolve();
				} else {
					reject(new Error('Failed to bind Secretary popup server'));
				}
			});
		});
	}

	private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
		return url.searchParams.get('token') === this.authToken || req.headers['x-aexus-token'] === this.authToken;
	}

	private broadcastEvent(type: string, payload: unknown): void {
		const line = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
		for (const client of [...this.sseClients]) {
			try {
				client.write(line);
			} catch {
				this.sseClients.delete(client);
			}
		}
	}

	private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		try {
			return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
		} catch {
			return {};
		}
	}

	private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const url = new URL(req.url || '/', `http://127.0.0.1:${this.httpPort}`);
		if (!this.isAuthorized(req, url)) {
			res.writeHead(403).end('Forbidden');
			return;
		}
		if (req.method === 'GET' && url.pathname === '/') {
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
			res.end(this.renderPopupHtml());
			return;
		}
		if (req.method === 'GET' && url.pathname === '/api/state') {
			res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
			res.end(JSON.stringify({
				dark: nativeTheme.shouldUseDarkColors,
				engine: this.state.engine,
				messages: this.state.messages,
				streaming: Boolean(this.activeChild),
				availableEngines: await this.detectAvailableEngines(),
			}));
			return;
		}
		if (req.method === 'GET' && url.pathname === '/api/events') {
			res.writeHead(200, {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-cache',
				'Connection': 'keep-alive',
			});
			res.write(`event: init\ndata: ${JSON.stringify({ dark: nativeTheme.shouldUseDarkColors })}\n\n`);
			this.sseClients.add(res);
			req.on('close', () => this.sseClients.delete(res));
			return;
		}
		if (req.method === 'POST' && url.pathname === '/api/hide') {
			this.popupWindow?.hide();
			res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
			return;
		}
		if (req.method === 'POST' && url.pathname === '/api/open-main') {
			this.popupWindow?.hide();
			void this.openInMainWorkbench();
			res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
			return;
		}
		if (req.method === 'POST' && url.pathname === '/api/engine') {
			const body = await this.readJsonBody(req);
			const next = body.engine;
			if (next === 'claude' || next === 'codex' || next === 'antigravity') {
				this.state.engine = next;
				this.saveState();
			}
			res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ engine: this.state.engine }));
			return;
		}
		if (req.method === 'POST' && url.pathname === '/api/new') {
			this.cancelActiveStream();
			delete this.state.sessionIds[this.state.engine];
			this.state.messages = [];
			this.saveState();
			this.broadcastEvent('reset', {});
			res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
			return;
		}
		if (req.method === 'POST' && url.pathname === '/api/cancel') {
			this.cancelActiveStream();
			res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
			return;
		}
		if (req.method === 'POST' && url.pathname === '/api/send') {
			const body = await this.readJsonBody(req);
			const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
			if (!prompt) {
				res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"Empty prompt"}');
				return;
			}
			void this.startStreamingReply(prompt);
			res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
			return;
		}
		res.writeHead(404).end('Not Found');
	}

	private async detectAvailableEngines(): Promise<SecretaryEngineId[]> {
		const out: SecretaryEngineId[] = [];
		if (await resolveExecutable(['claude'])) { out.push('claude'); }
		if (await resolveExecutable(['codex'])) { out.push('codex'); }
		if (await resolveExecutable(['agy', '/Applications/Gemini.app/Contents/Helpers/agy'])) { out.push('antigravity'); }
		if (out.length === 0) { out.push('claude'); }
		if (!out.includes(this.state.engine)) {
			this.state.engine = out[0];
		}
		return out;
	}

	private async openInMainWorkbench(): Promise<void> {
		let target = this.windowsMainService.getLastActiveWindow();
		if (!target || !target.win || target.win.isDestroyed()) {
			const opened = await this.windowsMainService.open({
				context: OpenContext.DESKTOP,
				cli: this.environmentMainService.args,
				initialStartup: false,
			});
			target = opened[0];
		}
		if (target && target.win && !target.win.isDestroyed()) {
			target.focus();
			if (process.platform === 'darwin') {
				app.focus({ steal: true });
			}
			target.sendWhenReady('vscode:runAction', CancellationToken.None, {
				id: 'workbench.action.ade.openSecretary',
				from: 'keybinding',
			});
		}
	}

	private cancelActiveStream(): void {
		if (this.activeChild) {
			try { this.activeChild.kill('SIGTERM'); } catch { /* ignore */ }
			this.activeChild = undefined;
		}
		if (this.activeStreamId) {
			this.broadcastEvent('done', { id: this.activeStreamId, cancelled: true });
			this.activeStreamId = undefined;
		}
	}

	private async startStreamingReply(prompt: string): Promise<void> {
		this.cancelActiveStream();
		const engine = this.state.engine;
		const userMsg: IPopupMessage = {
			id: 'u_' + randomBytes(6).toString('hex'),
			role: 'user',
			text: prompt,
			engine,
			createdAt: Date.now(),
		};
		const assistantMsg: IPopupMessage = {
			id: 'a_' + randomBytes(6).toString('hex'),
			role: 'assistant',
			text: '',
			thinking: '',
			engine,
			createdAt: Date.now(),
		};
		this.state.messages.push(userMsg, assistantMsg);
		this.saveState();
		this.broadcastEvent('messages', { user: userMsg, assistant: assistantMsg });

		try { await fs.promises.mkdir(SECRETARY_CWD, { recursive: true }); } catch { /* ignore */ }
		const env: NodeJS.ProcessEnv = { ...process.env, PATH: buildAugmentedPath() };
		delete env.CLAUDECODE;

		let bin: string | undefined;
		let args: string[] = [];
		const resumeId = this.state.sessionIds[engine];

		if (engine === 'claude') {
			bin = await resolveExecutable(['claude']);
			args = [
				'-p', prompt,
				'--output-format', 'stream-json',
				'--verbose',
				'--include-partial-messages',
				'--dangerously-skip-permissions',
			];
			if (resumeId) {
				args.push('--resume', resumeId);
			}
		} else if (engine === 'codex') {
			bin = await resolveExecutable(['codex']);
			args = resumeId
				? ['exec', 'resume', resumeId, prompt, '--json', '--skip-git-repo-check']
				: ['exec', prompt, '--json', '--skip-git-repo-check'];
		} else {
			bin = await resolveExecutable(['agy', '/Applications/Gemini.app/Contents/Helpers/agy']);
			args = ['chat', prompt];
		}

		if (!bin) {
			assistantMsg.error = `Engine CLI (${engine}) not found in PATH.`;
			this.saveState();
			this.broadcastEvent('error', { id: assistantMsg.id, error: assistantMsg.error });
			return;
		}

		const child = spawn(bin, args, { cwd: SECRETARY_CWD, env, stdio: ['ignore', 'pipe', 'pipe'] });
		this.activeChild = child;
		this.activeStreamId = assistantMsg.id;

		let stdoutBuf = '';
		let stderrText = '';

		const pushDelta = (textDelta: string, thinkingDelta: string) => {
			if (thinkingDelta) {
				assistantMsg.thinking = (assistantMsg.thinking || '') + thinkingDelta;
			}
			if (textDelta) {
				assistantMsg.text += textDelta;
			}
			if (textDelta || thinkingDelta) {
				this.broadcastEvent('delta', { id: assistantMsg.id, textDelta, thinkingDelta });
			}
		};

		const handleJsonLine = (line: string) => {
			const trimmed = line.trim();
			if (!trimmed) { return; }
			if (engine === 'antigravity') {
				pushDelta(line + '\n', '');
				return;
			}
			try {
				const obj = JSON.parse(trimmed) as Record<string, unknown>;
				if (engine === 'claude') {
					if (typeof obj.session_id === 'string' && obj.session_id) {
						this.state.sessionIds.claude = obj.session_id;
					}
					if (obj.type === 'stream_event' && obj.event && typeof obj.event === 'object') {
						const ev = obj.event as Record<string, unknown>;
						if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
							const d = ev.delta as Record<string, unknown>;
							if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
								pushDelta('', d.thinking);
							} else if (d.type === 'text_delta' && typeof d.text === 'string') {
								pushDelta(d.text, '');
							}
						}
					} else if (obj.type === 'result' && typeof obj.result === 'string' && !assistantMsg.text) {
						pushDelta(obj.result, '');
					}
				} else if (engine === 'codex') {
					if (obj.type === 'thread.started' && typeof obj.thread_id === 'string') {
						this.state.sessionIds.codex = obj.thread_id;
					} else if (obj.type === 'item.completed' && obj.item && typeof obj.item === 'object') {
						const item = obj.item as Record<string, unknown>;
						if (item.type === 'reasoning' && typeof item.text === 'string') {
							pushDelta('', (assistantMsg.thinking ? '\n' : '') + item.text);
						} else if (item.type === 'agent_message' && typeof item.text === 'string') {
							pushDelta(item.text, '');
						}
					}
				}
			} catch {
				// Non-JSON line: emit as plain text fallback
				if (!trimmed.startsWith('{')) {
					pushDelta(trimmed + '\n', '');
				}
			}
		};

		child.stdout.on('data', chunk => {
			stdoutBuf += String(chunk);
			let idx = stdoutBuf.indexOf('\n');
			while (idx >= 0) {
				const line = stdoutBuf.slice(0, idx);
				stdoutBuf = stdoutBuf.slice(idx + 1);
				handleJsonLine(line);
				idx = stdoutBuf.indexOf('\n');
			}
		});
		child.stderr.on('data', chunk => {
			if (stderrText.length < 2048) {
				stderrText += String(chunk);
			}
		});
		child.on('error', err => {
			if (this.activeChild === child) { this.activeChild = undefined; }
			assistantMsg.error = err.message;
			this.saveState();
			this.broadcastEvent('error', { id: assistantMsg.id, error: err.message });
		});
		child.on('close', code => {
			if (stdoutBuf.trim()) {
				handleJsonLine(stdoutBuf);
				stdoutBuf = '';
			}
			if (this.activeChild === child) {
				this.activeChild = undefined;
				this.activeStreamId = undefined;
			}
			if (code !== 0 && !assistantMsg.text && !assistantMsg.error) {
				assistantMsg.error = stderrText.trim() || `Process exited with code ${code}`;
				this.broadcastEvent('error', { id: assistantMsg.id, error: assistantMsg.error });
			} else {
				this.broadcastEvent('done', { id: assistantMsg.id });
			}
			this.saveState();
		});
	}

	private renderPopupHtml(): string {
		const token = this.authToken;
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Aexus Secretary</title>
<style>
  :root {
    --bg: rgba(16, 17, 21, 0.84);
    --surface: rgba(28, 30, 38, 0.72);
    --surface-hover: rgba(42, 46, 58, 0.86);
    --border: rgba(255, 255, 255, 0.11);
    --fg: #f3f4f6;
    --fg-dim: #9ca3af;
    --accent: #3b82f6;
    --accent-soft: rgba(59, 130, 246, 0.16);
    --user-bg: rgba(59, 130, 246, 0.18);
    --think-bg: rgba(255, 255, 255, 0.04);
    --code-bg: rgba(0, 0, 0, 0.34);
  }
  :root[data-theme="light"] {
    --bg: rgba(250, 250, 252, 0.88);
    --surface: rgba(255, 255, 255, 0.86);
    --surface-hover: rgba(240, 242, 247, 0.96);
    --border: rgba(15, 23, 42, 0.10);
    --fg: #111827;
    --fg-dim: #64748b;
    --accent: #2563eb;
    --accent-soft: rgba(37, 99, 235, 0.12);
    --user-bg: rgba(37, 99, 235, 0.11);
    --think-bg: rgba(15, 23, 42, 0.04);
    --code-bg: rgba(15, 23, 42, 0.06);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
    background: transparent; color: var(--fg); -webkit-font-smoothing: antialiased;
  }
  .shell {
    display: flex; flex-direction: column; width: 100%; height: 100%;
    background: var(--bg); backdrop-filter: blur(28px) saturate(160%);
    -webkit-backdrop-filter: blur(28px) saturate(160%);
    border: 1px solid var(--border); border-radius: 16px; overflow: hidden;
  }
  header {
    display: flex; align-items: center; justify-content: space-between;
    height: 46px; padding: 0 14px; border-bottom: 1px solid var(--border);
    -webkit-app-region: drag; user-select: none; flex: none;
  }
  .brand { display: flex; align-items: center; gap: 9px; min-width: 0; }
  .mark {
    width: 24px; height: 24px; border-radius: 7px;
    background: linear-gradient(135deg, #3b82f6 0%, #6366f1 100%);
    display: grid; place-items: center; color: #fff; font-weight: 700; font-size: 12px;
    box-shadow: 0 2px 8px rgba(59, 130, 246, 0.35);
  }
  .title { font-size: 13px; font-weight: 600; letter-spacing: -0.01em; }
  .engine-select {
    -webkit-app-region: no-drag; appearance: none;
    background: var(--surface); color: var(--fg-dim); border: 1px solid var(--border);
    border-radius: 999px; font-size: 11px; font-weight: 500; padding: 3px 10px; cursor: pointer;
    outline: none; transition: background 120ms ease, color 120ms ease;
  }
  .engine-select:hover { background: var(--surface-hover); color: var(--fg); }
  .actions { display: flex; align-items: center; gap: 4px; -webkit-app-region: no-drag; }
  .icon-btn {
    border: 0; background: transparent; color: var(--fg-dim); cursor: pointer;
    height: 28px; padding: 0 8px; border-radius: 8px; font-size: 11.5px; font-weight: 500;
    display: inline-flex; align-items: center; gap: 5px; transition: background 120ms ease, color 120ms ease;
  }
  .icon-btn:hover { background: var(--surface-hover); color: var(--fg); }
  main {
    flex: 1; min-height: 0; overflow-y: auto; padding: 14px 16px;
    display: flex; flex-direction: column; gap: 12px;
  }
  .empty {
    margin: auto; text-align: center; max-width: 300px; padding: 20px 8px;
  }
  .empty h2 { font-size: 16px; font-weight: 600; margin-bottom: 6px; letter-spacing: -0.02em; }
  .empty p { font-size: 12.5px; color: var(--fg-dim); line-height: 1.55; }
  .kbd-hint {
    margin-top: 12px; display: inline-flex; align-items: center; gap: 6px;
    font-size: 11px; color: var(--fg-dim); background: var(--surface);
    border: 1px solid var(--border); border-radius: 999px; padding: 4px 10px;
  }
  .msg { display: flex; flex-direction: column; gap: 6px; max-width: 100%; }
  .msg.user { align-items: flex-end; }
  .bubble {
    font-size: 13px; line-height: 1.58; word-break: break-word; white-space: pre-wrap;
    border-radius: 13px; padding: 9px 13px; max-width: 92%;
  }
  .msg.user .bubble { background: var(--user-bg); border: 1px solid var(--border); border-bottom-right-radius: 4px; }
  .msg.assistant .bubble { background: var(--surface); border: 1px solid var(--border); border-bottom-left-radius: 4px; width: 100%; max-width: 100%; }
  .think {
    font-size: 11.5px; color: var(--fg-dim); background: var(--think-bg);
    border: 1px solid var(--border); border-radius: 10px; padding: 7px 10px;
  }
  .think summary { cursor: pointer; font-weight: 500; list-style: none; user-select: none; }
  .think pre {
    margin-top: 6px; white-space: pre-wrap; font-family: inherit; line-height: 1.48;
    max-height: 160px; overflow-y: auto;
  }
  .err { color: #f87171; font-size: 12px; }
  .typing { display: inline-flex; gap: 4px; align-items: center; height: 18px; }
  .typing i { width: 5px; height: 5px; border-radius: 50%; background: var(--fg-dim); animation: pulse 1.1s infinite ease-in-out; }
  .typing i:nth-child(2) { animation-delay: 0.16s; }
  .typing i:nth-child(3) { animation-delay: 0.32s; }
  @keyframes pulse { 0%, 80%, 100% { opacity: 0.25; transform: scale(0.85); } 40% { opacity: 1; transform: scale(1); } }
  footer { padding: 10px 14px 13px; border-top: 1px solid var(--border); flex: none; }
  .composer {
    display: flex; align-items: flex-end; gap: 8px;
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 13px; padding: 8px 10px; transition: border-color 140ms ease;
  }
  .composer:focus-within { border-color: var(--accent); }
  textarea {
    flex: 1; border: 0; outline: 0; resize: none; background: transparent; color: var(--fg);
    font: inherit; font-size: 13px; line-height: 1.45; max-height: 128px; min-height: 22px;
  }
  textarea::placeholder { color: var(--fg-dim); }
  .send-btn {
    width: 30px; height: 30px; border-radius: 9px; border: 0; flex: none;
    background: var(--accent); color: #fff; cursor: pointer; display: grid; place-items: center;
    transition: opacity 120ms ease, transform 100ms ease;
  }
  .send-btn:disabled { opacity: 0.38; cursor: default; }
  .send-btn:active:not(:disabled) { transform: scale(0.95); }
  .send-btn.stop { background: #ef4444; }
  code { background: var(--code-bg); padding: 1px 4px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
</style>
</head>
<body>
<div class="shell">
  <header>
    <div class="brand">
      <div class="mark">A</div>
      <span class="title">Secretary</span>
      <select id="engine" class="engine-select" title="Switch Secretary engine"></select>
    </div>
    <div class="actions">
      <button id="newBtn" class="icon-btn" title="New conversation">＋</button>
      <button id="openMainBtn" class="icon-btn" title="Open in Aexus Code">Open App ↗</button>
      <button id="closeBtn" class="icon-btn" title="Hide (Esc)">✕</button>
    </div>
  </header>
  <main id="stage"></main>
  <footer>
    <div class="composer">
      <textarea id="input" rows="1" placeholder="Ask Aexus Secretary anything… (⌘J to toggle, Esc to hide)"></textarea>
      <button id="sendBtn" class="send-btn" title="Send (Enter)">↑</button>
    </div>
  </footer>
</div>
<script>
const TOKEN = ${JSON.stringify(token)};
const headers = { 'Content-Type': 'application/json', 'x-aexus-token': TOKEN };
const stage = document.getElementById('stage');
const input = document.getElementById('input');
const sendBtn = document.getElementById('sendBtn');
const engineSel = document.getElementById('engine');
let messages = [];
let streaming = false;

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
function esc(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
function formatInline(s) {
  return esc(s).replace(/\\\`([^\\\`]+)\\\`/g, '<code>$1</code>');
}
function render() {
  if (!messages.length) {
    stage.innerHTML = '<div class="empty"><h2>Aexus Secretary</h2><p>Quickly ask questions, delegate coding tasks, or orchestrate projects from anywhere on macOS.</p><div class="kbd-hint">⌘J Toggle · Esc Hide · ↵ Send</div></div>';
    return;
  }
  const atBottom = stage.scrollHeight - stage.scrollTop - stage.clientHeight < 64;
  stage.innerHTML = messages.map((m, idx) => {
    const isLastStreaming = streaming && idx === messages.length - 1 && m.role === 'assistant';
    let thinkHtml = '';
    if (m.thinking) {
      thinkHtml = '<details class="think"' + (isLastStreaming && !m.text ? ' open' : '') + '><summary>' + (isLastStreaming && !m.text ? 'Thinking…' : 'Thought process') + '</summary><pre>' + esc(m.thinking) + '</pre></details>';
    }
    const body = m.error
      ? '<span class="err">' + esc(m.error) + '</span>'
      : (m.text ? formatInline(m.text) : (isLastStreaming ? '<span class="typing"><i></i><i></i><i></i></span>' : ''));
    return '<div class="msg ' + m.role + '">' + thinkHtml + '<div class="bubble">' + body + '</div></div>';
  }).join('');
  if (atBottom) stage.scrollTop = stage.scrollHeight;
}
function syncSendBtn() {
  sendBtn.classList.toggle('stop', streaming);
  sendBtn.textContent = streaming ? '■' : '↑';
  sendBtn.disabled = !streaming && !input.value.trim();
}
function autoResize() {
  input.style.height = 'auto';
  input.style.height = Math.min(128, input.scrollHeight) + 'px';
  syncSendBtn();
}
async function send() {
  if (streaming) {
    await fetch('/api/cancel', { method: 'POST', headers });
    return;
  }
  const prompt = input.value.trim();
  if (!prompt) return;
  input.value = '';
  autoResize();
  streaming = true;
  syncSendBtn();
  await fetch('/api/send', { method: 'POST', headers, body: JSON.stringify({ prompt }) });
}
input.addEventListener('input', autoResize);
input.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void send();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    void fetch('/api/hide', { method: 'POST', headers });
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    e.preventDefault();
    void fetch('/api/hide', { method: 'POST', headers });
  }
});
sendBtn.addEventListener('click', () => void send());
document.getElementById('closeBtn').addEventListener('click', () => void fetch('/api/hide', { method: 'POST', headers }));
document.getElementById('openMainBtn').addEventListener('click', () => void fetch('/api/open-main', { method: 'POST', headers }));
document.getElementById('newBtn').addEventListener('click', () => void fetch('/api/new', { method: 'POST', headers }));
engineSel.addEventListener('change', () => void fetch('/api/engine', { method: 'POST', headers, body: JSON.stringify({ engine: engineSel.value }) }));

const LABELS = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
async function init() {
  const res = await fetch('/api/state?token=' + encodeURIComponent(TOKEN));
  const data = await res.json();
  setTheme(data.dark);
  messages = data.messages || [];
  streaming = Boolean(data.streaming);
  engineSel.innerHTML = (data.availableEngines || ['claude']).map(id => '<option value="' + id + '">' + (LABELS[id] || id) + '</option>').join('');
  engineSel.value = data.engine || 'claude';
  render();
  syncSendBtn();
  input.focus();

  const es = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));
  es.addEventListener('theme', e => setTheme(JSON.parse(e.data).dark));
  es.addEventListener('focus', () => input.focus());
  es.addEventListener('reset', () => { messages = []; streaming = false; render(); syncSendBtn(); input.focus(); });
  es.addEventListener('messages', e => {
    const d = JSON.parse(e.data);
    messages.push(d.user, d.assistant);
    streaming = true;
    render();
    syncSendBtn();
  });
  es.addEventListener('delta', e => {
    const d = JSON.parse(e.data);
    const target = messages.find(m => m.id === d.id);
    if (target) {
      if (d.thinkingDelta) target.thinking = (target.thinking || '') + d.thinkingDelta;
      if (d.textDelta) target.text += d.textDelta;
      render();
    }
  });
  es.addEventListener('error', e => {
    if (!e.data) return;
    const d = JSON.parse(e.data);
    const target = messages.find(m => m.id === d.id);
    if (target) target.error = d.error;
    streaming = false;
    render();
    syncSendBtn();
  });
  es.addEventListener('done', () => { streaming = false; render(); syncSendBtn(); });
}
void init();
</script>
</body>
</html>`;
	}

	override dispose(): void {
		this.cancelActiveStream();
		if (this.registeredGlobalShortcut) {
			try { globalShortcut.unregister('CommandOrControl+J'); } catch { /* ignore */ }
			this.registeredGlobalShortcut = false;
		}
		if (this.popupWindow && !this.popupWindow.isDestroyed()) {
			this.popupWindow.destroy();
		}
		this.popupWindow = undefined;
		for (const client of this.sseClients) {
			try { client.end(); } catch { /* ignore */ }
		}
		this.sseClients.clear();
		this.httpServer?.close();
		this.httpServer = undefined;
		this.socketServer?.close();
		this.socketServer = undefined;
		void fs.promises.unlink(SOCKET_PATH).catch(() => { /* ignore */ });
		super.dispose();
	}
}
