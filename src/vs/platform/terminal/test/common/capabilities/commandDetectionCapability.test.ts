/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { NullLogService } from '../../../../log/common/log.js';
import { CommandDetectionCapability } from '../../../common/capabilities/commandDetectionCapability.js';
import { PartialTerminalCommand } from '../../../common/capabilities/commandDetection/terminalCommand.js';
import type { IBuffer, IBufferCell, IBufferLine, IMarker, Terminal } from '@xterm/headless';

interface IMockTerminalHarness {
	readonly terminal: Terminal;
	setCursor(baseY: number, cursorY: number, cursorX?: number, totalLines?: number): void;
	evictMarkerToScrollback(marker: IMarker | undefined): void;
}

function createMockTerminal(store: Pick<DisposableStore, 'add'>, initial?: { baseY?: number; cursorY?: number; cursorX?: number; rows?: number; cols?: number; totalLines?: number }): IMockTerminalHarness {
	let cols = initial?.cols ?? 80;
	let rows = initial?.rows ?? 24;
	let baseY = initial?.baseY ?? 0;
	let cursorY = initial?.cursorY ?? 0;
	let cursorX = initial?.cursorX ?? 0;
	let totalLines = initial?.totalLines ?? Math.max(rows, baseY + cursorY + 1);
	let nextMarkerId = 1;

	const onResize = store.add(new Emitter<{ cols: number; rows: number }>());
	const onCursorMove = store.add(new Emitter<void>());
	const onData = store.add(new Emitter<string>());
	const onLineFeed = store.add(new Emitter<void>());
	const onWriteParsed = store.add(new Emitter<void>());

	const emptyLine: IBufferLine = {
		length: cols,
		isWrapped: false,
		getCell: () => undefined,
		translateToString: () => '',
	};

	const nullCell = new class extends mock<IBufferCell>() { };

	const buffer: IBuffer = {
		type: 'normal',
		get cursorY() { return cursorY; },
		get cursorX() { return cursorX; },
		get viewportY() { return baseY; },
		get baseY() { return baseY; },
		get length() { return totalLines; },
		getLine: (y: number) => (y >= 0 && y < totalLines ? emptyLine : undefined),
		getNullCell: () => nullCell,
	};

	const registerMarker = (cursorYOffset: number = 0): IMarker | undefined => {
		const targetLine = baseY + cursorY + cursorYOffset;
		if (targetLine < 0 || targetLine >= totalLines) {
			return undefined;
		}
		const onDispose = store.add(new Emitter<void>());
		let line = targetLine;
		let isDisposed = false;
		const marker: IMarker & { __evict(): void } = {
			id: nextMarkerId++,
			get line() { return line; },
			get isDisposed() { return isDisposed; },
			onDispose: onDispose.event,
			dispose: () => {
				if (!isDisposed) {
					isDisposed = true;
					line = -1;
					onDispose.fire();
				}
			},
			__evict: () => {
				isDisposed = true;
				line = -1;
			},
		};
		return marker;
	};

	const terminal = {
		get cols() { return cols; },
		get rows() { return rows; },
		options: { scrollOnEraseInDisplay: false },
		buffer: {
			normal: buffer,
			active: buffer,
			alternate: buffer,
			onBufferChange: store.add(new Emitter<IBuffer>()).event,
		},
		parser: {
			registerCsiHandler: () => ({ dispose: () => { } }),
			registerOscHandler: () => ({ dispose: () => { } }),
			registerDcsHandler: () => ({ dispose: () => { } }),
			registerEscHandler: () => ({ dispose: () => { } }),
		},
		unicode: {
			activeVersion: '11',
			versions: ['6', '11'],
			register: () => { },
			getStringCellWidth: (str: string) => str.length,
		},
		onResize: onResize.event,
		onCursorMove: onCursorMove.event,
		onData: onData.event,
		onLineFeed: onLineFeed.event,
		onWriteParsed: onWriteParsed.event,
		registerMarker,
		resize: (nextCols: number, nextRows: number) => {
			cols = nextCols;
			rows = nextRows;
			onResize.fire({ cols, rows });
		},
	} as unknown as Terminal;

	return {
		terminal,
		setCursor: (nextBaseY: number, nextCursorY: number, nextCursorX: number = 0, nextTotalLines?: number) => {
			baseY = nextBaseY;
			cursorY = nextCursorY;
			cursorX = nextCursorX;
			totalLines = nextTotalLines ?? Math.max(rows, baseY + cursorY + 1);
		},
		evictMarkerToScrollback: (marker: IMarker | undefined) => {
			(marker as (IMarker & { __evict?: () => void }) | undefined)?.__evict?.();
		},
	};
}

