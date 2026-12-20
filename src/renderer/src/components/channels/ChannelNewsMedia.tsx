import { Play } from 'lucide-react'
import type { RefObject } from 'react'
import type { ChannelPost, ChannelView } from '../../../../shared/channels'
import type { GalleryImage } from '../../../../shared/messenger'
import { translate as uiText } from '../../i18n'
import { openChannelFolderInLibrary } from '../../library/openChannelInLibrary'
import { ChannelAvatar } from '../ChannelAvatar'
import {
  ChannelImage,
  extractYouTubeDuration,
  formatChannelRelativeTime,
  formatCompactViews,
  readChannelImage,
} from '../ChannelImage'
import { Icon } from '../Icon'

export {
  ChannelImage,
  extractYouTubeDuration,
  formatChannelRelativeTime,
  formatCompactViews,
  readChannelImage,
}

export function filterChannelPostPhotos(post: ChannelPost): ChannelPost['media'] {
  return post.media.filter(
    (media) =>
      media.id !== post.avatarMediaId &&
      !post.files?.some((file) => file.thumbnailMediaId === media.id) &&
      media.mimeType.startsWith('image/'),
  )
}

export function buildChannelGalleryItems(post: ChannelPost, photos: ChannelPost['media']): GalleryImage[] {
  return photos.map((media) => ({
    path: media.id + '/' + media.name,
    messageId: post.id,
    caption: post.title || post.body,
  }))
}

export function ChannelAuthorAvatarNode({
  post,
  author,
  identity,
}: {
  post: ChannelPost
  author: string
  identity?: ChannelView['avatar']
}) {
  const matchedIdentity = identity?.sourceId === post.sourceId ? identity : undefined
  return (
    <span className="channel-author-avatar">
      {post.plugin !== 'telegram' && post.avatarMediaId ? (
        <ChannelImage
          channelId={post.channelId}
          postId={post.id}
          mediaId={post.avatarMediaId}
          alt=""
          maxEdge={96}
          noDrag
          fallback={<ChannelAvatar social kind={post.plugin} avatar={matchedIdentity} name={author} />}
        />
      ) : (
        <ChannelAvatar social kind={post.plugin} avatar={matchedIdentity} name={author} />
      )}
    </span>
  )
}

export function ChannelPhotoGrid({
  post,
  photos,
  fullContent,
  postMode,
  isYouTube,
  youtubeDuration,
  downloadingMedia,
  savedMedia,
  imagesRef,
  buttonsRef,
  onOpenGallery,
  onDownloadMedia,
}: {
  post: ChannelPost
  photos: ChannelPost['media']
  fullContent: boolean
  postMode: boolean
  isYouTube: boolean
  youtubeDuration: string | null
  downloadingMedia: Record<string, boolean>
  savedMedia: Record<string, boolean>
  imagesRef: RefObject<Map<string, string>>
  buttonsRef: RefObject<Map<string, HTMLButtonElement>>
  onOpenGallery: (index: number) => void
  onDownloadMedia: (mediaId: string) => void
}) {
  if (!photos.length) return null
  return (
    <div className="channel-news-images" data-count={Math.min(photos.length, 4)}>
      {(fullContent ? photos : photos.slice(0, 4)).map((media, index) => (
        <div key={media.id} className="channel-news-image-tile">
          <button
            type="button"
            className="channel-news-image-open"
            ref={(element) => {
              if (element) buttonsRef.current?.set(media.id, element)
              else buttonsRef.current?.delete(media.id)
            }}
            aria-label={uiText('Preview {0}', [media.name])}
            onClick={() => onOpenGallery(index)}
          >
            <ChannelImage
              channelId={post.channelId}
              postId={post.id}
              mediaId={media.id}
              alt={media.name}
              maxEdge={postMode && post.plugin === 'youtube' ? 960 : 1280}
              onReady={(src) => imagesRef.current?.set(media.id, src)}
              onRelease={() => imagesRef.current?.delete(media.id)}
            />
            {isYouTube && index === 0 && (
              <>
                <span className="youtube-play-overlay" aria-hidden="true">
                  <span className="youtube-play-circle">
                    <Play size={22} fill="currentColor" strokeWidth={1.5} />
                  </span>
                </span>
                <span className="youtube-video-badge" aria-hidden="true">
                  {youtubeDuration ?? 'YouTube'}
                </span>
              </>
            )}
            {!fullContent && index === 3 && photos.length > 4 && (
              <span className="channel-image-more">+{photos.length - 4}</span>
            )}
          </button>
          <button
            type="button"
            className={'channel-photo-download' + (savedMedia[media.id] ? ' is-saved' : '')}
            data-photo-download={media.id}
            disabled={!!downloadingMedia[media.id]}
            aria-label={uiText(savedMedia[media.id] ? 'Open in Library' : 'Save image to channel folder')}
            title={uiText(savedMedia[media.id] ? 'Open channel folder in Library' : 'Save image to channel folder')}
            onClick={(event) => {
              event.stopPropagation()
              if (savedMedia[media.id]) void openChannelFolderInLibrary(post.channelId)
              else onDownloadMedia(media.id)
            }}
          >
            <Icon
              name={downloadingMedia[media.id] ? 'loading' : savedMedia[media.id] ? 'folder-library' : 'cloud-download'}
            />
          </button>
        </div>
      ))}
    </div>
  )
}
