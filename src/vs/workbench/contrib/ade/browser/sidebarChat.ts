/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ServiceCollection } from '../../../../platform/instantiation/common/serviceCollection.js';
import { editorBackground } from '../../../../platform/theme/common/colorRegistry.js';
import { SIDE_BAR_BACKGROUND, SIDE_BAR_FOREGROUND } from '../../../common/theme.js';
import { ChatContextKeys } from '../../chat/common/actions/chatContextKeys.js';
import { ChatAgentLocation, ChatModeKind } from '../../chat/common/constants.js';
import { ChatWidget } from '../../chat/browser/widget/chatWidget.js';

export function createSidebarChat(store: DisposableStore, instantiationService: IInstantiationService, contextKeyService: IContextKeyService, viewId: string, host: HTMLElement): ChatWidget {
	const scopedContext = store.add(contextKeyService.createScoped(host));
	ChatContextKeys.inChatEditor.bindTo(scopedContext).set(false);
	const scopedInstantiation = store.add(instantiationService.createChild(new ServiceCollection([IContextKeyService, scopedContext])));
	const widget = store.add(scopedInstantiation.createInstance(
		ChatWidget,
		ChatAgentLocation.Chat,
		{ viewId: viewId },
		{
			autoScroll: mode => mode !== ChatModeKind.Ask,
			renderFollowups: true,
			renderArtifactsWidget: false,
			supportsFileReferences: true,
			enableFind: true,
			rendererOptions: {
				renderTextEditsAsSummary: () => true,
				referencesExpandedWhenEmptyResponse: false,
				progressMessageAtBottomOfResponse: mode => mode !== ChatModeKind.Ask,
			},
			enableImplicitContext: true,
			enableWorkingSet: 'explicit',
			supportsChangingModes: true,
			enableSessionStateIndicator: true,
		},
		{
			listForeground: SIDE_BAR_FOREGROUND,
			listBackground: SIDE_BAR_BACKGROUND,
			overlayBackground: SIDE_BAR_BACKGROUND,
			inputEditorBackground: SIDE_BAR_BACKGROUND,
			resultEditorBackground: editorBackground,
		},
	));
	widget.render(host);
	return widget;
}
