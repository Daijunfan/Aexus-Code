/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { defaultSecretaryTemplate, renderCoordinatorPrompt, secretaryPrompt, secretaryTemplateKey } from './secretaryPrompt';

const libraryKey = 'aexus.personalPrompts';
const categoriesKey = 'aexus.personalPromptCategories';

export interface PersonalPrompt {
	id: string;
	title: string;
	category: string;
	body: string;
}

export function normalizeCategoryPath(raw: string | undefined): string {
	if (!raw) { return ''; }
	return raw
		.replace(/\\/g, '/')
		.split('/')
		.map(segment => segment.trim())
		.filter(Boolean)
		.join('/');
}

function parentCategoryPath(category: string): string {
	const idx = category.lastIndexOf('/');
	return idx > 0 ? category.slice(0, idx) : '';
}

function collectAllCategories(explicit: readonly string[], prompts: readonly PersonalPrompt[]): string[] {
	const set = new Set<string>();
	const addWithAncestors = (raw: string) => {
		const norm = normalizeCategoryPath(raw);
		if (!norm) { return; }
		const parts = norm.split('/');
		for (let i = 1; i <= parts.length; i++) {
			set.add(parts.slice(0, i).join('/'));
		}
	};
	for (const c of explicit) { addWithAncestors(c); }
	for (const p of prompts) { addWithAncestors(p.category); }
	return [...set].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function isSameOrDescendant(target: string, ancestor: string): boolean {
	return target === ancestor || target.startsWith(ancestor + '/');
}

function replaceCategoryPrefix(target: string, oldPrefix: string, newPrefix: string): string {
	if (target === oldPrefix) { return newPrefix; }
	if (target.startsWith(oldPrefix + '/')) {
		return newPrefix ? newPrefix + target.slice(oldPrefix.length) : target.slice(oldPrefix.length + 1);
	}
	return target;
}

interface ImportPayload {
	categories?: string[];
	prompts?: Array<Partial<PersonalPrompt>>;
}

async function mergePersonalLibrary(context: vscode.ExtensionContext, payload: ImportPayload): Promise<{ added: number; total: number }> {
	const currentPrompts = context.globalState.get<PersonalPrompt[]>(libraryKey, []);
	const currentCategories = context.globalState.get<string[]>(categoriesKey, []);
	const existingIds = new Set(currentPrompts.map(item => item.id));
	const nextPrompts = [...currentPrompts];
	let added = 0;
	for (const item of payload.prompts ?? []) {
		const title = typeof item.title === 'string' ? item.title.trim() : '';
		const body = typeof item.body === 'string' ? item.body : '';
		if (!title || !body.trim()) { continue; }
		const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : randomUUID();
		if (existingIds.has(id)) { continue; }
		existingIds.add(id);
		nextPrompts.push({
			id,
			title,
			category: normalizeCategoryPath(typeof item.category === 'string' ? item.category : ''),
			body,
		});
		added++;
	}
	const nextCategories = collectAllCategories(
		[...currentCategories, ...(payload.categories ?? [])],
		nextPrompts,
	);
	await context.globalState.update(libraryKey, nextPrompts);
	await context.globalState.update(categoriesKey, nextCategories);
	return { added, total: nextPrompts.length };
}

async function consumePendingLibraryImports(context: vscode.ExtensionContext): Promise<void> {
	const dir = path.join(os.homedir(), '.aexus-code');
	let files: string[];
	try {
		files = (await fs.readdir(dir)).filter(name => /^library-import-.+\.json$/i.test(name)).sort();
	} catch {
		return;
	}
	for (const name of files) {
		const fullPath = path.join(dir, name);
		try {
			const payload = JSON.parse(await fs.readFile(fullPath, 'utf8')) as ImportPayload;
			await mergePersonalLibrary(context, payload);
			await fs.rm(fullPath, { force: true });
		} catch (error) {
			console.warn('Aexus Library import failed for', name, error);
		}
	}
}

export function registerSecretaryDocs(context: vscode.ExtensionContext): void {
	let panel: vscode.WebviewPanel | undefined;
	void consumePendingLibraryImports(context);

	context.subscriptions.push(vscode.commands.registerCommand('aexus.agentEngines.importPersonalPrompts', async (payload: ImportPayload) => {
		const result = await mergePersonalLibrary(context, payload ?? {});
		if (panel) {
			const library = context.globalState.get<PersonalPrompt[]>(libraryKey, []);
			const categories = collectAllCategories(context.globalState.get<string[]>(categoriesKey, []), library);
			void panel.webview.postMessage({ library, categories });
		}
		return result;
	}));

	context.subscriptions.push(vscode.commands.registerCommand('aexus.agentEngines.secretaryDocs', async () => {
		await consumePendingLibraryImports(context);
		const getLibrary = () => context.globalState.get<PersonalPrompt[]>(libraryKey, []).map(item => ({
			...item,
			category: normalizeCategoryPath(item.category),
		}));
		const getCategories = (items: readonly PersonalPrompt[]) =>
			collectAllCategories(context.globalState.get<string[]>(categoriesKey, []), items);

		if (panel) {
			const items = getLibrary();
			panel.reveal(panel.viewColumn);
			void panel.webview.postMessage({
				library: items,
				categories: getCategories(items),
				coordinatorPrompt: renderCoordinatorPrompt(context.extensionPath),
				windowId: process.pid,
			});
			return;
		}
		const [helpRaw, html] = await Promise.all([
			fs.readFile(context.asAbsolutePath('bin/ade-api.json'), 'utf8'),
			fs.readFile(context.asAbsolutePath('resources/secretaryDocs.html'), 'utf8'),
		]);
		const help = JSON.parse(helpRaw);
		const render = (value: string) => secretaryPrompt(context.extensionPath, '', value);
		const saved = context.globalState.get<string>(secretaryTemplateKey, defaultSecretaryTemplate);
		const initialLibrary = getLibrary();
		const initialCategories = getCategories(initialLibrary);
		const data = JSON.stringify({
			library: initialLibrary,
			categories: initialCategories,
			help,
			saved,
			defaults: defaultSecretaryTemplate,
			prompt: render(saved),
			coordinatorPrompt: renderCoordinatorPrompt(context.extensionPath),
			windowId: process.pid,
		}).replaceAll('<', '\\u003c');
		const view = panel = vscode.window.createWebviewPanel('aexus.secretaryDocs', '图书馆', vscode.ViewColumn.Active, {
			enableScripts: true, enableFindWidget: true, localResourceRoots: [], retainContextWhenHidden: true,
		});
		view.onDidDispose(() => { panel = undefined; });
		view.onDidChangeViewState(async () => {
			if (view.active) {
				await consumePendingLibraryImports(context);
				const items = getLibrary();
				void view.webview.postMessage({
					library: items,
					categories: getCategories(items),
					coordinatorPrompt: renderCoordinatorPrompt(context.extensionPath),
					windowId: process.pid,
				});
			}
		});
		view.webview.onDidReceiveMessage(async ({ action, value, id, title, category, parent, name, target }) => {
			if (action === 'createCategory' || action === 'renameCategory' || action === 'deleteCategory') {
				try {
					const items = getLibrary();
					const cats = getCategories(items);
					if (action === 'createCategory') {
						const parentPath = normalizeCategoryPath(parent);
						const childSegment = normalizeCategoryPath(name);
						if (!childSegment) { throw Error('分类名称不能为空。'); }
						const fullPath = parentPath ? `${parentPath}/${childSegment}` : childSegment;
						if (cats.includes(fullPath)) { throw Error(`分类「${fullPath}」已存在。`); }
						const nextCats = collectAllCategories([...cats, fullPath], items);
						await context.globalState.update(categoriesKey, nextCats);
						await view.webview.postMessage({
							library: items,
							categories: nextCats,
							selectedCategory: fullPath,
							personalStatus: `已新建分类「${fullPath}」`,
						});
						return;
					}
					if (action === 'renameCategory') {
						const oldPath = normalizeCategoryPath(target);
						const newSegment = normalizeCategoryPath(name);
						if (!oldPath || !newSegment) { throw Error('请输入有效的分类名称。'); }
						const parentPath = parentCategoryPath(oldPath);
						const newPath = newSegment.includes('/') ? newSegment : (parentPath ? `${parentPath}/${newSegment}` : newSegment);
						if (newPath === oldPath) {
							await view.webview.postMessage({ library: items, categories: cats });
							return;
						}
						if (isSameOrDescendant(newPath, oldPath)) {
							throw Error('不能将分类移动到自身或子分类下。');
						}
						const nextItems = items.map(item => isSameOrDescendant(item.category, oldPath)
							? { ...item, category: replaceCategoryPrefix(item.category, oldPath, newPath) }
							: item);
						const remappedCats = cats.map(c => isSameOrDescendant(c, oldPath)
							? replaceCategoryPrefix(c, oldPath, newPath)
							: c);
						const nextCats = collectAllCategories([...remappedCats, newPath], nextItems);
						await context.globalState.update(libraryKey, nextItems);
						await context.globalState.update(categoriesKey, nextCats);
						await view.webview.postMessage({
							library: nextItems,
							categories: nextCats,
							selectedCategory: newPath,
							personalStatus: `已重命名为「${newPath}」`,
						});
						return;
					}
					if (action === 'deleteCategory') {
						const oldPath = normalizeCategoryPath(target);
						if (!oldPath) { return; }
						const fallbackParent = parentCategoryPath(oldPath);
						const nextItems = items.map(item => isSameOrDescendant(item.category, oldPath)
							? { ...item, category: fallbackParent }
							: item);
						const nextCats = collectAllCategories(
							cats.filter(c => !isSameOrDescendant(c, oldPath)),
							nextItems,
						);
						await context.globalState.update(libraryKey, nextItems);
						await context.globalState.update(categoriesKey, nextCats);
						await view.webview.postMessage({
							library: nextItems,
							categories: nextCats,
							selectedCategory: fallbackParent || null,
							personalStatus: fallbackParent
								? `已移除分类「${oldPath}」，提示词已移至「${fallbackParent}」`
								: `已移除分类「${oldPath}」，提示词已移至未分类`,
						});
						return;
					}
				} catch (error) {
					const items = getLibrary();
					await view.webview.postMessage({
						library: items,
						categories: getCategories(items),
						personalError: error instanceof Error ? error.message : String(error),
					});
				}
				return;
			}
			if (action === 'savePersonal' || action === 'deletePersonal' || action === 'copyPersonal') {
				try {
					const items = getLibrary();
					const current = items.find(item => item.id === id);
					if (!current && (action !== 'savePersonal' || id)) { throw Error('这条提示词已被删除。'); }
					if (action === 'copyPersonal' && current) {
						await vscode.env.clipboard.writeText(current.body);
						await view.webview.postMessage({ personalStatus: '已复制正文', copiedId: id });
						return;
					}
					const next = items.filter(item => item !== current);
					let savedCategory = current?.category ?? '';
					if (action === 'savePersonal') {
						if (!title?.trim() || !value?.trim()) { throw Error('请填写标题和正文。'); }
						savedCategory = normalizeCategoryPath(category);
						next.unshift({ id: current?.id ?? randomUUID(), title: title.trim(), category: savedCategory, body: value });
					}
					const nextCats = collectAllCategories(
						[...context.globalState.get<string[]>(categoriesKey, []), savedCategory],
						next,
					);
					await context.globalState.update(libraryKey, next);
					await context.globalState.update(categoriesKey, nextCats);
					await view.webview.postMessage({
						library: next,
						categories: nextCats,
						selectedCategory: action === 'savePersonal' ? (savedCategory || null) : undefined,
						personalStatus: action === 'savePersonal' ? '已保存' : '已删除',
						action,
					});
				} catch (error) {
					const items = getLibrary();
					await view.webview.postMessage({
						library: items,
						categories: getCategories(items),
						personalError: error instanceof Error ? error.message : String(error),
					});
				}
				return;
			}
			if (typeof value !== 'string') { return; }
			try {
				if (action === 'copyText') {
					await vscode.env.clipboard.writeText(value);
					await view.webview.postMessage({ copiedText: value });
				} else if (action === 'save') {
					if (!value.trim()) { throw Error('提示词不能为空'); }
					if (/^用户请求：[ \t]*$/m.test(value)) { throw Error('末尾的「用户请求：」由系统自动添加，请移除重复行'); }
					await context.globalState.update(secretaryTemplateKey, value === defaultSecretaryTemplate ? undefined : value);
					await view.webview.postMessage({ saved: value, prompt: render(value) });
				} else if (action === 'preview') {
					await view.webview.postMessage({ prompt: render(value) });
				} else if (action === 'copy') {
					await vscode.env.clipboard.writeText(render(value));
					await view.webview.postMessage({ copied: true });
				}
			} catch (error) {
				await view.webview.postMessage({ error: String(error) });
			}
		});
		view.webview.html = html.replaceAll('{{nonce}}', randomUUID()).replace('{{data}}', () => data);
	}));
}
