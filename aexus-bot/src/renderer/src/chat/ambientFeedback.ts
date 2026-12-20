import { onInterfaceLanguageChange } from '../i18n';

export type AmbientFeedbackTone = 'accent' | 'success' | 'info' | 'warning' | 'error';

export type AmbientFeedbackSource =
  | 'system'
  | 'library'
  | 'conversation'
  | 'error';

export type AmbientFeedbackAction = {
  label: string;
  onClick: () => void | Promise<unknown>;
};

export type AmbientFeedbackInput = {
  icon?: string;
  label: string;
  detail?: string;
  tone?: AmbientFeedbackTone;
  source?: AmbientFeedbackSource;
  role?: 'status' | 'alert';
  durationMs?: number;
  action?: AmbientFeedbackAction;
  /** Queue behind the currently visible toast instead of clobbering concurrent notifications. */
  queue?: boolean;
  /** High-priority notifications (and errors) preempt normal toasts while preserving them in the queue. */
  priority?: 'normal' | 'high';
  /** Stable deduplication / replacement key (e.g. 'app-error', 'hub-origin-return'). */
  dedupeKey?: string;
  /** Conversation key (`employee:<id>`, `group:<id>`, `channel:<id>`) so entering that chat auto-dismisses it. */
  targetConversation?: string;
  /** Optional cleanup callback invoked when dismissed, expired, or replaced. */
  onDismiss?: () => void;
};

export type AmbientFeedbackItem = AmbientFeedbackInput & {
  id: number;
  tone: AmbientFeedbackTone;
  source: AmbientFeedbackSource;
  durationMs: number;
  createdAt: number;
};

export type AmbientFeedbackSnapshot = {
  item: AmbientFeedbackItem | null;
  queueCount: number;
};

type Listener = (item: AmbientFeedbackItem | null) => void;
type SnapshotListener = (snapshot: AmbientFeedbackSnapshot) => void;

const MAX_QUEUE = 16;
const listeners = new Set<Listener>();
const snapshotListeners = new Set<SnapshotListener>();
let nextId = 0;
let current: AmbientFeedbackItem | null = null;
const pendingQueue: AmbientFeedbackItem[] = [];

function notifyListeners(): void {
  const snap: AmbientFeedbackSnapshot = { item: current, queueCount: pendingQueue.length };
  for (const listener of listeners) listener(current);
  for (const listener of snapshotListeners) listener(snap);
}

function sameNotice(a: AmbientFeedbackItem, b: AmbientFeedbackItem): boolean {
  if (a.dedupeKey && b.dedupeKey) return a.dedupeKey === b.dedupeKey;
  if (a.targetConversation && b.targetConversation) {
    return a.targetConversation === b.targetConversation && a.label === b.label;
  }
  return a.label === b.label && a.detail === b.detail && a.tone === b.tone;
}

function safeOnDismiss(item: AmbientFeedbackItem | null | undefined): void {
  if (!item?.onDismiss) return;
  try {
    item.onDismiss();
  } catch {
    /* ignore dismiss callback errors */
  }
}

export function emitAmbientFeedback(input: AmbientFeedbackInput): number {
  const id = ++nextId;
  const tone: AmbientFeedbackTone = input.tone ?? 'accent';
  const source: AmbientFeedbackSource = input.source ?? (tone === 'error' ? 'error' : 'system');
  const durationMs =
    input.durationMs ?? (tone === 'error' ? 7500 : input.action ? 4600 : 2600);
  const item: AmbientFeedbackItem = {
    ...input,
    id,
    tone,
    source,
    durationMs,
    createdAt: Date.now(),
  };

  // Replace existing keyed item in place without creating duplicates.
  if (item.dedupeKey) {
    if (current?.dedupeKey === item.dedupeKey) {
      current = item;
      notifyListeners();
      return id;
    }
    const existingIdx = pendingQueue.findIndex((q) => q.dedupeKey === item.dedupeKey);
    if (existingIdx >= 0) {
      pendingQueue.splice(existingIdx, 1);
    }
  }

  const isHighPriority = item.priority === 'high' || tone === 'error';

  if (isHighPriority && current && current.priority !== 'high' && current.tone !== 'error') {
    // Preserve displaced non-error toast at front of queue so nothing is lost.
    if (pendingQueue.length >= MAX_QUEUE) pendingQueue.pop();
    pendingQueue.unshift(current);
    current = item;
    notifyListeners();
    return id;
  }

  if (input.queue && current) {
    if (sameNotice(current, item) || pendingQueue.some((queued) => sameNotice(queued, item))) {
      return current.id;
    }
    if (pendingQueue.length >= MAX_QUEUE) {
      const dropped = pendingQueue.shift();
      safeOnDismiss(dropped);
    }
    pendingQueue.push(item);
    notifyListeners();
    return id;
  }

  const displaced = current;
  current = item;
  notifyListeners();
  if (displaced && displaced.dedupeKey !== item.dedupeKey) {
    safeOnDismiss(displaced);
  }
  return id;
}

export function dismissAmbientFeedback(id?: number): void {
  if (id !== undefined && current?.id !== id) {
    const idx = pendingQueue.findIndex((item) => item.id === id);
    if (idx >= 0) {
      const [removed] = pendingQueue.splice(idx, 1);
      notifyListeners();
      safeOnDismiss(removed);
    }
    return;
  }
  if (!current) return;
  const dismissed = current;
  if (pendingQueue.length > 0) {
    const next = pendingQueue.shift()!;
    current = { ...next, createdAt: Date.now() };
    notifyListeners();
  } else {
    current = null;
    notifyListeners();
  }
  safeOnDismiss(dismissed);
}

export function dismissAmbientFeedbackByKey(dedupeKey: string): void {
  if (!dedupeKey) return;
  let changed = false;
  for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
    if (pendingQueue[i].dedupeKey === dedupeKey) {
      pendingQueue.splice(i, 1);
      changed = true;
    }
  }
  if (current?.dedupeKey === dedupeKey) {
    if (pendingQueue.length > 0) {
      const next = pendingQueue.shift()!;
      current = { ...next, createdAt: Date.now() };
    } else {
      current = null;
    }
    notifyListeners();
    return;
  }
  if (changed) notifyListeners();
}

export function dismissAmbientFeedbackForConversation(conversation: string): void {
  if (!conversation) return;
  let changed = false;
  for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
    if (pendingQueue[i].targetConversation === conversation) {
      pendingQueue.splice(i, 1);
      changed = true;
    }
  }
  if (current?.targetConversation === conversation) {
    dismissAmbientFeedback(current.id);
    return;
  }
  if (changed) notifyListeners();
}

export function clearAmbientFeedback(): void {
  if (!current && pendingQueue.length === 0) return;
  const dismissedCurrent = current;
  const dismissedQueued = pendingQueue.splice(0, pendingQueue.length);
  current = null;
  notifyListeners();
  safeOnDismiss(dismissedCurrent);
  for (const item of dismissedQueued) safeOnDismiss(item);
}

onInterfaceLanguageChange(() => {
  clearAmbientFeedback();
});

export function getAmbientFeedbackSnapshot(): AmbientFeedbackSnapshot {
  return { item: current, queueCount: pendingQueue.length };
}

export function subscribeAmbientFeedback(listener: Listener): () => void {
  listeners.add(listener);
  listener(current);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeAmbientFeedbackSnapshot(listener: SnapshotListener): () => void {
  snapshotListeners.add(listener);
  listener({ item: current, queueCount: pendingQueue.length });
  return () => {
    snapshotListeners.delete(listener);
  };
}
