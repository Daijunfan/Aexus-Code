import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import {
	defaultCoordinatorTemplate,
	defaultSecretaryTemplate,
	renderCoordinatorPrompt,
	secretaryPrompt,
	visiblePrompt,
} from '../src/secretaryPrompt.ts';

class MockClassList {
	private readonly set = new Set<string>();
	add(...tokens: string[]) { for (const t of tokens) { this.set.add(t); } }
	remove(...tokens: string[]) { for (const t of tokens) { this.set.delete(t); } }
	toggle(token: string, force?: boolean) {
		if (force === true) { this.set.add(token); return true; }
		if (force === false) { this.set.delete(token); return false; }
		if (this.set.has(token)) { this.set.delete(token); return false; }
		this.set.add(token); return true;
	}
	contains(token: string) { return this.set.has(token); }
}

class MockElement {
	readonly tagName: string;
	readonly attributes = new Map<string, string>();
	readonly children: MockElement[] = [];
	readonly style = { setProperty() {} };
	readonly dataset: Record<string, string> = {};
	readonly classList = new MockClassList();
	parentElement: MockElement | null = null;
	hidden = false;
	disabled = false;
	value = '';
	className = '';
	title = '';
	type = '';
	scrollTop = 0;
	scrollHeight = 0;
	clientHeight = 0;
	onclick: ((event?: unknown) => void) | null = null;
	oninput: ((event?: unknown) => void) | null = null;
	onkeydown: ((event?: unknown) => void) | null = null;
	onsubmit: ((event?: unknown) => void) | null = null;
	private _text = '';

	constructor(tagName = 'div') {
		this.tagName = tagName.toLowerCase();
	}

	get textContent() { return this._text; }
	set textContent(v: string) { this._text = String(v ?? ''); }
	get innerHTML() { return this._text; }
	set innerHTML(v: string) { this._text = String(v ?? ''); }
	get content() { return { firstElementChild: new MockElement('svg') }; }

	setAttribute(name: string, value: string) { this.attributes.set(name, String(value)); }
	getAttribute(name: string) { return this.attributes.get(name) ?? null; }
	setSelectionRange() {}
	focus() {}
	select() {}
	click() { this.onclick?.({ currentTarget: this }); }
	append(...nodes: MockElement[]) {
		for (const node of nodes) { node.parentElement = this; this.children.push(node); }
	}
	prepend(...nodes: MockElement[]) {
		for (const node of [...nodes].reverse()) { node.parentElement = this; this.children.unshift(node); }
	}
	replaceChildren(...nodes: MockElement[]) {
		this.children.length = 0;
		this.append(...nodes);
	}
	querySelector(selector: string): MockElement | null {
		if (selector === '[aria-pressed=true]') {
			return this.children.find(c => c.getAttribute('aria-pressed') === 'true') ?? null;
		}
		if (selector.startsWith('[data-id="')) {
			const id = selector.slice(10, -2);
			return this.children.find(c => c.dataset.id === id) ?? null;
		}
		return null;
	}
}

test('renderCoordinatorPrompt renders window-bound coordinator instructions and covers topology CLI', () => {
	const root = "/tmp/Aexus's Root";
	const rendered = renderCoordinatorPrompt(root, 4242);
	assert.ok(defaultCoordinatorTemplate.includes('统筹协调 Agent'));
	assert.ok(rendered.includes('统筹协调 Agent'));
	assert.ok(rendered.includes('100% 原生干净'));
	assert.ok(rendered.includes('aexus-code ade --window 4242'));
	const expectedCliPath = path.join(root, 'bin', 'ade.cjs').replaceAll("'", "'\\''");
	assert.ok(rendered.includes(`node '${expectedCliPath}' --window 4242`));
	assert.ok(rendered.includes('help'));
	assert.ok(rendered.includes('session help'));
	for (const cmd of [
		'status',
		'project list',
		'engines',
		'session create-child',
		'session attach',
		'session nest',
		'session unnest',
		'session delete --yes',
		'session tree',
		'session children',
		'session parent',
		'--all',
		'session send',
		'--wait',
		'session context',
		'session relay',
		'session stop',
		'page list',
		'page new [--background] [NAME]',
		'page move TARGET_PAGE [URI_OR_REF...] [--from PAGE ...] [--create] [--switch]',
		'page copy',
		'page reorder',
		'page order',
		'project tag list/add/remove/clear/create/delete/filter',
		'hosts',
		'session rename',
		'session interrupted',
		'session ack',
		'tab list/pin/unpin/focus/close',
		'hibernate [run|status]',
		'ok',
	]) {
		assert.ok(rendered.includes(cmd), `Expected coordinator prompt to include "${cmd}"`);
	}
	assert.ok(rendered.includes('自环') || rendered.includes('循环依赖'));
	assert.ok(rendered.includes('除 `help` / `session help` 返回纯文本帮助外，其余操作命令均返回 JSON'));
	assert.ok(!rendered.includes('所有命令均返回 JSON'));

	const fallbackWindow = renderCoordinatorPrompt('/opt/aexus');
	assert.ok(fallbackWindow.includes(`--window ${process.pid}`));
	assert.ok(fallbackWindow.includes(path.join('/opt/aexus', 'bin', 'ade.cjs')));
});

