import { getWebClientId as getTransportWebClientId } from './transport'

/** Read the active Web client ID owned by `web/transport.ts` (including rotated IDs and memory fallback). */
export function getWebClientId(): string {
  return getTransportWebClientId()
}
