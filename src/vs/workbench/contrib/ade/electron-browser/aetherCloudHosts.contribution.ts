/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ADE_CLOUD_HOST_BACKEND_CHANNEL_NAME, IAdeCloudHostBackendService } from '../../../../platform/ade/common/adeCloudHosts.js';
import { AdeCloudHostBackendChannelClient } from '../../../../platform/ade/common/adeCloudHostsIpc.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';

class NativeAdeCloudHostBackendService extends AdeCloudHostBackendChannelClient {
	constructor(@IMainProcessService mainProcessService: IMainProcessService) {
		super(mainProcessService.getChannel(ADE_CLOUD_HOST_BACKEND_CHANNEL_NAME));
	}
}

registerSingleton(IAdeCloudHostBackendService, NativeAdeCloudHostBackendService, InstantiationType.Delayed);