test('secretary prompt contract remains compatible', () => {
	const msg = '测试任务';
	const rendered = secretaryPrompt('/tmp/ext', msg);
	assert.ok(rendered.startsWith(defaultSecretaryTemplate.split('{{CLI}}')[0]));
	assert.equal(visiblePrompt(rendered), msg);
	assert.equal(visiblePrompt('plain native prompt'), 'plain native prompt');
	for (const snippet of [
		'page list',
		'page new [--background] [NAME]',
		'page move TARGET_PAGE [URI_OR_REF...] [--from PAGE ...] [--create] [--switch|--background]',
		'page copy',
		'page order',
		'project tag list/add/remove/clear/create/delete/filter',
		'hosts',
		'session interrupted [PROJECT]',
		'session ack URI|--all',
		'tab list [PAGE]',
		'tab pin [REF]',
		'tab unpin [REF]',
		'tab focus REF',
		'tab close [REF] [--force]',
		'hibernate [run|status]',
		'--from',
		'--create',
	]) {
		assert.ok(rendered.includes(snippet), `Expected secretary prompt to include "${snippet}"`);
	}
});

test('ade-api.json documents updated session topology commands and notes', async () => {
	const catalog = JSON.parse(await readFile(new URL('../bin/ade-api.json', import.meta.url), 'utf8'));
	assert.ok(typeof catalog.usage === 'string' && catalog.usage.includes('aexus-code ade'));
	assert.ok(Array.isArray(catalog.groups) && catalog.groups.length > 0);
	assert.ok(Array.isArray(catalog.notes) && catalog.notes.length > 0);

	const seen = new Set<string>();
	const byCommand = new Map<string, [string, string, string]>();
	for (const group of catalog.groups) {
		assert.ok(group.category && group.title);
		for (const entry of group.commands) {
			assert.equal(entry.length, 3);
			const [name, args, description] = entry;
			assert.ok(name && typeof args === 'string' && description);
			assert.ok(!seen.has(name), `Duplicate command ${name}`);
			seen.add(name);
			byCommand.set(name, entry);
		}
	}

	assert.deepEqual(byCommand.get('session children'), ['session children', 'URI [--all]', '列出直接子会话，加 --all 递归列出全部后代']);
	assert.deepEqual(byCommand.get('session parent'), ['session parent', 'URI [--all]', '查询父会话，加 --all 返回完整上级链路（根节点无上司）']);
	assert.deepEqual(byCommand.get('session attach'), ['session attach', 'PROJECT ENGINE NATIVE_ID [PARENT_URI]', '按原生 ID 关联已有/外部会话，可选直接挂接到父会话']);
	assert.ok(byCommand.has('session nest'));
	assert.ok(byCommand.has('session unnest'));
	assert.ok(byCommand.has('session delete'));
	assert.ok(byCommand.has('session send'));
	assert.ok(byCommand.has('session context'));
	assert.ok(byCommand.has('session relay'));
	assert.ok(byCommand.has('project pin'));
	assert.ok(byCommand.has('project unpin'));
	assert.ok(byCommand.has('project top'));
	assert.ok(byCommand.has('project bottom'));
	assert.ok(byCommand.has('project move'));
	assert.ok(byCommand.has('project reorder'));
	assert.ok(byCommand.has('session interrupted'));
	assert.ok(byCommand.has('session ack'));
	assert.ok(byCommand.has('tab list'));
	assert.ok(byCommand.has('tab pin'));
	assert.ok(byCommand.has('tab unpin'));
	assert.ok(byCommand.has('tab focus'));
	assert.ok(byCommand.has('tab close'));
	assert.ok(byCommand.has('hibernate'));
	assert.ok(byCommand.has('window blockers'));
	assert.ok(byCommand.has('project tag add'));
	assert.ok(byCommand.has('hosts reorder'));
	assert.ok(byCommand.has('page copy'));
	assert.ok(byCommand.has('page reorder'));
	assert.ok(byCommand.has('page order'));
	assert.deepEqual(byCommand.get('page new'), [
		'page new',
		'[--background] [NAME]',
		'新建页面，加 --background 可后台创建不切换',
	]);
	assert.deepEqual(byCommand.get('page move'), [
		'page move',
		'TARGET_PAGE [URI_OR_REF...] [--from PAGE ...] [--create] [--switch] [--background]',
		'把当前或指定会话批量移至目标页，支持 --create 建页、--from 筛选来源页及后台静默保活转移',
	]);

	const notesText = catalog.notes.join('\n');
	assert.ok(notesText.includes('session nest'));
	assert.ok(notesText.includes('session unnest'));
	assert.ok(notesText.includes('session delete URI --yes'));
	assert.ok(notesText.includes('page new --background [NAME]'));
	assert.ok(notesText.includes('page move TARGET_PAGE [URI_OR_REF...] [--from PAGE ...] [--create] [--switch] [--background]'));
	assert.ok(notesText.includes('--create'));
	assert.ok(notesText.includes('--from PAGE'));
	assert.ok(notesText.includes('warm live views'));
	assert.ok(notesText.includes('tab pin/unpin'));
	assert.ok(notesText.includes('session interrupted'));
	assert.ok(notesText.includes('hibernate'));
});

