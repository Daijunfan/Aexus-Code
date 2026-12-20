import crypto from 'node:crypto'
import path from 'node:path'
import { isBotChannel } from '../../shared/chat-groups'
import type { LibraryDomainId } from '../../shared/library-api'
import { APP_HOME } from '../../shared/protocol'
import type { MessageVisualCard } from '../../shared/visual-cards'
import { authorize } from '../authorization'
import { all as queryChannels } from '../channel-store'
import { listAllChannelStorage } from '../channel-storage'
import { catalogReadOnly as chatCatalog } from '../chat-group-store'
import { cloudHostTarget, listCloudHosts } from '../cloud-hosts'
import { sharedDirectory } from '../shared-directory'
import { readStoreReadOnly } from '../store'
import { executeRemote } from '../tunnel'
import { deliverVisualToConversation } from '../visual-capture'
import { formatBytes, localEmployeeWorkspace, localGroupStorageRoot } from './guard'
import { readHistory, saveHistory, walkStorageTree } from './scanner'

export async function storageScan(args: {
  domains?: LibraryDomainId[]
  includeRemote?: boolean
  hostId?: string
  top?: number
  staleDays?: number
  includeDuplicates?: boolean
  publishTo?: { conversation: string; text?: string; clientMessageId?: string }
} = {}) {
  authorize('storage.scan', args)
  const store = readStoreReadOnly()
  const top = args.top ?? 15
  const staleCutoffMs = Date.now() - Math.max(1, Number(args.staleDays ?? 14)) * 86400_000
  const selected = new Set<LibraryDomainId>(
    args.domains?.length
      ? args.domains
      : ['employees', 'privateChats', 'groupsAndChannels', 'shared', 'hosts'],
  )

  const domainReports: Record<string, any> = {}
  const recommendations: Array<{ domain: LibraryDomainId; targetPath: string; reason: string; reclaimableBytes: number; suggestedAction: string; employeeId?: string }> = []
  let grandBytes = 0
  let grandFiles = 0

  if (selected.has('employees')) {
    const perEmployee: Array<{ employeeId: string; title: string; root: string; bytes: number; files: number; reclaimableCacheBytes: number; topDirs: any[]; buildArtifacts: any[] }> = []
    let bytes = 0
    let files = 0
    for (const emp of store.sessions.filter((c) => !c.deleting)) {
      const root = localEmployeeWorkspace(emp)
      if (!root) continue
      const report = walkStorageTree(root, { top: 8, staleCutoffMs, includeDuplicates: args.includeDuplicates !== false })
      bytes += report.totalBytes
      files += report.fileCount
      perEmployee.push({
        employeeId: emp.id,
        title: emp.title,
        root,
        bytes: report.totalBytes,
        files: report.fileCount,
        reclaimableCacheBytes: report.reclaimableCacheBytes,
        topDirs: report.topDirectories.slice(0, 5),
        buildArtifacts: report.buildArtifacts.slice(0, 5),
      })
      if (report.reclaimableCacheBytes > 0) {
        recommendations.push({
          domain: 'employees',
          targetPath: root,
          employeeId: emp.id,
          reason: `${emp.title} 工作区存在可清理构建/缓存产物`,
          reclaimableBytes: report.reclaimableCacheBytes,
          suggestedAction: `可调用 storage.dispatch-clean 派发 ${emp.title} 自洁，或由 Secretary 发起授权清理`,
        })
      }
    }
    perEmployee.sort((a, b) => b.bytes - a.bytes)
    domainReports.employees = { domain: 'employees', totalBytes: bytes, totalFiles: files, employees: perEmployee }
    grandBytes += bytes
    grandFiles += files
  }

  if (selected.has('privateChats')) {
    const root = path.join(APP_HOME, 'direct')
    const workspaceRoot = path.join(APP_HOME, 'conversation-workspaces', 'direct')
    const report = walkStorageTree(root, { top, staleCutoffMs, includeDuplicates: args.includeDuplicates !== false })
    const workspaceReport = walkStorageTree(workspaceRoot, { top, staleCutoffMs, includeDuplicates: args.includeDuplicates !== false })
    const totalBytes = report.totalBytes + workspaceReport.totalBytes
    const totalFiles = report.fileCount + workspaceReport.fileCount
    domainReports.privateChats = {
      domain: 'privateChats',
      ...report,
      totalBytes,
      fileCount: totalFiles,
      workspaceAttachments: workspaceReport,
    }
    grandBytes += totalBytes
    grandFiles += totalFiles
  }

  if (selected.has('groupsAndChannels')) {
    const chatMedia = walkStorageTree(path.join(APP_HOME, 'chats', 'media'), { top, staleCutoffMs, includeDuplicates: args.includeDuplicates !== false })
    const channelMedia = walkStorageTree(path.join(APP_HOME, 'channels'), { top, staleCutoffMs, includeDuplicates: false })
    const botChannels: Array<{ id: string; name: string; kind: 'channel'; root: string; bytes: number; files: number; staleBytes: number; largestFiles: any[] }> = []
    const groups: Array<{ id: string; name: string; kind: 'group'; root: string; bytes: number; files: number; staleBytes: number; largestFiles: any[] }> = []
    const seenRoots = new Set<string>()
    let workspaceGroupBytes = 0
    let workspaceGroupFiles = 0

    for (const grp of chatCatalog().groups) {
      if (grp.bot) continue
      const root = localGroupStorageRoot(grp)
      if (!root) continue
      const norm = path.resolve(root)
      if (seenRoots.has(norm)) continue
      seenRoots.add(norm)
      const report = walkStorageTree(root, { top: 8, staleCutoffMs, includeDuplicates: false })
      workspaceGroupBytes += report.totalBytes
      workspaceGroupFiles += report.fileCount
      const entry = {
        id: grp.id,
        name: grp.name,
        root,
        bytes: report.totalBytes,
        files: report.fileCount,
        staleBytes: report.staleBytes,
        largestFiles: report.largestFiles.slice(0, 5),
      }
      if (isBotChannel(grp)) {
        botChannels.push({ ...entry, kind: 'channel' })
      } else {
        groups.push({ ...entry, kind: 'group' })
      }
      if (report.staleBytes > 0) {
        recommendations.push({
          domain: 'groupsAndChannels',
          targetPath: root,
          reason: `${isBotChannel(grp) ? '频道' : '群组'}「${grp.name}」存在超过 ${args.staleDays ?? 14} 天的历史文件/图片`,
          reclaimableBytes: report.staleBytes,
          suggestedAction: '可调用 storage.request-clean 发起用户授权清理（移入可恢复回收区）',
        })
      }
    }
    botChannels.sort((a, b) => b.bytes - a.bytes)
    groups.sort((a, b) => b.bytes - a.bytes)

    const newsChannels: Array<{ id: string; name: string; kind: 'news-channel'; root: string; bytes: number; files: number; staleBytes: number; largestFiles: any[] }> = []
    let newsChannelLocalBytes = 0
    let newsChannelLocalFiles = 0
    try {
      const storageMap = listAllChannelStorage()
      const nameById = new Map<string, string>(queryChannels('SELECT id,name FROM channels').map((r) => [String(r.id), String(r.name)]))
      for (const [cid, st] of storageMap) {
        if (st.kind !== 'local' || !st.directory) continue
        const norm = path.resolve(st.directory)
        if (seenRoots.has(norm)) continue
        seenRoots.add(norm)
        const report = walkStorageTree(st.directory, { top: 8, staleCutoffMs, includeDuplicates: false })
        newsChannelLocalBytes += report.totalBytes
        newsChannelLocalFiles += report.fileCount
        newsChannels.push({
          id: cid,
          name: nameById.get(cid) ?? cid,
          kind: 'news-channel',
          root: st.directory,
          bytes: report.totalBytes,
          files: report.fileCount,
          staleBytes: report.staleBytes,
          largestFiles: report.largestFiles.slice(0, 5),
        })
      }
      newsChannels.sort((a, b) => b.bytes - a.bytes)
    } catch {
      /* Ignore channel store scan failures when uninitialized. */
    }

    const bytes = chatMedia.totalBytes + channelMedia.totalBytes + workspaceGroupBytes + newsChannelLocalBytes
    const files = chatMedia.fileCount + channelMedia.fileCount + workspaceGroupFiles + newsChannelLocalFiles
    domainReports.groupsAndChannels = {
      domain: 'groupsAndChannels',
      totalBytes: bytes,
      totalFiles: files,
      botChannels,
      groups,
      newsChannels,
      groupMedia: chatMedia,
      channelCache: channelMedia,
    }
    if (channelMedia.staleBytes > 0) {
      recommendations.push({
        domain: 'groupsAndChannels',
        targetPath: path.join(APP_HOME, 'channels'),
        reason: `存在超过 ${args.staleDays ?? 14} 天的陈旧频道媒体缓存`,
        reclaimableBytes: channelMedia.staleBytes,
        suggestedAction: '可经用户授权后清理陈旧频道媒体缓存',
      })
    }
    grandBytes += bytes
    grandFiles += files
  }

  if (selected.has('shared')) {
    const root = sharedDirectory()
    const report = walkStorageTree(root, { top, staleCutoffMs, includeDuplicates: args.includeDuplicates !== false })
    domainReports.shared = { domain: 'shared', ...report }
    if (report.duplicateWastedBytes > 0 || report.reclaimableCacheBytes > 0) {
      recommendations.push({
        domain: 'shared',
        targetPath: root,
        reason: 'Shared 公共目录存在重复附件或缓存文件',
        reclaimableBytes: report.duplicateWastedBytes + report.reclaimableCacheBytes,
        suggestedAction: '通过 storage.request-clean 发起用户授权清理',
      })
    }
    grandBytes += report.totalBytes
    grandFiles += report.fileCount
  }

  const remoteHosts: Array<{ hostId: string; name: string; host: string; status: string; topDirectories?: Array<{ path: string; bytes: number }>; error?: string }> = []
  if (selected.has('hosts')) {
    const hosts = listCloudHosts().filter((h) => !args.hostId || h.id === args.hostId)
    for (const h of hosts) {
      const entry: (typeof remoteHosts)[number] = { hostId: h.id, name: h.name, host: h.host, status: args.includeRemote ? 'probing' : 'not-probed' }
      if (args.includeRemote || args.hostId) {
        try {
          const out = await executeRemote(cloudHostTarget(h.id), 'du -sk * 2>/dev/null | sort -rn | head -n 10', 10)
          const dirs = String(out?.stdout ?? '')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [kb, ...rest] = line.trim().split(/\s+/)
              return { path: rest.join(' '), bytes: Number(kb || 0) * 1024 }
            })
            .filter((d) => d.path)
          entry.status = 'scanned'
          entry.topDirectories = dirs
        } catch (err) {
          entry.status = 'unreachable'
          entry.error = (err as Error).message
        }
      }
      remoteHosts.push(entry)
    }
    domainReports.hosts = { domain: 'hosts', totalHosts: hosts.length, hosts: remoteHosts }
  }

  // Compute real growth trend against previous snapshot
  const history = readHistory()
  const prev = history.snapshots.at(-1)
  const snapshotDomains: Record<string, { bytes: number; files: number }> = {}
  for (const [k, v] of Object.entries(domainReports)) {
    snapshotDomains[k] = { bytes: Number(v.totalBytes ?? 0), files: Number(v.totalFiles ?? v.fileCount ?? 0) }
  }
  const trend = prev
    ? {
        previousScanAt: prev.at,
        deltaBytes: grandBytes - prev.totalBytes,
        deltaFiles: grandFiles - prev.totalFiles,
        byDomain: Object.fromEntries(
          Object.entries(snapshotDomains).map(([k, v]) => [k, v.bytes - (prev.domains[k]?.bytes ?? 0)]),
        ),
      }
    : null
  history.snapshots.push({ at: Date.now(), totalBytes: grandBytes, totalFiles: grandFiles, domains: snapshotDomains })
  saveHistory(history)

  recommendations.sort((a, b) => b.reclaimableBytes - a.reclaimableBytes)

  let published: { conversation: string; messageId: string; cardId?: string } | undefined
  if (args.publishTo) {
    const barItems = Object.entries(snapshotDomains)
      .filter(([, v]) => v.bytes > 0)
      .sort((a, b) => b[1].bytes - a[1].bytes)
      .slice(0, 7)
      .map(([domainName, stats]) => ({
        label: domainName,
        value: stats.bytes,
        display: `${formatBytes(stats.bytes)} · ${stats.files} 文件`,
        ratio: grandBytes > 0 ? stats.bytes / grandBytes : 0,
      }))
    const card: MessageVisualCard = {
      id: 'vc_' + crypto.randomUUID(),
      kind: 'data-board',
      title: '全栈存储空间巡检报告',
      subtitle: `覆盖 ${Object.keys(domainReports).length} 个存储域 · ${formatBytes(grandBytes)}`,
      icon: '💾',
      badge: `${recommendations.length} 项优化建议`,
      badgeTone: recommendations.length ? 'warn' : 'good',
      summary: trend
        ? `较上次扫描变化 ${trend.deltaBytes >= 0 ? '+' : ''}${formatBytes(Math.abs(trend.deltaBytes))}`
        : `总计扫描 ${grandFiles} 个文件，占用 ${formatBytes(grandBytes)}`,
      metrics: [
        { label: '总占用空间', value: formatBytes(grandBytes), tone: 'accent' },
        { label: '总文件数', value: String(grandFiles) },
        { label: '可回收建议', value: String(recommendations.length), tone: recommendations.length ? 'warn' : 'good' },
      ],
      blocks: [
        ...(barItems.length ? [{ kind: 'bars' as const, title: '各存储域空间占用排行', items: barItems }] : []),
        ...(recommendations.length
          ? [
              {
                kind: 'table' as const,
                columns: ['域', '说明', '预计可释放'],
                rows: recommendations.slice(0, 6).map((r) => [r.domain, r.reason, formatBytes(r.reclaimableBytes)]),
              },
            ]
          : []),
      ],
      jump: { kind: 'library-section', section: 'overview', label: '打开 Library 存储总览' },
      source: { provider: 'storage', capturedAt: Date.now() },
      createdAt: Date.now(),
    }
    published = await deliverVisualToConversation(args.publishTo.conversation, {
      text: args.publishTo.text ?? '',
      visualCards: [card],
      clientMessageId: args.publishTo.clientMessageId,
    })
  }

  return {
    totalBytes: grandBytes,
    totalFiles: grandFiles,
    domains: domainReports,
    trend,
    recommendations,
    ...(published ? { published } : {}),
    generatedAt: Date.now(),
  }
}

