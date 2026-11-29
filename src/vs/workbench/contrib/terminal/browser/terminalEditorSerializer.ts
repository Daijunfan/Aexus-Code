/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Schemas } from '../../../../base/common/network.js';
import { isNumber, isObject } from '../../../../base/common/types.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { TitleEventSource } from '../../../../platform/terminal/common/terminal.js';
import { IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { ISerializedTerminalEditorInput, ITerminalEditorService, ITerminalInstance, type IDeserializedTerminalEditorInput } from './terminal.js';
import { TerminalEditorInput } from './terminalEditorInput.js';

export class TerminalInputSerializer implements IEditorSerializer {
	constructor(
		@ITerminalEditorService private readonly _terminalEditorService: ITerminalEditorService
	) { }

	public canSerialize(editorInput: TerminalEditorInput): editorInput is TerminalEditorInput & { readonly terminalInstance: ITerminalInstance } {
		return isNumber(editorInput.terminalInstance?.persistentProcessId) && editorInput.terminalInstance.shouldPersist;
	}

	public serialize(editorInput: TerminalEditorInput): string | undefined {
		if (!this.canSerialize(editorInput)) {
			return;
		}
		return JSON.stringify(this._toJson(editorInput.terminalInstance));
	}

	public deserialize(instantiationService: IInstantiationService, serializedEditorInput: string): EditorInput | undefined {
		const editorInput = JSON.parse(serializedEditorInput) as unknown;
		if (!isDeserializedTerminalEditorInput(editorInput)) {
			throw new Error(`Could not revive terminal editor input, ${editorInput}`);
		}
		return this._terminalEditorService.reviveInput(editorInput);
	}

	private _toJson(instance: ITerminalInstance): ISerializedTerminalEditorInput {
		const attach = instance.shellLaunchConfig.attachPersistentProcess;
		const rawCwd = instance.cwd || instance.shellLaunchConfig.cwd || attach?.cwd;
		const serializedCwd = typeof rawCwd === 'string'
			? rawCwd
			: (rawCwd ? (rawCwd.scheme === Schemas.file ? rawCwd.fsPath : rawCwd.toString()) : '');
		return {
			id: instance.persistentProcessId!,
			pid: instance.processId || 0,
			title: instance.staticTitle || instance.title,
			titleSource: instance.staticTitle ? TitleEventSource.Api : instance.titleSource,
			cwd: serializedCwd,
			icon: instance.icon,
			color: instance.color,
			hasChildProcesses: instance.hasChildProcesses,
			isFeatureTerminal: instance.shellLaunchConfig.isFeatureTerminal ?? attach?.isFeatureTerminal,
			hideFromUser: instance.shellLaunchConfig.hideFromUser ?? attach?.hideFromUser,
			reconnectionProperties: instance.shellLaunchConfig.reconnectionProperties ?? attach?.reconnectionProperties,
			shellIntegrationNonce: instance.shellIntegrationNonce,
			hostLabel: instance.shellLaunchConfig.hostLabel ?? attach?.hostLabel,
			hostOs: instance.shellLaunchConfig.hostOs ?? attach?.hostOs,
			hostDistribution: instance.shellLaunchConfig.hostDistribution ?? attach?.hostDistribution,
			isRemotePty: instance.shellLaunchConfig.isRemotePty ?? attach?.isRemotePty,
			executable: instance.shellLaunchConfig.executable ?? attach?.executable,
			args: instance.shellLaunchConfig.args ?? attach?.args
		};
	}
}

function isDeserializedTerminalEditorInput(obj: unknown): obj is IDeserializedTerminalEditorInput {
	return isObject(obj) && 'id' in obj && 'pid' in obj;
}
