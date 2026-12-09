/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { AdeGlassSelect, buildModelGlassSelectItem } from '../../browser/adeGlassSelect.js';

suite('AdeGlassSelect & Zero Native Select Suite', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createTestRoot(): HTMLElement {
		const root = append(mainWindow.document.body, $('div.ade-glass-select-test-root'));
		root.style.position = 'relative';
		root.style.width = '1200px';
		root.style.height = '800px';
		store.add(toDisposable(() => root.remove()));
		return root;
	}

	test('1. buildModelGlassSelectItem classifies all 12 vendor groups while preserving rawModelId verbatim', () => {
		const cases: ReadonlyArray<{ readonly raw: string; readonly expectedGroup: string }> = [
			{ raw: 'anthropic/claude-sonnet-4-6', expectedGroup: 'Anthropic' },
			{ raw: 'claude-opus-4-5', expectedGroup: 'Anthropic' },
			{ raw: 'openai/gpt-5.4', expectedGroup: 'OpenAI' },
			{ raw: 'o3', expectedGroup: 'OpenAI' },
			{ raw: 'google/gemini-3.1-pro', expectedGroup: 'Google' },
			{ raw: 'deepseek/deepseek-reasoner', expectedGroup: 'DeepSeek' },
			{ raw: 'qwen/qwen3-coder-plus', expectedGroup: 'Qwen' },
			{ raw: 'moonshot/kimi-k2.5', expectedGroup: 'Moonshot' },
			{ raw: 'zhipu/glm-5', expectedGroup: 'Zhipu' },
			{ raw: 'minimax/MiniMax-M1', expectedGroup: 'MiniMax' },
			{ raw: 'xai/grok-4.5', expectedGroup: 'xAI' },
			{ raw: 'meta-llama/llama-4-maverick', expectedGroup: 'Meta' },
			{ raw: 'mistralai/codestral-latest', expectedGroup: 'Mistral' },
			{ raw: 'internal-finetune-70b-v2', expectedGroup: 'Custom' },
		];

		for (const c of cases) {
			const item = buildModelGlassSelectItem(c.raw);
			assert.strictEqual(item.value, c.raw, `value must remain 100% identical for ${c.raw}`);
			assert.strictEqual(item.group, c.expectedGroup, `expected group ${c.expectedGroup} for ${c.raw}`);
			assert.ok(item.label.length > 0);
			assert.ok(item.description && item.description.length > 0);
		}
	});

	test('2. Model search filtering, vendor group headers, auto >=8 search threshold, and orphan-free disposal', () => {
		const root = createTestRoot();
		const modelIds = [
			'anthropic/claude-sonnet-4-6',
			'anthropic/claude-haiku-4-5',
			'openai/gpt-5.3-codex',
			'openai/o3',
			'deepseek/deepseek-reasoner',
			'google/gemini-3.1-pro',
			'qwen/qwen3-coder-plus',
			'zhipu/glm-5',
			'local-custom-ckpt',
		];

		const select = store.add(new AdeGlassSelect({
			container: root,
			portalContainer: root,
			items: modelIds.map(id => buildModelGlassSelectItem(id)),
			value: 'anthropic/claude-sonnet-4-6',
		}));

		assert.strictEqual(root.querySelectorAll('select').length, 0);
		select.open();

		const portal = root.querySelector<HTMLElement>('[data-ade-select-portal="true"]');
		assert.ok(portal, 'Portal should mount on portalContainer');
		assert.strictEqual(portal.style.position, 'fixed');
		assert.strictEqual(portal.style.zIndex, '10050');

		// >= 8 items automatically renders search input
		const searchInput = portal.querySelector<HTMLInputElement>('[data-ade-select-search="true"]');
		assert.ok(searchInput, 'Search input must auto-enable when items.length >= 8');

		const initialGroups = [...portal.querySelectorAll<HTMLElement>('[data-ade-select-group]')].map(el => el.dataset.adeSelectGroup);
		assert.deepStrictEqual(initialGroups, ['Anthropic', 'OpenAI', 'DeepSeek', 'Google', 'Qwen', 'Zhipu', 'Custom']);

		// Filter by keyword "deepseek"
		searchInput.value = 'deepseek';
		searchInput.dispatchEvent(new mainWindow.Event('input', { bubbles: true }));

		const filteredGroups = [...portal.querySelectorAll<HTMLElement>('[data-ade-select-group]')].map(el => el.dataset.adeSelectGroup);
		assert.deepStrictEqual(filteredGroups, ['DeepSeek']);
		const filteredOptions = [...portal.querySelectorAll<HTMLButtonElement>('[data-ade-select-option]')];
		assert.strictEqual(filteredOptions.length, 1);
		assert.strictEqual(filteredOptions[0].dataset.adeSelectOption, 'deepseek/deepseek-reasoner');

		// Click filtered option -> value preserves exact raw ID
		filteredOptions[0].click();
		assert.strictEqual(select.value, 'deepseek/deepseek-reasoner');
		assert.strictEqual((select.triggerEl as unknown as { value: string }).value, 'deepseek/deepseek-reasoner');
		assert.strictEqual(root.querySelectorAll('[data-ade-select-portal="true"]').length, 0, 'Portal must unmount after selection');

		// Re-open and dispose directly -> zero orphan portal nodes
		select.open();
		assert.strictEqual(root.querySelectorAll('[data-ade-select-portal="true"]').length, 1);
		select.dispose();
		assert.strictEqual(root.querySelectorAll('[data-ade-select-portal="true"]').length, 0, 'Zero orphan portal after dispose');
	});
});
