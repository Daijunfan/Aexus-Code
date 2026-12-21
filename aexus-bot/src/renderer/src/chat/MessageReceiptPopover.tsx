import type { CSSProperties } from 'react'
import { retryableChatDelivery, steerableChatDelivery, type ChatDelivery } from '../../../shared/chat-groups'
import type { OutboundReceipt } from '../../../shared/types'
import { Icon } from '../components/Icon'
import { MessageMenu } from '../components/MessageMenu'
import { interfaceLanguage, translate as uiText } from '../i18n'
import { formatMessageClock, formatMessageDateTime } from '../message-time'

export type DeliveryMemberInfo = {
  id: string
  title: string
  color?: string
  ready?: boolean
  busy?: boolean
  canSteer?: boolean
  steerTopicId?: string
}

export type AnchorPoint = { x: number; y: number; originX: number; originY: number }

export const isReassignedOut = (item: ChatDelivery) => Boolean(item.reassignedTo)

export const canRetryDelivery = (item: ChatDelivery) => !isReassignedOut(item) && retryableChatDelivery(item)

export const needsAttention = (item: ChatDelivery) =>
  !isReassignedOut(item) &&
  (item.status === 'failed' || item.status === 'interrupted') &&
  (item.mode !== 'awareness' || item.readAt === undefined)

export function deliveryIcon(delivery: ChatDelivery): string {
  if (delivery.mode === 'awareness') return needsAttention(delivery) ? 'warning' : 'eye'
  if (isReassignedOut(delivery)) return 'arrow-swap'
  if (delivery.status === 'running' || delivery.status === 'routing') return 'loading'
  if (delivery.status === 'queued' || delivery.status === 'pending') return 'clock'
  if (delivery.status === 'completed') return 'check'
  return 'warning'
}

export function buildDeliveriesFingerprint(deliveries?: ChatDelivery[], outbound?: OutboundReceipt): string {
  if (!deliveries || deliveries.length === 0) {
    return outbound ? `out:${outbound.deliveredAt ?? ''}:${outbound.readAt ?? ''}` : ''
  }
  let out = ''
  for (let i = 0; i < deliveries.length; i++) {
    const d = deliveries[i]
    out += `${d.employeeId}:${d.mode ?? 'work'}:${d.status}:${d.deliveredAt ?? ''}:${d.readAt ?? ''}:${d.taskId ?? ''}:${d.steeredAt ?? ''}:${d.reassignedFrom ?? ''}:${d.reassignedTo ?? ''}:${d.retry?.attempt ?? 0}:${d.error ?? ''}|`
  }
  return out
}

export const deliveryError = (error: string) =>
  error.includes('Employee is reserved by a scheduled task')
    ? 'The member was running a scheduled task when delivery was attempted. Retry after it finishes.'
    : error

export function ReceiptTimes({ sentAt, deliveredAt, readAt, cloud }: { sentAt?: number; cloud?: boolean; deliveredAt?: number; readAt?: number }) {
  return (
    <span className="message-receipt-times">
      {(
        [
          ['Sent', sentAt, ''],
          ['Delivered', deliveredAt, 'Not yet delivered'],
          ['Received', readAt, 'Not yet received'],
        ] as const
      ).map(([label, value, pending]) => value === undefined && (!pending || cloud) ? null : (
        <span key={label}>
          <span>{label === 'Sent' && interfaceLanguage() === 'zh-CN' ? '发送' : uiText(label)}</span>
          {value === undefined ? (
            <small>{uiText(pending)}</small>
          ) : (
            <time dateTime={new Date(value).toISOString()} title={formatMessageDateTime(value, true)}>
              {formatMessageClock(value, true)}
            </time>
          )}
        </span>
      ))}
    </span>
  )
}

