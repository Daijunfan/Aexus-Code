import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { steerableChatDelivery, type ChatDelivery } from '../../../shared/chat-groups'
import type { BotPublication } from '../../../shared/bot-workers'
import type { OutboundReceipt } from '../../../shared/types'
import { Icon } from '../components/Icon'
import { translate as uiText, useI18n } from '../i18n'
import '../styles/bots-command-craft.css'
import { emitAmbientFeedback } from './ambientFeedback'
import {
  buildDeliveriesFingerprint,
  canRetryDelivery,
  deliveryError,
  deliveryIcon,
  isReassignedOut,
  MessageReceiptPopover,
  MessageReceiptReassignMenu,
  needsAttention,
  type AnchorPoint,
  type DeliveryMemberInfo,
} from './MessageReceiptPopover'
import { playMessageMotion } from './surfaceMotion'

export type { DeliveryMemberInfo }

type Delivery = { state: string; error?: string }

function privateStage(delivery?: Delivery, outbound?: OutboundReceipt, bot?: BotPublication, replied?: boolean) {
  if (bot) {
    if (bot.delivery === 'sending') return 'sending'
    if (bot.delivery === 'uncertain' || bot.delivery === 'rejected' || bot.error) return 'failed'
    if (bot.delivery === 'accepted') return replied ? 'received' : 'delivered'
  }
  const state = delivery?.state
  if (state === 'failed' || state === 'interrupted' || state === 'queued') return state
  if (outbound?.readAt !== undefined) return 'received'
  return outbound?.deliveredAt !== undefined ? 'delivered' : 'sending'
}

