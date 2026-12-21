import { memo, useEffect, useState, type ReactNode } from 'react'
import { isBotChannel, type ChatGroupView } from '../../../shared/chat-groups'
import type { PrincipalRef } from '../../../shared/management'
import type { MessengerProfile, ProfileImageInput } from '../../../shared/messenger'
import type { AvatarKind } from '../../../shared/office'
import type { Engine, Item, Store, StoredSession } from '../../../shared/types'
import { api } from '../api'
import { translate as uiText } from '../i18n'
import { appStore, useAvatarCatalog, useEmployeeById } from '../state/appStore'
import '../styles/message-identity.css'
import { EmployeePortrait } from './EmployeePortrait'
import { Icon } from './Icon'
import { useIsMessageHidden, useMessengerProfile } from './useMessenger'

const images = new Map<string, Promise<string>>()
function profileImage(sha256: string) {
  let image = images.get(sha256)
  if (!image) {
    image = api
      .call<ProfileImageInput>('messenger.profile-image', { sha256 })
      .then((value) => `data:${value.mimeType};base64,${value.data}`)
    images.set(sha256, image)
    void image.catch(() => images.delete(sha256))
  }
  return image
}

export const UserMessageAvatar = memo(function UserMessageAvatar({
  profile,
  preview,
}: {
  profile?: MessengerProfile
  preview?: ProfileImageInput
}) {
  const key = profile?.image?.sha256
  const [image, setImage] = useState({ key: '', src: '' })
  const src = preview ? `data:${preview.mimeType};base64,${preview.data}` : image.key === key ? image.src : ''
  useEffect(() => {
    let active = true
    if (key) {
      void profileImage(key)
        .then((nextSrc) => {
          if (active) setImage({ key, src: nextSrc })
        })
        .catch(() => {})
    }
    return () => {
      active = false
    }
  }, [key])
  return (
    <span className="message-user-avatar" data-user-avatar={src ? 'image' : 'default'}>
      {src ? <img src={src} alt="" /> : <Icon name="person" />}
    </span>
  )
})

const OperatorProfileAvatar = memo(function OperatorProfileAvatar() {
  const profile = useMessengerProfile()
  return <UserMessageAvatar profile={profile} />
})

/** For Bot Channels, resolve an active publisher's portrait when a legacy post came from a replaced employee. */
export function resolveChannelPublisherFallback(
  group: Pick<ChatGroupView, 'kind' | 'bot' | 'ownerId' | 'members'>,
  store: Pick<Store, 'sessions'> | undefined,
  authorName: string,
): StoredSession | undefined
export function resolveChannelPublisherFallback(
  group: Pick<ChatGroupView, 'kind' | 'bot' | 'ownerId' | 'members'>,
  authorName: string,
): StoredSession | undefined
export function resolveChannelPublisherFallback(
  group: Pick<ChatGroupView, 'kind' | 'bot' | 'ownerId' | 'members'>,
  storeOrAuthorName: Pick<Store, 'sessions'> | string | undefined,
  maybeAuthorName?: string,
): StoredSession | undefined {
  if (!isBotChannel(group)) return undefined
  const store = typeof storeOrAuthorName === 'object' && storeOrAuthorName !== null ? storeOrAuthorName : undefined
  const authorName = typeof storeOrAuthorName === 'string' ? storeOrAuthorName : (maybeAuthorName ?? '')
  const employeesMap = store ? null : appStore.getEmployeesMap()
  const lookup = (id: string): StoredSession | undefined => {
    if (store) return store.sessions.find((card) => card.id === id && !card.deleting)
    const card = employeesMap!.get(id)
    return card && !card.deleting ? card : undefined
  }
  const activeMembers = group.members
    .map((member) => lookup(member.id))
    .filter((card): card is StoredSession => Boolean(card))
  const basePrefix = authorName.split(/[·•]/)[0]?.trim()
  if (basePrefix) {
    const matched = activeMembers.find((card) => card.title.split(/[·•]/)[0]?.trim() === basePrefix)
    if (matched) return matched
  }
  if (group.ownerId) {
    const owner = lookup(group.ownerId)
    if (owner) return owner
  }
  return activeMembers[0]
}