export function MessageReceiptReassignMenu({
  fromId,
  anchor,
  error,
  reassigningTo,
  candidates,
  memberInfo,
  onSelectCandidate,
  onClose,
}: {
  fromId: string
  anchor: AnchorPoint
  error: string
  reassigningTo: string | null
  candidates: DeliveryMemberInfo[]
  memberInfo: (id: string) => DeliveryMemberInfo
  onSelectCandidate: (fromId: string, toId: string) => void
  onClose: () => void
}) {
  return (
    <MessageMenu
      anchor={anchor}
      role="dialog"
      nativeKeys
      label={uiText('Reassign to another member')}
      className="message-receipt-menu receipt-reassign-menu"
      onClose={onClose}
    >
      <header>
        <div>
          <strong>{uiText('Reassign to another member')}</strong>
          <small>{memberInfo(fromId).title}</small>
        </div>
        <button aria-label={uiText('Close delivery details')} onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>
      {error && (
        <p role="alert" className="message-receipt-error">
          {uiText(error)}
        </p>
      )}
      <ul className="receipt-reassign-list" data-receipt-reassign-list="true">
        {candidates.length === 0 ? (
          <li className="receipt-reassign-status">{uiText('No other ready group members available.')}</li>
        ) : (
          candidates.map((candidate) => (
            <li key={candidate.id}>
              <button
                type="button"
                className="receipt-reassign-item"
                data-receipt-reassign-to={candidate.id}
                disabled={!!reassigningTo}
                onClick={() => onSelectCandidate(fromId, candidate.id)}
              >
                <span className="receipt-reassign-who">
                  <span
                    className="receipt-capsule-dot"
                    style={candidate.color ? ({ '--capsule-accent': candidate.color } as CSSProperties) : undefined}
                  />
                  <span>{candidate.title}</span>
                </span>
                <span className={`receipt-reassign-status${candidate.busy ? ' is-busy' : ''}`}>
                  {reassigningTo === candidate.id
                    ? uiText('Retrying…')
                    : candidate.busy
                      ? uiText('Working')
                      : uiText('Ready')}
                </span>
              </button>
            </li>
          ))
        )}
      </ul>
    </MessageMenu>
  )
}