suite('CommandDetectionCapability (serialize & deserialize)', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('preserves in-flight executingCommand across serialize and deserialize', () => {
		const sourceTerm = createMockTerminal(store, { baseY: 10, cursorY: 4, cursorX: 2 });
		const sourceCap = store.add(new CommandDetectionCapability(sourceTerm.terminal, new NullLogService()));
		sourceCap.setCwd('/Users/djf/kali-notes');
		sourceCap.handlePromptStart();
		sourceCap.handleCommandStart();
		sourceCap.setCommandLine('ssh djf@bupt208', true);
		sourceCap.handleCommandExecuted();

		assert.strictEqual(sourceCap.executingCommand, 'ssh djf@bupt208');
		const serialized = sourceCap.serialize();
		assert.strictEqual(serialized.commands.length, 1);
		assert.strictEqual(serialized.commands[0].endLine, undefined);
		assert.strictEqual(serialized.commands[0].command, 'ssh djf@bupt208');

		const targetTerm = createMockTerminal(store, { baseY: 10, cursorY: 4, cursorX: 0 });
		const targetCap = store.add(new CommandDetectionCapability(targetTerm.terminal, new NullLogService()));
		targetCap.deserialize(serialized);

		assert.strictEqual(targetCap.commands.length, 0);
		assert.strictEqual(targetCap.executingCommand, 'ssh djf@bupt208');
		assert.strictEqual(targetCap.cwd, '/Users/djf/kali-notes');
	});

	test('falls back to buffer top line 0 marker when an executed partial command overflows scrollback', () => {
		const sourceTerm = createMockTerminal(store, { baseY: 0, cursorY: 2, cursorX: 4 });
		const sourceCap = store.add(new CommandDetectionCapability(sourceTerm.terminal, new NullLogService()));
		sourceCap.setCwd('/Users/djf/kali-notes');
		sourceCap.handlePromptStart();
		sourceCap.handleCommandStart();
		sourceCap.setCommandLine('ssh djf@bupt208', true);
		sourceCap.handleCommandExecuted();

		// Simulate 2,000 lines of SSH session output scrolling the original prompt & start markers out of scrollback
		sourceTerm.evictMarkerToScrollback(sourceCap.currentCommand.promptStartMarker);
		sourceTerm.evictMarkerToScrollback(sourceCap.currentCommand.commandStartMarker);
		sourceTerm.evictMarkerToScrollback(sourceCap.currentCommand.commandExecutedMarker);
		sourceTerm.setCursor(1000, 23, 0, 1024);

		const serialized = sourceCap.serialize();
		assert.strictEqual(serialized.commands.length, 1);
		assert.strictEqual(serialized.commands[0].startLine, -1);
		assert.strictEqual(serialized.commands[0].executedLine, -1);
		assert.strictEqual(serialized.commands[0].command, 'ssh djf@bupt208');

		const restoredTerm = createMockTerminal(store, { baseY: 1000, cursorY: 23, cursorX: 0, totalLines: 1024 });
		const restoredCap = store.add(new CommandDetectionCapability(restoredTerm.terminal, new NullLogService()));
		restoredCap.deserialize(serialized);

		assert.strictEqual(restoredCap.executingCommand, 'ssh djf@bupt208');
		assert.strictEqual(restoredCap.currentCommand.commandStartMarker?.line, 0);
		assert.ok(restoredCap.currentCommand.commandExecutedMarker);

		// A second reload cycle must continue preserving the running command
		const reserialized = restoredCap.serialize();
		const secondTerm = createMockTerminal(store, { baseY: 1000, cursorY: 23, cursorX: 0, totalLines: 1024 });
		const secondCap = store.add(new CommandDetectionCapability(secondTerm.terminal, new NullLogService()));
		secondCap.deserialize(reserialized);
		assert.strictEqual(secondCap.executingCommand, 'ssh djf@bupt208');

		// Unexecuted idle prompt that overflowed scrollback must still be ignored cleanly
		const idleTerm = createMockTerminal(store, { baseY: 100, cursorY: 10, totalLines: 124 });
		const idleCap = store.add(new CommandDetectionCapability(idleTerm.terminal, new NullLogService()));
		idleCap.deserialize({
			isWindowsPty: false,
			hasRichCommandDetection: true,
			commands: [{
				promptStartLine: -1,
				startLine: -1,
				startX: 0,
				endLine: undefined,
				executedLine: undefined,
				executedX: undefined,
				command: '',
				commandLineConfidence: 'low',
				isTrusted: true,
				cwd: '/Users/djf',
				exitCode: undefined,
				commandStartLineContent: undefined,
				timestamp: 0,
				duration: 0,
				markProperties: undefined,
				id: 'idle-1',
			}],
			promptInputModel: undefined,
		});
		assert.strictEqual(idleCap.executingCommand, undefined);
		assert.strictEqual(idleCap.currentCommand.commandStartMarker, undefined);
	});

	test('enforces isCommandStorageDisabled gate for PartialTerminalCommand and CommandDetectionCapability', () => {
		const term = createMockTerminal(store, { baseY: 0, cursorY: 1, cursorX: 0 });
		const partial = new PartialTerminalCommand(term.terminal, 'cmd-1');
		partial.commandStartMarker = term.terminal.registerMarker(0);
		partial.commandExecutedMarker = term.terminal.registerMarker(0);
		partial.command = 'ssh root@secret-host';
		partial.commandLineConfidence = 'high';

		const redactedPartial = partial.serialize('/Users/djf', true);
		assert.strictEqual(redactedPartial?.command, '');
		assert.strictEqual(redactedPartial?.commandLineConfidence, 'low');

		const allowedPartial = partial.serialize('/Users/djf', false);
		assert.strictEqual(allowedPartial?.command, 'ssh root@secret-host');
		assert.strictEqual(allowedPartial?.commandLineConfidence, 'high');

		// Gate enabled on source capability before serialize()
		const sourceCap = store.add(new CommandDetectionCapability(term.terminal, new NullLogService()));
		sourceCap.setIsCommandStorageDisabled();
		sourceCap.handlePromptStart();
		sourceCap.handleCommandStart();
		sourceCap.setCommandLine('ssh root@secret-host', true);
		sourceCap.handleCommandExecuted();

		const serializedDisabled = sourceCap.serialize();
		assert.strictEqual(serializedDisabled.commands.length, 1);
		assert.strictEqual(serializedDisabled.commands[0].command, '');

		const targetTerm1 = createMockTerminal(store, { baseY: 0, cursorY: 1 });
		const targetCap1 = store.add(new CommandDetectionCapability(targetTerm1.terminal, new NullLogService()));
		targetCap1.deserialize(serializedDisabled);
		assert.strictEqual(targetCap1.executingCommand, undefined);

		// Gate enabled on target capability before deserialize()
		const targetTerm2 = createMockTerminal(store, { baseY: 0, cursorY: 1 });
		const targetCap2 = store.add(new CommandDetectionCapability(targetTerm2.terminal, new NullLogService()));
		targetCap2.setIsCommandStorageDisabled();
		targetCap2.deserialize({
			isWindowsPty: false,
			hasRichCommandDetection: true,
			commands: [allowedPartial!],
			promptInputModel: undefined,
		});
		assert.strictEqual(targetCap2.executingCommand, undefined);
	});
});