/** Author identity selects the engine mark; the currently open employee never supplies it. */
export const MessageAuthorAvatar = memo(function MessageAuthorAvatar({
  author,
  authorName,
  authorAvatar,
  authorColor,
  fallbackEmployee,
  store,
  profile,
}: {
  author: PrincipalRef
  authorName: string
  authorAvatar?: AvatarKind
  authorColor?: string
  fallbackEmployee?: Pick<StoredSession, 'id' | 'avatar' | 'color' | 'engine'>
  store?: Pick<Store, 'sessions'>
  profile?: MessengerProfile
}) {
  useAvatarCatalog()
  const liveEmployee = useEmployeeById(author.kind === 'agent' && !store ? author.employeeId : undefined)
  const employee =
    author.kind === 'agent'
      ? store
        ? store.sessions.find((card) => author.employeeId === card.id)
        : liveEmployee
      : undefined
  const formerEngine: Engine | undefined =
    author.kind === 'agent' && !employee
      ? (fallbackEmployee?.engine ?? (authorAvatar === 'robot' ? 'codex' : 'claude'))
      : undefined
  const portraitNode =
    author.kind === 'operator' ? (
      profile !== undefined ? (
        <UserMessageAvatar profile={profile} />
      ) : (
        <OperatorProfileAvatar />
      )
    ) : employee ? (
      <EmployeePortrait
        employeeId={employee.id}
        engine={employee.engine}
        avatar={employee.avatar ?? (employee.engine === 'codex' ? 'robot' : 'cat')}
        color={employee.color}
      />
    ) : (
      <span className="message-former-avatar" data-former-engine={formerEngine}>
        <EmployeePortrait
          employeeId={author.employeeId}
          engine={formerEngine}
          avatar={authorAvatar}
          color={authorColor}
        />
      </span>
    )
  return (
    <span
      className="message-author-avatar"
      data-author-kind={author.kind}
      data-author-id={author.kind === 'agent' ? author.employeeId : undefined}
      aria-label={author.kind === 'operator' ? uiText('You') : authorName}
    >
      {portraitNode}
    </span>
  )
})

const PrivateMessageHiddenGuard = memo(function PrivateMessageHiddenGuard({
  employeeId,
  itemId,
  fallback,
  children,
}: {
  employeeId: string
  itemId: string
  fallback: ReactNode
  children: ReactNode
}) {
  const hidden = useIsMessageHidden('employee:' + employeeId, itemId)
  if (hidden) return fallback
  return children
})

/** Private and group messages use the same real author portraits, outside their bubbles. */
export const PrivateMessageRow = memo(function PrivateMessageRow({
  item,
  employee,
  store,
  bubbleGroup,
  hidden,
  profile,
  children,
}: {
  item: Item
  employee?: StoredSession
  store?: Pick<Store, 'sessions'>
  bubbleGroup?: string
  hidden?: boolean
  profile?: MessengerProfile
  children: ReactNode
}) {
  const agentAuthorId =
    employee && item.role !== 'notice'
      ? item.role === 'assistant'
        ? employee.id
        : item.author?.kind === 'agent'
          ? item.author.employeeId
          : undefined
      : undefined
  const liveAuthor = useEmployeeById(!store ? agentAuthorId : undefined)

  if (!employee || item.role === 'notice' || hidden === true) return children
  if (
    item.role === 'assistant' &&
    !item.questionId &&
    !item.blocks.some((block) => block.kind === 'text' && block.text.trim()) &&
    !item.images?.length &&
    !item.files?.length &&
    !item.visualCards?.length
  ) {
    return children
  }
  const author: PrincipalRef =
    item.role === 'assistant' ? { kind: 'agent', employeeId: employee.id } : (item.author ?? { kind: 'operator' })
  const outgoing = author.kind === 'operator'
  const resolvedAuthorTitle =
    author.kind === 'agent'
      ? author.employeeId === employee.id
        ? (liveAuthor?.title ?? employee.title)
        : store
          ? store.sessions.find((card) => card.id === author.employeeId)?.title
          : liveAuthor?.title
      : employee.title
  const name = outgoing
    ? uiText('You')
    : author.kind === 'agent'
      ? (resolvedAuthorTitle ?? uiText('Former teammate'))
      : employee.title
  const row = (
    <div className={'private-message-row ' + (outgoing ? 'is-outgoing' : 'is-incoming')} data-bubble-group={bubbleGroup}>
      <MessageAuthorAvatar author={author} authorName={name} store={store} profile={profile} />
      {children}
    </div>
  )
  if (hidden === undefined) {
    return (
      <PrivateMessageHiddenGuard employeeId={employee.id} itemId={item.id} fallback={children}>
        {row}
      </PrivateMessageHiddenGuard>
    )
  }
  return row
})
