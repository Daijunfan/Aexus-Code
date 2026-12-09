import type { IChannel } from '../../../base/parts/ipc/common/ipc.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';

/** Desktop binds this channel in electron-browser. The browser layer never imports Electron. */
export const AETHER_CHANNEL = 'aether.integration.v1';
export const IAetherConnection = createDecorator<IAetherConnection>('aetherConnection');
export interface IAetherConnection {
	readonly _serviceBrand: undefined;
	readonly channel: IChannel;
}