test('secretaryDocs.ts wires coordinatorPrompt into initial and refresh payloads', async () => {
	const source = await readFile(new URL('../src/secretaryDocs.ts', import.meta.url), 'utf8');
	assert.ok(source.includes('renderCoordinatorPrompt'));
	assert.ok(source.includes('coordinatorPrompt: renderCoordinatorPrompt(context.extensionPath)'));
});

test('secretaryDocs.html role tabs switch views and handle copyText / copiedText feedback', async () => {
	const html = await readFile(new URL('../resources/secretaryDocs.html', import.meta.url), 'utf8');
	const catalog = JSON.parse(await readFile(new URL('../bin/ade-api.json', import.meta.url), 'utf8'));

	for (const requiredId of [
		'edit', 'copy', 'save', 'preview', 'cancel', 'reset', 'editor', 'promptPanel',
		'roleSecretaryTab', 'roleCoordinatorTab', 'secretaryRoleView', 'coordinatorRoleView',
		'coordinatorPrompt', 'coordinatorMeta', 'copyCoordinator',
	]) {
		assert.ok(html.includes(`id="${requiredId}"`), `Expected #${requiredId} in secretaryDocs.html`);
	}
	assert.ok(html.includes('全局秘书（Secretary）'));
	assert.ok(html.includes('统筹协调 Agent（手动复制）'));

	const scriptMatch = html.match(/<script nonce="\{\{nonce\}\}">([\s\S]*?)<\/script>/);
	assert.ok(scriptMatch, 'Expected inline script block in secretaryDocs.html');

	const initialCoordPrompt = renderCoordinatorPrompt('/tmp/aexus-agents', 7788);
	const dataPayload = {
		library: [],
		categories: [],
		help: catalog,
		saved: defaultSecretaryTemplate,
		defaults: defaultSecretaryTemplate,
		prompt: secretaryPrompt('/tmp/aexus-agents', ''),
		coordinatorPrompt: initialCoordPrompt,
		windowId: 7788,
	};
	const scriptSource = scriptMatch[1].replace('{{data}}', () => JSON.stringify(dataPayload));

	const ids = new Map<string, MockElement>();
	const ensureEl = (id: string, tag = 'div') => {
		let el = ids.get(id);
		if (!el) { el = new MockElement(tag); ids.set(id, el); }
		return el;
	};
	for (const id of [
		'groupsWrap', 'categoriesWrap', 'groups', 'categories', 'api', 'instructions', 'personal',
		'draft', 'prompt', 'promptMeta', 'status', 'save', 'version', 'copy', 'edit', 'editor',
		'preview', 'cancel', 'reset', 'promptPanel', 'usage', 'copyUsage', 'filter', 'clearFilter',
		'count', 'empty', 'personalForm', 'personalSearch', 'personalName', 'personalBody',
		'personalCategory', 'personalStatus', 'categoryOptions', 'cards', 'personalFilters',
		'createPersonal', 'createCategoryBtn', 'personalTitle', 'personalCategoryBadge',
		'personalCount', 'blank', 'noResults', 'blankTitle', 'blankDesc', 'addRootCategory',
		'cancelPersonal', 'savePersonal', 'length',
		'roleSecretaryTab', 'roleCoordinatorTab', 'secretaryRoleView', 'coordinatorRoleView',
		'secretaryTools', 'coordinatorTools', 'secretarySubtitle', 'coordinatorSubtitle',
		'coordinatorPrompt', 'coordinatorMeta', 'copyCoordinator',
	]) {
		ensureEl(id);
	}
	ensureEl('coordinatorRoleView').hidden = true;
	ensureEl('coordinatorTools').hidden = true;
	ensureEl('coordinatorSubtitle').hidden = true;

	const navButtons = [new MockElement('button'), new MockElement('button'), new MockElement('button')];
	navButtons[0].setAttribute('aria-controls', 'api');
	navButtons[1].setAttribute('aria-controls', 'instructions');
	navButtons[2].setAttribute('aria-controls', 'personal');
	const asideEl = new MockElement('aside');
	const articleEl = new MockElement('article');

	const postedMessages: unknown[] = [];
	const messageListeners: Array<(event: { data: Record<string, unknown> }) => void> = [];
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let nextTimerId = 1;

	const context = {
		acquireVsCodeApi: () => ({ postMessage: (msg: unknown) => { postedMessages.push(msg); } }),
		document: {
			getElementById: (id: string) => ensureEl(id),
			createElement: (tag: string) => new MockElement(tag),
			querySelectorAll: (sel: string) => sel === 'nav > button' ? navButtons : [],
			querySelector: (sel: string) => sel === '#api aside' ? asideEl : sel === 'article' ? articleEl : null,
		},
		window: {
			addEventListener: (type: string, handler: (event: { data: Record<string, unknown> }) => void) => {
				if (type === 'message') { messageListeners.push(handler); }
			},
		},
		ResizeObserver: class { observe() {} disconnect() {} },
		CSS: { escape: (v: string) => v },
		setTimeout: (fn: () => void, ms: number) => {
			const id = nextTimerId++;
			timers.set(id, { fn, ms });
			return id;
		},
		clearTimeout: (id: number) => { timers.delete(id); },
	};

	vm.runInNewContext(scriptSource, context);

	assert.equal(ensureEl('coordinatorPrompt').textContent, initialCoordPrompt);
	assert.equal(
		ensureEl('coordinatorMeta').textContent,
		`${initialCoordPrompt.split('\n').length} 行 · ${initialCoordPrompt.length} 字符`,
	);

	// Verify API docs render updated page new & page move entries and notes in Library UI
	const cmdRows = articleEl.children.flatMap(sec => sec.children.filter(el => el.className === 'cmd-row'));
	const findCmdRow = (name: string) => cmdRows.find(row => row.children[0]?.children[0]?.textContent === name);
	const pageNewRow = findCmdRow('page new');
	const pageMoveRow = findCmdRow('page move');
	assert.ok(pageNewRow, 'Expected rendered page new command row');
	assert.equal(pageNewRow.children[0].children[1]?.textContent, '[--background] [NAME]');
	assert.ok(pageMoveRow, 'Expected rendered page move command row');
	assert.equal(
		pageMoveRow.children[0].children[1]?.textContent,
		'TARGET_PAGE [URI_OR_REF...] [--from PAGE ...] [--create] [--switch] [--background]',
	);
	pageMoveRow.children[2].click();
	assert.deepEqual(JSON.parse(JSON.stringify(postedMessages.at(-1))), {
		action: 'copyText',
		value: 'aexus-code ade --window 7788 page move TARGET_PAGE [URI_OR_REF...] [--from PAGE ...] [--create] [--switch] [--background]',
	});
	assert.equal(pageMoveRow.children[2].textContent, '已复制');
	[...timers.values()][0].fn();
	timers.clear();
	assert.equal(pageMoveRow.children[2].textContent, '复制');
	const renderedNotes = asideEl.children.map(p => p.textContent).join('\n');
	assert.ok(renderedNotes.includes('page new --background [NAME]'));
	assert.ok(renderedNotes.includes('page move TARGET_PAGE'));

	// Switch to Coordinator tab
	ensureEl('roleCoordinatorTab').click();
	assert.equal(ensureEl('roleCoordinatorTab').getAttribute('aria-selected'), 'true');
	assert.equal(ensureEl('roleSecretaryTab').getAttribute('aria-selected'), 'false');
	assert.equal(ensureEl('secretaryRoleView').hidden, true);
	assert.equal(ensureEl('coordinatorRoleView').hidden, false);
	assert.equal(ensureEl('secretaryTools').hidden, true);
	assert.equal(ensureEl('coordinatorTools').hidden, false);
	assert.equal(ensureEl('secretarySubtitle').hidden, true);
	assert.equal(ensureEl('coordinatorSubtitle').hidden, false);
	assert.equal(ensureEl('version').hidden, true);

	// Click Copy Coordinator Prompt button
	ensureEl('copyCoordinator').click();
	assert.deepEqual(JSON.parse(JSON.stringify(postedMessages.at(-1))), { action: 'copyText', value: initialCoordPrompt });
	assert.equal(ensureEl('copyCoordinator').textContent, '已复制');
	assert.equal(ensureEl('copyCoordinator').classList.contains('copied'), true);
	const firstTimer = [...timers.values()][0];
	assert.equal(firstTimer.ms, 1400);
	firstTimer.fn();
	timers.clear();
	assert.equal(ensureEl('copyCoordinator').textContent, '复制角色提示词');
	assert.equal(ensureEl('copyCoordinator').classList.contains('copied'), false);

	// Simulate message listener receiving copiedText for coordinatorPrompt
	for (const listener of messageListeners) {
		listener({ data: { copiedText: initialCoordPrompt } });
	}
	assert.equal(ensureEl('copyCoordinator').textContent, '已复制');
	assert.equal(ensureEl('copyCoordinator').classList.contains('copied'), true);
	const secondTimer = [...timers.values()][0];
	assert.equal(secondTimer.ms, 1400);
	secondTimer.fn();
	timers.clear();
	assert.equal(ensureEl('copyCoordinator').textContent, '复制角色提示词');

	// Receiving copiedText for another string must not trigger coordinator copied state
	for (const listener of messageListeners) {
		listener({ data: { copiedText: 'aexus-code ade --window 7788' } });
	}
	assert.equal(ensureEl('copyCoordinator').textContent, '复制角色提示词');
	assert.equal(ensureEl('copyCoordinator').classList.contains('copied'), false);

	// Receiving refreshed coordinatorPrompt updates view
	const updatedCoordPrompt = renderCoordinatorPrompt('/tmp/aexus-agents', 9900);
	for (const listener of messageListeners) {
		listener({ data: { coordinatorPrompt: updatedCoordPrompt } });
	}
	assert.equal(ensureEl('coordinatorPrompt').textContent, updatedCoordPrompt);

	// Switch back to Secretary tab & verify Secretary tools still work
	ensureEl('roleSecretaryTab').click();
	assert.equal(ensureEl('secretaryRoleView').hidden, false);
	assert.equal(ensureEl('coordinatorRoleView').hidden, true);
	assert.equal(ensureEl('secretaryTools').hidden, false);
	assert.equal(ensureEl('version').hidden, false);
	ensureEl('edit').click();
	assert.equal(ensureEl('editor').hidden, false);
	assert.equal(ensureEl('promptPanel').hidden, true);
	ensureEl('cancel').click();
	assert.equal(ensureEl('editor').hidden, true);
	assert.equal(ensureEl('promptPanel').hidden, false);
});
