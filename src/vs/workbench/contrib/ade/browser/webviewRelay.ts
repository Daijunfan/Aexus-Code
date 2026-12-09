import { daemonOrigin, safeId } from './hostBridge.js';

/** The outer Code-OSS webview owns acquireVsCodeApi, the SPA only receives a private MessagePort. */
export function relayHtml(endpoint: string, project: string, channel: string, nonce: string): string {
	daemonOrigin(endpoint);
	safeId(project);
	if (![channel, nonce].every(s => /^[A-Za-z0-9-]{20,80}$/.test(s))) { throw new Error('Invalid pane nonce'); }
	const start = new URL('/', endpoint);
	start.searchParams.set('aether_embed', '1');
	start.searchParams.set('project_id', project);
	return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${endpoint}; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<style nonce="${nonce}">html,body,iframe{display:block;width:100%;height:100%;border:0;margin:0;padding:0}body{overflow:hidden;color:var(--vscode-foreground);background:var(--vscode-editor-background)}</style>
</head><body><iframe title="Aether Engineering" sandbox="allow-scripts allow-same-origin allow-downloads" referrerpolicy="no-referrer"></iframe>
<script nonce="${nonce}">
const api = acquireVsCodeApi(), frame = document.querySelector('iframe');
const origin = ${JSON.stringify(endpoint)}, channel = ${JSON.stringify(channel)};
const url = new URL(${JSON.stringify(start.href)}); url.searchParams.set('parent_origin', self.origin);
let active;
const timeout = setTimeout(() => {
	if (active) return;
	const message = document.createElement('p');
	message.setAttribute('role','alert'); message.textContent = '当前守护进程未载入支持宿主桥接的以太前端。请核对已经部署的 embedded-spa。';
	document.body.prepend(message);
}, 15000);
addEventListener('message', event => {
	if (event.source === frame.contentWindow) {
		if (event.origin !== origin || event.data?.type !== 'aether.hello') return;
		if (active) { active.close(); api.postMessage({channel, reset:true}); }
		clearTimeout(timeout); document.querySelector('p[role=alert]')?.remove();
		const pair = new MessageChannel();
		active = pair.port1;
		active.onmessage = e => { if (e.data?.wire === 'aether.workbench.v1') api.postMessage({channel, payload:e.data}); };
		frame.contentWindow.postMessage({type:'aether.connect'}, origin, [pair.port2]);
	} else if (event.origin === self.origin && event.data?.channel === channel) {
		active?.postMessage(event.data.payload);
	}
});
frame.src = url.href;
</script></body></html>`;
}
