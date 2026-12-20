import { memo } from 'react'
import { shortTailPath } from '../../../shared/employee-host'
import { ENGINE_DEFINITIONS } from '../../../shared/engines'
import type { EmployeeKind, Engine, StoredSession } from '../../../shared/types'
import { EmployeePortrait } from '../components/EmployeePortrait'
import { EngineMark } from '../components/EngineMark'
import { Icon } from '../components/Icon'
import { interfaceLanguage, translate as uiText } from '../i18n'
import type { CloneModeDescriptor, CloneTier } from './CloneTargetFields'

const wording = (en: string, zh: string) => (interfaceLanguage() === 'zh-CN' ? zh : en)

export type ClonePreviewData = {
  mode?: CloneTier
  plannedMode?: CloneTier
  recommendedMode?: CloneTier
  messageCount?: number
  turnCount?: number
  historySource?: string
  workspaceMemoryFiles?: string[]
  memoryFiles?: string[]
  memoryFileCount?: number
  supportsNativeSeeding?: boolean
  targetHostReachable?: boolean
  targetEngineReady?: boolean
  targetEngineError?: string
  defaultTargetCwd?: string
  engineAvailable?: boolean
  engineStatus?: string
  engineWarning?: string
  warnings?: string[]
  requiresTrustedAccess?: boolean
}

export function supportsNativeSeedingClient(engine: Engine, kind: EmployeeKind): boolean {
  if (engine === 'claude' || engine === 'codex') return true
  if (engine === 'pi' && kind === 'worker') return true
  return false
}

export function isNativeForkEligible({
  source,
  sourceIsCloud,
  sourceKind,
  sameEngine,
  sameHost,
  targetEngine,
}: {
  source: StoredSession
  sourceIsCloud: boolean
  sourceKind: EmployeeKind
  sameEngine: boolean
  sameHost: boolean
  targetEngine: Engine
}): boolean {
  return (
    sameEngine &&
    sameHost &&
    Boolean(ENGINE_DEFINITIONS[targetEngine].capabilities.clone) &&
    !(sourceKind === 'cloud-native-worker' && source.engine === 'claude') &&
    !source.nativeConfigRoot &&
    !(
      sourceIsCloud &&
      sourceKind !== 'cloud-native-worker' &&
      source.engine === 'codex' &&
      source.threadId &&
      source.codexExecution !== 'native-v1'
    ) &&
    Boolean(source.threadId || source.claudeSessionId)
  )
}

export function resolveCloneModeDescriptor(tier: CloneTier): CloneModeDescriptor {
  if (tier === 'native') {
    return { tier: 'native', label: wording('Full memory copy', '完整记忆复制'), icon: 'git-branch' }
  }
  if (tier === 'native-seeded') {
    return { tier: 'native-seeded', label: wording('Memory transfer', '记忆迁移'), icon: 'arrow-swap' }
  }
  return { tier: 'portable', label: wording('Context carryover', '上下文延续'), icon: 'sync' }
}

export function formatCloneContextCountText({
  contextLoading,
  effectiveMessageCount,
  memoryFileCount,
}: {
  contextLoading: boolean
  effectiveMessageCount: number
  memoryFileCount: number
}): string {
  if (contextLoading) return uiText('Loading…')
  if (effectiveMessageCount > 0 && memoryFileCount > 0) {
    if (effectiveMessageCount === 1 && memoryFileCount === 1) {
      return uiText('1 message · 1 memory file')
    }
    if (effectiveMessageCount === 1) {
      return uiText('1 message · {0} memory files', [memoryFileCount])
    }
    if (memoryFileCount === 1) {
      return uiText('{0} messages · 1 memory file', [effectiveMessageCount])
    }
    return uiText('{0} messages · {1} memory files', [effectiveMessageCount, memoryFileCount])
  }
  if (effectiveMessageCount > 0) {
    return effectiveMessageCount === 1
      ? uiText('1 message in memory')
      : uiText('{0} messages in memory', [effectiveMessageCount])
  }
  if (memoryFileCount > 0) {
    return memoryFileCount === 1
      ? uiText('1 workspace memory file')
      : uiText('{0} workspace memory files', [memoryFileCount])
  }
  return uiText('Empty context · settings only')
}