export function MessageReceiptPopover({
  anchor,
  total,
  outbound,
  sentAt,
  privateLabel,
  privateError,
  cloud,
  deliveries,
  retryable,
  steerable,
  canSteerMessage,
  retrying,
  retryingId,
  steering,
  steeringId,
  error,
  memberName,
  memberInfo,
  isCurrentMember,
  memberCanSteer,
  canOpenRecipient,
  reassignCandidates,
  onOpenRecipient,
  onPeekRecipient,
  onRetry,
  onReassign,
  onSteer,
  onOpenReassignMenu,
  onDismiss,
  onCloseFocusTrigger,
}: {
  anchor: AnchorPoint
  total: number
  outbound?: OutboundReceipt
  sentAt?: number
  privateLabel: string
  privateError?: string
  cloud: boolean
  deliveries?: ChatDelivery[]
  retryable: ChatDelivery[]
  steerable: ChatDelivery[]
  canSteerMessage: boolean
  retrying: boolean
  retryingId: string | null
  steering: boolean
  steeringId: string | null
  error: string
  memberName?: (id: string) => string
  memberInfo: (id: string) => DeliveryMemberInfo
  isCurrentMember: (id: string) => boolean
  memberCanSteer: (id: string) => boolean
  canOpenRecipient?: (id: string) => boolean
  reassignCandidates: (fromId: string) => DeliveryMemberInfo[]
  onOpenRecipient?: (id: string) => void
  onPeekRecipient?: (id: string) => void
  onRetry?: (targetIds?: string[]) => Promise<void>
  onReassign?: (fromId: string, toId: string) => Promise<void>
  onSteer?: (targetIds?: string[]) => Promise<void>
  onOpenReassignMenu: (fromId: string, anchor: AnchorPoint) => void
  onDismiss: () => void
  onCloseFocusTrigger: () => void
}) {
  return (
    <MessageMenu
      anchor={anchor}
      role="dialog"
      nativeKeys
      label={uiText('Message delivery details')}
      className="message-receipt-menu"
      onClose={onDismiss}
    >
      <header>
        <div>
          <strong>{uiText('Message delivery details')}</strong>
          {total > 0 && <small>{uiText(total === 1 ? '{0} recipient' : '{0} recipients', [total])}</small>}
        </div>
        <button aria-label={uiText('Close delivery details')} onClick={onCloseFocusTrigger}>
          <Icon name="close" />
        </button>
      </header>
      {total > 0 && deliveries ? (
        <ul className="message-receipt-list" tabIndex={0} aria-label={uiText('Message recipients')}>
          {deliveries.map((delivery) => {
            const currentMember = isCurrentMember(delivery.employeeId)
            const name = memberName?.(delivery.employeeId) ?? memberInfo(delivery.employeeId).title
            const available = !!onOpenRecipient && (canOpenRecipient?.(delivery.employeeId) ?? true)
            const isWork = delivery.mode !== 'awareness'
            const handedOff = isReassignedOut(delivery)
            const isFailed = needsAttention(delivery)
            const canRetryOne = currentMember && !!onRetry && canRetryDelivery(delivery)
            const canSteerOne =
              currentMember &&
              !handedOff &&
              !!onSteer &&
              canSteerMessage &&
              steerableChatDelivery(delivery) &&
              memberCanSteer(delivery.employeeId)
            const canPeekOne = currentMember && !handedOff && !!onPeekRecipient
            const candidates = reassignCandidates(delivery.employeeId)
            const canReassignRow = currentMember && isWork && isFailed && !!onReassign && candidates.length > 0
            const rowRetryTitle = delivery.error
              ? `${uiText('Retry failed')} · ${uiText(deliveryError(delivery.error))}`
              : uiText('Retry failed')
            const state = delivery.readAt !== undefined ? 'received' : isFailed ? 'failed'
              : delivery.deliveredAt !== undefined ? 'delivered' : delivery.status === 'queued' ? 'queued' : 'sending'
            const status = { received: 'Received', failed: 'Failed', delivered: 'Delivered', queued: interfaceLanguage() === 'zh-CN' ? 'Queue' : 'Queued', sending: 'Sending' }[state]
            return (
              <li
                key={delivery.employeeId}
                data-task-state={handedOff ? 'reassigned' : delivery.status}
                data-delivery-reassigned-to={delivery.reassignedTo || undefined}
                data-delivery-reassigned-from={delivery.reassignedFrom || undefined}
                data-delivery-steered={delivery.steeredAt !== undefined ? 'true' : undefined}
              >
                <div className="message-receipt-person">
                  <button
                    disabled={!available}
                    aria-label={uiText('Open private conversation with {0}', [name])}
                    title={uiText(available ? 'Open the full private conversation' : 'Conversation unavailable')}
                    onClick={() => {
                      onCloseFocusTrigger()
                      onOpenRecipient?.(delivery.employeeId)
                    }}
                  >
                    <span>{name}</span>
                    {available && <Icon name="arrow-up-right" />}
                  </button>
                  <span data-receipt-state={handedOff ? 'reassigned' : state}>
                    <Icon name={handedOff ? 'arrow-swap' : state === 'received' ? 'check-all' : deliveryIcon(delivery)} />
                    {handedOff
                      ? uiText('Reassigned to {0}', [memberInfo(delivery.reassignedTo!).title])
                      : uiText(status)}
                  </span>
                </div>
                <ReceiptTimes sentAt={sentAt} deliveredAt={delivery.deliveredAt} readAt={delivery.readAt} />
                <div className="message-receipt-task">
                  <span>{uiText(delivery.mode === 'awareness' ? 'Context only' : 'Task status')}</span>
                  {(delivery.mode !== 'awareness' ||
                    (delivery.readAt === undefined &&
                      ['pending', 'routing', 'queued', 'failed', 'interrupted'].includes(delivery.status))) && (
                    <strong>
                      {handedOff ? `→ ${memberInfo(delivery.reassignedTo!).title}` : uiText(delivery.status)}
                    </strong>
                  )}
                </div>
                {delivery.steeredAt !== undefined && (
                  <small data-receipt-steered-note="true">
                    {uiText('Steered into active turn')} · {formatMessageClock(delivery.steeredAt, true)}
                  </small>
                )}
                {delivery.reassignedFrom && (
                  <small data-receipt-reassigned-from-note="true">
                    {uiText('Reassigned from {0}', [memberInfo(delivery.reassignedFrom).title])}
                    {delivery.reassignNote ? ` · ${delivery.reassignNote}` : ''}
                  </small>
                )}
                {delivery.reassignedTo && (
                  <small data-receipt-reassigned-to-note="true">
                    {uiText('Reassigned to {0}', [memberInfo(delivery.reassignedTo).title])}
                    {delivery.reassignedAt ? ` · ${formatMessageClock(delivery.reassignedAt, true)}` : ''}
                  </small>
                )}
                {delivery.retry?.attempt ? (
                  <small data-receipt-retry-note="true">
                    {`${uiText('Retry')} #${delivery.retry.attempt} · ${formatMessageClock(delivery.retry.at, true)}`}
                  </small>
                ) : null}
                {delivery.error && isFailed && (
                  <p className="message-receipt-error">{uiText(deliveryError(delivery.error))}</p>
                )}
                {(canSteerOne || canPeekOne || canRetryOne || canReassignRow) && (
                  <div className="receipt-row-actions">
                    {canSteerOne && (
                      <button
                        type="button"
                        className="receipt-row-btn is-steer"
                        data-receipt-steer-one={delivery.employeeId}
                        disabled={steering}
                        onClick={() => void onSteer([delivery.employeeId])}
                      >
                        <Icon name={steeringId === delivery.employeeId ? 'loading' : 'arrow-up-right'} />
                        <span>{uiText('Steer now')}</span>
                      </button>
                    )}
                    {canPeekOne && (
                      <button
                        type="button"
                        className="receipt-row-btn"
                        onClick={() => {
                          onCloseFocusTrigger()
                          onPeekRecipient?.(delivery.employeeId)
                        }}
                      >
                        <Icon name="tools" />
                        <span>{uiText('Live tools')}</span>
                      </button>
                    )}
                    {canRetryOne && (
                      <button
                        type="button"
                        className="receipt-row-btn"
                        data-receipt-row-retry={delivery.employeeId}
                        disabled={retrying}
                        title={rowRetryTitle}
                        onClick={() => void onRetry([delivery.employeeId])}
                      >
                        <Icon name={retryingId === delivery.employeeId ? 'loading' : 'refresh'} />
                        <span>{uiText('Retry')}</span>
                      </button>
                    )}
                    {canReassignRow && (
                      <button
                        type="button"
                        className="receipt-row-btn"
                        data-receipt-row-reassign={delivery.employeeId}
                        onClick={(event) => {
                          const box = event.currentTarget.getBoundingClientRect()
                          onDismiss()
                          onOpenReassignMenu(delivery.employeeId, {
                            x: box.left,
                            y: box.bottom + 6,
                            originX: box.left,
                            originY: box.bottom,
                          })
                        }}
                      >
                        <Icon name="arrow-swap" />
                        <span>{uiText('Reassign')}</span>
                      </button>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      ) : (
        <div className="message-receipt-private">
          <strong>{privateLabel}</strong>
          <ReceiptTimes sentAt={sentAt} deliveredAt={outbound?.deliveredAt} readAt={outbound?.readAt} cloud={cloud} />
          {privateError && <p className="message-receipt-error" role="alert">{uiText(privateError)}</p>}
        </div>
      )}
      {onSteer && steerable.length > 0 && (
        <footer className="message-receipt-recovery">
          <p>
            {uiText(
              'Promote queued recipients into their currently running turns in this group without duplicating execution.',
            )}
          </p>
          {error && !retryable.length && (
            <p role="alert" className="message-receipt-error">
              {uiText(error)}
            </p>
          )}
          <button type="button" data-receipt-steer-footer="true" disabled={steering} onClick={() => void onSteer()}>
            <Icon name={steering ? 'loading' : 'arrow-up-right'} />
            {uiText(steering ? 'Steering…' : 'Steer queued')}
          </button>
        </footer>
      )}
      {onRetry && (!total || retryable.length > 0) && (
        <footer className="message-receipt-recovery">
          {total > 0 && (
            <p>{uiText('Retry only recipients who have not received this message. Existing replies and tasks stay intact.')}</p>
          )}
          {error && (
            <p role="alert" className="message-receipt-error">
              {uiText(error)}
            </p>
          )}
          <button type="button" data-receipt-retry-all={total ? true : undefined} disabled={retrying} aria-busy={retrying} onClick={() => void onRetry()}>
            <Icon name={retrying ? 'loading' : 'refresh'} />
            {uiText(retrying ? 'Retrying…' : total ? 'Retry undelivered' : 'Retry')}
          </button>
        </footer>
      )}
    </MessageMenu>
  )
}
