/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { EditorInputCapabilities, IEditorSerializer, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { buildAdeProjectEditorUri, IAdeProjectsService, parseAdeProjectEditorUri } from '../common/ade.js';
import { onDidChangeAdeLocale } from '../common/adeLocalization.js';

function normalizeProjectIdInput(raw: string): string {
	const trimmed = String(raw || '').trim();
	if (trimmed.startsWith('ade-project://')) {
		try {
			return parseAdeProjectEditorUri(URI.parse(trimmed)) ?? trimmed;
		} catch {
			return trimmed;
		}
	}
	return trimmed;
}

export class AdeEngineeringEditorInput extends EditorInput {
	static readonly ID = 'workbench.input.adeEngineering';

	readonly projectId: string;
	override readonly resource: URI;

	constructor(
		rawProjectId: string,
		@IAdeProjectsService private readonly projects?: IAdeProjectsService,
	) {
		super();
		this.projectId = normalizeProjectIdInput(rawProjectId);
		this.resource = buildAdeProjectEditorUri(this.projectId);

		if (this.projects?.onDidChange) {
			this._register(this.projects.onDidChange(() => this._onDidChangeLabel.fire()));
		}
		this._register(onDidChangeAdeLocale(() => this._onDidChangeLabel.fire()));
	}

	override get typeId(): string {
		return AdeEngineeringEditorInput.ID;
	}

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.CanSplitInGroup;
	}

	override getName(): string {
		const page = this.projects?.getProjectPage?.(this.projectId);
		if (page?.name) {
			return page.name;
		}
		return this.projectId || localize('adeProjectCanvasFallbackTitle', "Aether Engineering");
	}

	override getDescription(): string | undefined {
		const folder = this.projects?.getFolderForProjectPage?.(this.projectId);
		return folder?.name;
	}

	override getIcon(): ThemeIcon {
		return Codicon.organization;
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		if (other instanceof AdeEngineeringEditorInput) {
			return other.projectId === this.projectId;
		}
		return false;
	}
}

export class AdeEngineeringEditorSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput): boolean {
		return input instanceof AdeEngineeringEditorInput && Boolean(input.projectId);
	}

	serialize(input: EditorInput): string | undefined {
		if (!(input instanceof AdeEngineeringEditorInput) || !input.projectId) {
			return undefined;
		}
		return JSON.stringify({ v: 2, projectId: input.projectId });
	}

	deserialize(instantiationService: IInstantiationService, serialized: string): EditorInput | undefined {
		if (!serialized || typeof serialized !== 'string') {
			return undefined;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(serialized);
		} catch {
			return undefined;
		}
		if (!parsed || typeof parsed !== 'object') {
			return undefined;
		}
		const rec = parsed as { readonly v?: unknown; readonly projectId?: unknown };
		if (rec.v !== 2 || typeof rec.projectId !== 'string' || !rec.projectId.trim()) {
			return undefined;
		}
		return instantiationService.createInstance(AdeEngineeringEditorInput, rec.projectId.trim());
	}
}
