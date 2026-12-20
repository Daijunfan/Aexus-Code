import { registerDomain } from '../core/dispatch/registry'
import { cloudHostsDomain } from './cloud-hosts'
import { employeesSessionsDomain } from './employees-sessions'
import { messagingChannelsDomain } from './messaging-channels'
import { pluginsDomain } from './plugins'
import { viewsUiDomain } from './views-ui'
import { visualGovernanceDomain } from './visual-governance'
import { workersDomain } from './workers'
import { workspaceFilesDomain } from './workspace-files'

let registered = false

/**
 * Register every modular Core domain once.
 * Adding a new capability domain only requires a new module here + its shared schema.
 */
import {chatsDomain} from './chats'
export function registerAllDomains(): void {
  registerDomain(chatsDomain)
  if (registered) return
  registered = true
  registerDomain(visualGovernanceDomain)
  registerDomain(cloudHostsDomain)
  registerDomain(pluginsDomain)
  registerDomain(workersDomain)
  registerDomain(workspaceFilesDomain)
  registerDomain(viewsUiDomain)
  registerDomain(messagingChannelsDomain)
  registerDomain(employeesSessionsDomain)
}