export const CloneSourceSummaryCard = memo(function CloneSourceSummaryCard({
  source,
  sourceIsCloud,
  sourceHostLabel,
  contextLoading,
  contextCountText,
}: {
  source: StoredSession
  sourceIsCloud: boolean
  sourceHostLabel: string
  contextLoading: boolean
  contextCountText: string
}) {
  return (
    <section className="clone-source-card" aria-label={uiText('Source employee')}>
      <div className="clone-source-avatar">
        <EmployeePortrait employeeId={source.id} avatar={source.avatar} color={source.color} />
      </div>
      <div className="clone-source-copy">
        <div className="clone-source-header">
          <span className="clone-source-eyebrow">{uiText('Source employee')}</span>
          <span className="clone-context-count" data-loading={contextLoading ? 'true' : undefined}>
            <Icon name="history" />
            {contextCountText}
          </span>
        </div>
        <strong className="clone-source-title">{source.title}</strong>
        <div className="clone-source-meta">
          <span>
            <EngineMark engine={source.engine} size={14} />
            {ENGINE_DEFINITIONS[source.engine].label}
          </span>
          <span>
            <Icon name={sourceIsCloud ? 'server' : 'device-desktop'} />
            {sourceHostLabel}
            {sourceIsCloud && (
              <em>
                {' · '}
                {wording('Cloud', '云端')}
              </em>
            )}
          </span>
        </div>
        <code className="clone-source-cwd" title={source.cwd}>
          {shortTailPath(source.cwd)}
        </code>
      </div>
    </section>
  )
})

export const CloneContextPreview = memo(function CloneContextPreview({
  needsTrustedAccessConfirm,
  confirmTrustedAccess,
  onToggleTrustedAccess,
  resolvedTier,
  effectiveMessageCount,
  memoryFileCount,
  targetEngine,
  targetHostLabel,
  sameFolderBound,
  canCopyWorkspaceFiles,
  copyWorkspaceFiles,
}: {
  needsTrustedAccessConfirm: boolean
  confirmTrustedAccess: boolean
  onToggleTrustedAccess: (checked: boolean) => void
  resolvedTier: CloneTier
  effectiveMessageCount: number
  memoryFileCount: number
  targetEngine: Engine
  targetHostLabel: string
  sameFolderBound: boolean
  canCopyWorkspaceFiles: boolean
  copyWorkspaceFiles: boolean
}) {
  return (
    <>
      {needsTrustedAccessConfirm && (
        <label className="clone-memory-checkbox clone-access-recovery" data-clone-access-recovery="true">
          <input
            type="checkbox"
            name="clone-confirm-trusted-access"
            checked={confirmTrustedAccess}
            onChange={(event) => onToggleTrustedAccess(event.target.checked)}
          />
          <span>
            <strong>{uiText('Switch cloned employee to Trusted access mode')}</strong>
            <small>
              {wording(
                'Source employee uses Isolated access mode, which is not supported on cloud hosts or this coding engine. Confirm switching this clone to Trusted access to continue.',
                '原员工使用隔离访问模式，云端主机或当前编码引擎暂不支持该模式。请确认将克隆员工切换为受信任访问模式后继续。',
              )}
            </small>
          </span>
        </label>
      )}

      <section className="clone-contract-banner" aria-label={uiText('What is copied vs. isolated')}>
        <div className="clone-contract-row is-inherited">
          <Icon name="pass" />
          <div>
            <strong>{uiText('Inherited')}</strong>
            <p>
              {resolvedTier === 'native'
                ? wording(
                    'Full conversation memory, character and role settings copied into an independent copy.',
                    '完整对话记忆、形象与角色设置将复制到独立的新员工中。',
                  )
                : resolvedTier === 'native-seeded' && (effectiveMessageCount > 0 || memoryFileCount > 0)
                  ? wording(
                      `Conversation memory (${effectiveMessageCount} messages) is carried over into ${ENGINE_DEFINITIONS[targetEngine].label} for seamless continuation.`,
                      `对话记忆（${effectiveMessageCount} 条消息）将直接迁移到 ${ENGINE_DEFINITIONS[targetEngine].label} 中以无缝续接。`,
                    )
                  : effectiveMessageCount > 0
                    ? uiText(
                        'Full conversation memory ({0} messages) synced seamlessly into {1}, plus character and role settings.',
                        [effectiveMessageCount, ENGINE_DEFINITIONS[targetEngine].label],
                      )
                    : uiText('Character, role and model settings copied into an independent fresh session.')}
            </p>
          </div>
        </div>
        <div className="clone-contract-row is-isolated">
          <Icon name="info" />
          <div>
            <strong>{uiText('Isolated')}</strong>
            <p>
              {uiText('Runs independently on {0} ({1}). Deleting one employee does not delete the other.', [
                ENGINE_DEFINITIONS[targetEngine].label,
                targetHostLabel,
              ])}{' '}
              {sameFolderBound
                ? uiText('Binding the same folder shares existing workspace files directly.')
                : canCopyWorkspaceFiles && copyWorkspaceFiles
                  ? uiText('Source workspace files will be copied into the cloned directory; background processes are not copied.')
                  : uiText('Workspace files and background processes are not copied automatically.')}
            </p>
          </div>
        </div>
      </section>
    </>
  )
})
