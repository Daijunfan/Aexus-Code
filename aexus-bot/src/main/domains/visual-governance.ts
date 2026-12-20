import type { DomainModule } from '../core/dispatch/types'
import { libraryOverview, librarySearch } from '../library'
import { notionConfig, notionFetchPage } from '../notion-connector'
import {
  approveStorageClean,
  dispatchStorageClean,
  executeStorageClean,
  listStorageApprovals,
  storageMyClean,
  storageMyUsage,
  storageRequestClean,
  storageRestore,
  storageScan,
  workspaceHealth,
} from '../storage-governance'
import { governanceMatrix, governanceRecycle, teamRadar } from '../team-governance'
import { archiveChannelMedia, captureAppView, captureChannelPost, captureEmployeeState, readCapture } from '../visual-capture'
import { buildBoardVisualCard } from '../visual-cards'

export const visualGovernanceDomain: DomainModule = {
  name: 'visual-governance',
  handlers: {
    'library.overview': ({ args: a }) => libraryOverview({ refresh: a.refresh === true }),
    'library.search': ({ args: a }) => librarySearch(a as any),
    'capture.channel-post': ({ args: a }) => captureChannelPost(a as any),
    'capture.employee-state': ({ args: a }) => captureEmployeeState(a as any),
    'capture.view': ({ args: a }) => captureAppView(a as any),
    'capture.read': ({ args: a }) => readCapture(a as any),
    'channel.archive-media': ({ args: a }) => archiveChannelMedia(a as any),
    'visual.board-card': ({ args: a }) => buildBoardVisualCard(a as any),
    'notion.config': ({ args: a }) => notionConfig(a as any),
    'notion.fetch': ({ args: a }) => notionFetchPage(a as any),
    'storage.my-usage': ({ args: a }) => storageMyUsage(a as any),
    'storage.my-clean': ({ args: a }) => storageMyClean(a as any),
    'storage.restore': ({ args: a }) => storageRestore(a as any),
    'workspace.health': ({ args: a }) => workspaceHealth(a as any),
    'storage.scan': ({ args: a }) => storageScan(a as any),
    'storage.request-clean': ({ args: a }) => storageRequestClean(a as any),
    'storage.approvals': ({ args: a }) => listStorageApprovals(a as any),
    'storage.approve': ({ args: a }) => approveStorageClean(a as any),
    'storage.execute-clean': ({ args: a }) => executeStorageClean(a as any),
    'storage.dispatch-clean': ({ args: a }) => dispatchStorageClean(a as any),
    'team.radar': ({ args: a }) => teamRadar(a as any),
    'governance.matrix': ({ args: a }) => governanceMatrix(a as any),
    'governance.recycle': ({ args: a }) => governanceRecycle(a as any),
  },
}
