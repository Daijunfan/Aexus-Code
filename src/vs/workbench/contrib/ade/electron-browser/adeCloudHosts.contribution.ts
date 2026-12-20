/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './adeRemoteEditor.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { ADE_CLOUD_HOST_BACKEND_CHANNEL_NAME, IAdeCloudHostBackendService } from '../../../../platform/ade/common/adeCloudHosts.js';
import { AdeCloudHostBackendChannelClient } from '../../../../platform/ade/common/adeCloudHostsIpc.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { IWebviewManagerService } from '../../../../platform/webview/common/webviewManagerService.js';

class NativeAdeCloudHostBackendService extends AdeCloudHostBackendChannelClient {
	constructor(@IMainProcessService mainProcessService: IMainProcessService) {
		super(mainProcessService.getChannel(ADE_CLOUD_HOST_BACKEND_CHANNEL_NAME));
	}
}

registerSingleton(IAdeCloudHostBackendService, NativeAdeCloudHostBackendService, InstantiationType.Delayed);

CommandsRegistry.registerCommand('_aexus.hasWebviewDraft', async accessor => {
	const webviews = ProxyChannel.toService<IWebviewManagerService>(accessor.get(IMainProcessService).getChannel('webview'));
	return webviews.hasUnsentDraft({ windowId: mainWindow.vscodeWindowId });
});

CommandsRegistry.registerCommand('_aexus.isPersistentAntigravityHubActive', async accessor => {
	const hub = ProxyChannel.toService<{ isActive(): Promise<boolean> }>(accessor.get(IMainProcessService).getChannel('antigravityHub'));
	return hub.isActive().catch(() => false);
});
