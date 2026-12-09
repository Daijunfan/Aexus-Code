import { AETHER_CHANNEL, IAetherConnection } from '../../../../platform/ade/common/aetherTransport.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';

import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IAetherWorkbench } from '../browser/aetherWorkbench.js';

class RestoreAetherChats {
	constructor(@IAetherWorkbench _workbench: IAetherWorkbench) {}
}
registerWorkbenchContribution2('workbench.contrib.aether.restoreChat', RestoreAetherChats, WorkbenchPhase.BlockRestore);

class DesktopAetherConnection implements IAetherConnection {
	declare readonly _serviceBrand: undefined;
	readonly channel;
	constructor(@IMainProcessService ipc: IMainProcessService) { this.channel = ipc.getChannel(AETHER_CHANNEL); }
}
registerSingleton(IAetherConnection, DesktopAetherConnection, InstantiationType.Delayed);
