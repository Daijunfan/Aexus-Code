import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IURLHandler, IURLService } from '../../../../platform/url/common/url.js';
import { IWorkbenchModeService } from '../../../services/workbenchMode/common/workbenchMode.js';
import { IAdeEditorService } from '../common/ade.js';
import { AETHER_CHANNEL, IAetherConnection } from '../../../../platform/ade/common/aetherTransport.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';

import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IAetherWorkbench } from '../browser/aetherWorkbench.js';

class RestoreAetherChats extends Disposable implements IURLHandler {
	constructor(
		@IAetherWorkbench private readonly aether: IAetherWorkbench,
		@IAdeEditorService private readonly editors: IAdeEditorService,
		@IWorkbenchModeService private readonly modes: IWorkbenchModeService,
		@IProductService private readonly product: IProductService,
		@IURLService urls: IURLService,
	) {
		super();
		this._register(urls.registerHandler(this));
	}
	async handleURL(uri: URI): Promise<boolean> {
		if (uri.scheme !== this.product.urlProtocol || uri.authority !== 'aether' || uri.query || uri.fragment) { return false; }
		const match = /^\/project\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/.exec(uri.path);
		if (!match) { return false; }
		if (await this.aether.revealExistingProject(match[1])) {
			this.modes.setMode('ade');
			await this.editors.openProjectPage(match[1]);
		}
		return true;
	}
}
registerWorkbenchContribution2('workbench.contrib.aether.restoreChat', RestoreAetherChats, WorkbenchPhase.BlockRestore);

class DesktopAetherConnection implements IAetherConnection {
	declare readonly _serviceBrand: undefined;
	readonly channel;
	constructor(@IMainProcessService ipc: IMainProcessService) { this.channel = ipc.getChannel(AETHER_CHANNEL); }
}
registerSingleton(IAetherConnection, DesktopAetherConnection, InstantiationType.Delayed);
