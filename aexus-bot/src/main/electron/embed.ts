import { protocol } from 'electron'

export {
  createEmbeddedBotHost,
  type EmbeddedBotHost,
  type EmbeddedBotHostOptions,
} from './host'

let mediaSchemeRegistered = false

export function registerAgentsMediaScheme(): void {
  if (mediaSchemeRegistered) return
  mediaSchemeRegistered = true
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'agents-media',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ])
}
