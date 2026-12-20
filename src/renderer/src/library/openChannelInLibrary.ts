import type { LibrarySearchItem } from '../../../shared/library-api';
import type { HubNavigationIntent } from '../../../shared/hub-entity';
import { api } from '../api';
import { recordHubHistoryLocation } from '../navigation/hubActivityStore';

export const LIBRARY_TARGET_FOLDER_KEY = 'aexus.libraryTargetFolderId';
export const LIBRARY_TARGET_LABEL_KEY = 'aexus.libraryTargetFolderLabel';
export const LIBRARY_OPEN_FOLDER_EVENT = 'aexus:library-open-folder';
export const LIBRARY_TARGET_HIT_KEY = 'aexus.libraryTargetSearchHit';
export const LIBRARY_OPEN_HIT_EVENT = 'aexus:library-open-hit';
export const HUB_NAVIGATION_INTENT_EVENT = 'aexus:hub-navigation-intent';

export type LibraryFolderJumpDetail = {
  folderId: string;
  label?: string;
};

let pendingLibrarySearchHit: LibrarySearchItem | null = null;
let pendingLibraryFolderJump: LibraryFolderJumpDetail | null = null;
let pendingLibraryIntent: HubNavigationIntent | null = null;
let intentSeq = 0;

export function enqueueLibraryNavigationIntent(intent: HubNavigationIntent): void {
  pendingLibraryIntent = intent;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<HubNavigationIntent>(HUB_NAVIGATION_INTENT_EVENT, { detail: intent }),
    );
  }
}

export function consumePendingLibraryNavigationIntent(): HubNavigationIntent | null {
  const next = pendingLibraryIntent;
  pendingLibraryIntent = null;
  return next;
}

export function consumePendingLibraryFolderJump(): LibraryFolderJumpDetail | null {
  const next = pendingLibraryFolderJump;
  pendingLibraryFolderJump = null;
  return next;
}

/**
 * Navigate from any view directly into a Library search hit (file or Cloud Host)
 * whether Library is already mounted or not.
 */
export async function openSearchHitInLibrary(hit: LibrarySearchItem): Promise<void> {
  const title = hit.title;

  pendingLibrarySearchHit = hit;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<LibrarySearchItem>(LIBRARY_OPEN_HIT_EVENT, { detail: hit }));
  }
  await api.call('view.open', {
    kind: 'settings',
    settings: 'library',
    librarySection: hit.domain === 'hosts' ? 'hosts' : 'files',
  });

  recordHubHistoryLocation({
    kind: 'library',
    section: hit.domain === 'hosts' ? 'hosts' : 'files',
    ...(title ? { title } : {}),
  });
}

export function consumePendingLibrarySearchHit(): LibrarySearchItem | null {
  const next = pendingLibrarySearchHit;
  pendingLibrarySearchHit = null;
  return next;
}

/**
 * Navigate from any view (e.g. a Channel in Messages) directly into the
 * corresponding folder inside Library (`Chats & Channels -> <Channel Name>`).
 */
export async function openChannelFolderInLibrary(channelId: string, channelName?: string): Promise<void> {
  const folderId = channelId.startsWith('channel:') ? channelId : `channel:${channelId}`;
  const detail: LibraryFolderJumpDetail = { folderId, label: channelName };
  pendingLibraryFolderJump = detail;
  enqueueLibraryNavigationIntent({
    intentId: ++intentSeq,
    domain: 'library',
    entityRef: {
      kind: 'library',
      section: 'files',
      folderId,
      ...(channelName ? { title: channelName } : {}),
    },
    timestamp: Date.now(),
  });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<LibraryFolderJumpDetail>(LIBRARY_OPEN_FOLDER_EVENT, {
        detail,
      }),
    );
  }
  await api.call('view.open', { kind: 'settings', settings: 'library', librarySection: 'files' });
  recordHubHistoryLocation({
    kind: 'library',
    section: 'files',
    folderId,
    ...(channelName ? { title: channelName } : {}),
  });
}