/** These are transport/recipient milestones, independent of task progress or inbound read marks. */
export function MessageReceipt({
  outbound,
  delivery,
  sentAt,
  queuePosition,
  bot,
  replied,
  deliveries,
  members,
  memberName,
  onOpenRecipient,
  onPeekRecipient,
  canOpenRecipient,
  onRetry,
  onReassign,
  onSteer,
  canSteerMessage = true,
  messageTopicId = 'general',
}: {
  delivery?: Delivery
  sentAt?: number
  queuePosition?: number
  bot?: BotPublication
  replied?: boolean
  outbound?: OutboundReceipt
  deliveries?: ChatDelivery[]
  members?: DeliveryMemberInfo[]
  memberName?: (id: string) => string
  onOpenRecipient?: (id: string) => void
  onPeekRecipient?: (id: string) => void
  canOpenRecipient?: (id: string) => boolean
  onRetry?: (employeeIds: string[]) => Promise<void>
  onReassign?: (fromEmployeeId: string, toEmployeeId: string) => Promise<void>
  onSteer?: (
    employeeIds?: string[],
  ) => Promise<{ steeredEmployeeIds: string[]; skipped?: { employeeId: string; reason: string }[] } | void>
  canSteerMessage?: boolean
  messageTopicId?: string
}) {
  const { language } = useI18n()
  const trigger = useRef<HTMLButtonElement>(null)
  const [point, setPoint] = useState<AnchorPoint | null>(null)
  const [reassignMenu, setReassignMenu] = useState<{ fromId: string; anchor: AnchorPoint } | null>(null)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [steeringId, setSteeringId] = useState<string | null>(null)
  const [reassigningTo, setReassigningTo] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [steering, setSteering] = useState(false)
  const [error, setError] = useState('')

  const deliveriesFingerprint = useMemo(
    () => buildDeliveriesFingerprint(deliveries, outbound),
    [deliveries, outbound],
  )

  useEffect(() => {
    setError('')
    setReassignMenu((prev) => {
      if (!prev) return null
      const target = deliveries?.find((d) => d.employeeId === prev.fromId)
      return target && needsAttention(target) ? prev : null
    })
  }, [deliveriesFingerprint])

  const isCurrentMember = (id: string) =>
    members !== undefined ? members.some((m) => m.id === id) : true
  const activeDeliveries = deliveries?.filter((item) => isCurrentMember(item.employeeId)) ?? []
  const actionableActive = activeDeliveries.filter((item) => !isReassignedOut(item))
  const retryable = actionableActive.filter(canRetryDelivery)
  const memberCanSteer = (id: string) => {
    const member = members?.find((m) => m.id === id)
    return Boolean(member?.canSteer && (member.steerTopicId === undefined || member.steerTopicId === messageTopicId))
  }
  const steerable =
    onSteer && canSteerMessage
      ? actionableActive.filter((item) => steerableChatDelivery(item) && memberCanSteer(item.employeeId))
      : []

  const effectiveDeliveries = deliveries?.filter((item) => !isReassignedOut(item)) ?? []
  const total = deliveries?.length ?? 0
  const effectiveTotal = effectiveDeliveries.length || total
  const delivered = effectiveDeliveries.filter((item) => item.deliveredAt !== undefined).length
  const read = effectiveDeliveries.filter((item) => item.readAt !== undefined).length
  const present = deliveries === undefined || total > 0 || !!bot
  const allFailed = actionableActive.length > 0 && actionableActive.every(needsAttention)
  const stage = bot || !total ? privateStage(delivery, outbound, bot, replied)
    : read ? 'received'
    : delivered ? 'delivered'
    : allFailed ? 'failed'
    : actionableActive.some(item => item.status === 'queued') ? 'queued'
    : 'sending'
  const privateFailure = !deliveries && !bot && (stage === 'failed' || stage === 'interrupted')
  const stateLabel = {
    sending: 'Sending',
    delivered: 'Delivered',
    received: 'Received',
    queued: 'Queued',
    failed: 'Not delivered',
    interrupted: language === 'zh-CN' ? 'Interrupted' : 'Not delivered',
  }
  const label = total && stage === 'received' && read < effectiveTotal
    ? uiText('Received {0}/{1}', [read, effectiveTotal])
    : total && stage === 'delivered'
      ? uiText('Delivered {0}/{1}', [delivered, effectiveTotal])
      : uiText(stateLabel[stage])
  const attention = actionableActive.filter(needsAttention).length
  const attentionLabel = attention
    ? uiText(attention === 1 ? '{0} delivery needs attention' : '{0} deliveries need attention', [attention])
    : ''
  const triggerIcon = {
    failed: 'warning', interrupted: 'warning', queued: 'clock',
    sending: 'send', delivered: 'check', received: 'check-all',
  }[stage]
  const signature = present ? [effectiveTotal, delivered, read, stage].join(':') : ''
  const previous = useRef(signature)
  useLayoutEffect(() => {
    if (previous.current === signature) return
    previous.current = signature
    if (!present || !trigger.current) return
    const icon = trigger.current.querySelector(':scope > .codicon')
    if (!icon) return
    const animation = playMessageMotion(
      icon,
      [
        { opacity: 0.45, transform: 'translateY(2px) scale(.8)' },
        { opacity: 1, transform: 'none' },
      ],
      220,
    )
    return () => animation?.cancel()
  }, [signature, present])
  if (!present) return null

  const memberInfo = (id: string): DeliveryMemberInfo => {
    const found = members?.find((m) => m.id === id)
    if (found) return found
    return { id, title: memberName?.(id) ?? uiText('Former member') }
  }

  const close = () => {
    setPoint(null)
    trigger.current?.focus()
  }

  const retry = async (targetIds?: string[]) => {
    if (retrying || !onRetry) return
    const ids = targetIds ?? retryable.map((item) => item.employeeId)
    if (!ids.length && !privateFailure) return
    setRetrying(true)
    if (ids.length === 1) setRetryingId(ids[0])
    setError('')
    try {
      await onRetry(ids)
      if (privateFailure) close()
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setRetrying(false)
      setRetryingId(null)
    }
  }

  const steer = async (targetIds?: string[]) => {
    if (steering || !onSteer) return
    const ids = targetIds ?? steerable.map((item) => item.employeeId)
    if (!ids.length) return
    setSteering(true)
    if (ids.length === 1) setSteeringId(ids[0])
    setError('')
    try {
      const result = await onSteer(targetIds)
      const count = result?.steeredEmployeeIds?.length ?? ids.length
      if (count > 0) {
        emitAmbientFeedback({
          icon: 'arrow-up-right',
          tone: 'success',
          label: uiText('Steered {0} active turn(s)', [count]),
        })
      } else {
        const message = result?.skipped?.[0]?.reason || uiText('No active steerable turns remained for this message.')
        setError(message)
        if (!point) emitAmbientFeedback({ icon: 'warning', tone: 'warning', label: uiText(message) })
      }
    } catch (cause) {
      const message = (cause as Error).message
      setError(message)
      if (!point) emitAmbientFeedback({ icon: 'warning', tone: 'error', label: uiText(message) })
    } finally {
      setSteering(false)
      setSteeringId(null)
    }
  }

  const reassign = async (fromId: string, toId: string) => {
    if (!onReassign || reassigningTo) return
    setReassigningTo(toId)
    setError('')
    try {
      await onReassign(fromId, toId)
      setReassignMenu(null)
      emitAmbientFeedback({
        icon: 'arrow-swap',
        tone: 'success',
        label: uiText('Reassigned to {0} as Work task', [memberInfo(toId).title]),
      })
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setReassigningTo(null)
    }
  }

  const openDetailsAt = (el: HTMLElement) => {
    const box = el.getBoundingClientRect()
    setError('')
    setPoint(point ? null : { x: box.right - 340, y: box.bottom + 7, originX: box.right, originY: box.bottom })
  }

  const showCapsuleStrip = members !== undefined
  const workAndAlert = showCapsuleStrip ? activeDeliveries.filter((d) => d.mode !== 'awareness' || needsAttention(d)) : []
  const awarenessOnly = showCapsuleStrip ? activeDeliveries.filter((d) => d.mode === 'awareness' && !needsAttention(d)) : []
  const visibleAwareness = awarenessOnly.slice(0, Math.max(0, 4 - workAndAlert.length))
  const hiddenAwarenessCount = Math.max(0, awarenessOnly.length - visibleAwareness.length)
  const visibleCapsules = [...workAndAlert, ...visibleAwareness]

  const reassignCandidates = (fromId: string) =>
    (members ?? []).filter((m) => m.id !== fromId && m.ready !== false)

  const firstAttentionError = actionableActive.find((d) => needsAttention(d) && d.error)?.error
  const triggerTooltip = [
    queuePosition ? uiText('Queue position {0}', [queuePosition]) : uiText('Message delivery details'),
    attentionLabel,
    privateFailure && delivery?.error ? uiText(delivery.error) : '',
    firstAttentionError ? uiText(deliveryError(firstAttentionError)) : '',
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <>
      <button
        ref={trigger}
        className="message-receipt"
        data-receipt-state={stage}
        data-receipt-attention={attention || undefined}
        aria-label={[uiText('{0} · Delivery details', [label]), attentionLabel].filter(Boolean).join(' · ')}
        title={triggerTooltip}
        aria-haspopup="dialog"
        aria-expanded={!!point}
        onClick={(event) => openDetailsAt(event.currentTarget)}
      >
        <Icon name={triggerIcon} />
        <span>{label}</span>
        {attention > 0 && stage !== 'failed' && (
          <span className="message-receipt-attention" aria-hidden="true">
            <Icon name="warning" />
          </span>
        )}
      </button>

      {showCapsuleStrip && (visibleCapsules.length > 0 || hiddenAwarenessCount > 0 || steerable.length > 0) && (
        <div className="receipt-capsule-strip" data-receipt-capsules="true">
          {steerable.length > 0 && (
            <button
              type="button"
              className="receipt-capsule-steer-all"
              data-receipt-steer-all="true"
              disabled={steering}
              aria-busy={steering}
              title={uiText('Inject this queued message into active turns now')}
              onClick={(event) => {
                event.stopPropagation()
                void steer()
              }}
            >
              <Icon name={steering ? 'loading' : 'arrow-up-right'} />
              <span>{uiText(steering ? 'Steering…' : 'Steer now')}</span>
            </button>
          )}
          {visibleCapsules.map((delivery) => {
            const info = memberInfo(delivery.employeeId)
            const isWork = delivery.mode !== 'awareness'
            const handedOff = isReassignedOut(delivery)
            const handedIn = Boolean(delivery.reassignedFrom)
            const isSteered = delivery.steeredAt !== undefined
            const isFailed = needsAttention(delivery)
            const canRetryOne = !!onRetry && canRetryDelivery(delivery)
            const canReassignOne =
              !!onReassign && isWork && isFailed && reassignCandidates(delivery.employeeId).length > 0
            const isActiveWork =
              isWork &&
              !handedOff &&
              (delivery.status === 'running' || delivery.status === 'routing' || delivery.status === 'queued')
            const formattedError = !handedOff && delivery.error ? uiText(deliveryError(delivery.error)) : ''
            const statusSummary = handedOff
              ? uiText('Reassigned to {0}', [memberInfo(delivery.reassignedTo!).title])
              : uiText(delivery.status)
            const tooltip = [
              info.title,
              isWork ? uiText('Work') : uiText('Awareness'),
              statusSummary,
              isSteered ? uiText('Steered into active turn') : '',
              handedIn ? uiText('Reassigned from {0}', [memberInfo(delivery.reassignedFrom!).title]) : '',
              delivery.retry?.attempt ? `${uiText('Retry')} #${delivery.retry.attempt}` : '',
              formattedError,
              isFailed && !canRetryOne && (delivery.taskId || delivery.deliveredAt !== undefined)
                ? uiText('Some deliveries may have already started. Open their private conversations before sending again.')
                : '',
            ]
              .filter(Boolean)
              .join(' · ')
            const retryTooltip = formattedError
              ? `${uiText('Retry failed')} · ${formattedError}`
              : uiText('Retry failed')
            return (
              <span
                key={delivery.employeeId}
                className={`receipt-capsule ${isWork ? 'is-work' : 'is-awareness'}${isSteered ? ' is-steered' : ''}${handedOff ? ' is-reassigned-out' : ''}${handedIn ? ' is-reassigned-in' : ''}${isFailed ? ' is-failed' : ''}`}
                data-receipt-capsule={delivery.employeeId}
                data-delivery-mode={isWork ? 'work' : 'awareness'}
                data-delivery-status={delivery.status}
                data-delivery-steered={isSteered ? 'true' : undefined}
                data-delivery-reassigned-to={delivery.reassignedTo || undefined}
                data-delivery-reassigned-from={delivery.reassignedFrom || undefined}
                data-delivery-retryable={canRetryOne ? 'true' : undefined}
                style={info.color ? ({ '--capsule-accent': info.color } as CSSProperties) : undefined}
                title={tooltip}
              >
                <button
                  type="button"
                  className="receipt-capsule-main"
                  onClick={(event) => {
                    event.stopPropagation()
                    if (isActiveWork && onPeekRecipient) {
                      onPeekRecipient(delivery.employeeId)
                    } else {
                      openDetailsAt(event.currentTarget)
                    }
                  }}
                >
                  {isWork ? (
                    <span className="receipt-capsule-dot" aria-hidden="true" />
                  ) : (
                    <Icon name={deliveryIcon(delivery)} />
                  )}
                  <span>{info.title}</span>
                  <span className="receipt-capsule-mode-tag">
                    {isWork ? (
                      handedOff ? (
                        `→ ${memberInfo(delivery.reassignedTo!).title}`
                      ) : isSteered && !isFailed ? (
                        <>
                          <Icon name="arrow-up-right" />
                          {delivery.status === 'running' || delivery.status === 'routing' ? (
                            <Icon name="loading" />
                          ) : null}
                        </>
                      ) : isFailed ? (
                        <>
                          {handedIn ? `← ${memberInfo(delivery.reassignedFrom!).title} ` : null}
                          <Icon name="warning" />
                        </>
                      ) : (
                        <>
                          {handedIn ? `← ${memberInfo(delivery.reassignedFrom!).title} ` : null}
                          <Icon name={deliveryIcon(delivery)} />
                        </>
                      )
                    ) : !isFailed && delivery.readAt !== undefined ? (
                      '✓'
                    ) : (
                      ''
                    )}
                  </span>
                </button>

                {isFailed && canRetryOne && (
                  <button
                    type="button"
                    className="receipt-capsule-action"
                    data-receipt-retry-one={delivery.employeeId}
                    disabled={retrying}
                    title={retryTooltip}
                    onClick={(event) => {
                      event.stopPropagation()
                      void retry([delivery.employeeId])
                    }}
                  >
                    <Icon name={retryingId === delivery.employeeId ? 'loading' : 'refresh'} />
                    <span>{uiText('Retry')}</span>
                  </button>
                )}

                {isFailed && canReassignOne && (
                  <button
                    type="button"
                    className="receipt-capsule-action is-reassign"
                    data-receipt-reassign-trigger={delivery.employeeId}
                    disabled={!!reassigningTo}
                    title={uiText('Reassign to another member')}
                    onClick={(event) => {
                      event.stopPropagation()
                      const box = event.currentTarget.getBoundingClientRect()
                      setError('')
                      setReassignMenu({
                        fromId: delivery.employeeId,
                        anchor: { x: box.left, y: box.bottom + 6, originX: box.left, originY: box.bottom },
                      })
                    }}
                  >
                    <Icon name="arrow-swap" />
                    <span>{uiText('Reassign')}</span>
                  </button>
                )}
              </span>
            )
          })}

          {hiddenAwarenessCount > 0 && (
            <button
              type="button"
              className="receipt-capsule-overflow"
              data-receipt-aware-overflow="true"
              onClick={(event) => {
                event.stopPropagation()
                openDetailsAt(event.currentTarget)
              }}
            >
              <Icon name="eye" />
              <span>{uiText('+{0} aware', [hiddenAwarenessCount])}</span>
            </button>
          )}
        </div>
      )}

      {reassignMenu && (
        <MessageReceiptReassignMenu
          fromId={reassignMenu.fromId}
          anchor={reassignMenu.anchor}
          error={error}
          reassigningTo={reassigningTo}
          candidates={reassignCandidates(reassignMenu.fromId)}
          memberInfo={memberInfo}
          onSelectCandidate={(fromId, toId) => void reassign(fromId, toId)}
          onClose={() => setReassignMenu(null)}
        />
      )}

      {point && (
        <MessageReceiptPopover
          anchor={point}
          total={total}
          outbound={outbound}
          sentAt={sentAt}
          privateLabel={label}
          privateError={delivery?.error ?? bot?.error}
          cloud={!!bot}
          deliveries={deliveries}
          retryable={retryable}
          steerable={steerable}
          canSteerMessage={canSteerMessage}
          retrying={retrying}
          retryingId={retryingId}
          steering={steering}
          steeringId={steeringId}
          error={error}
          memberName={memberName}
          memberInfo={memberInfo}
          isCurrentMember={isCurrentMember}
          memberCanSteer={memberCanSteer}
          canOpenRecipient={canOpenRecipient}
          reassignCandidates={reassignCandidates}
          onOpenRecipient={onOpenRecipient}
          onPeekRecipient={onPeekRecipient}
          onRetry={onRetry && (privateFailure || total > 0) ? retry : undefined}
          onReassign={onReassign ? reassign : undefined}
          onSteer={onSteer ? steer : undefined}
          onOpenReassignMenu={(fromId, anchor) => setReassignMenu({ fromId, anchor })}
          onDismiss={() => setPoint(null)}
          onCloseFocusTrigger={close}
        />
      )}
    </>
  )
}
