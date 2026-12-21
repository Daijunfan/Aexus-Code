import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  dismissAmbientFeedback,
  dismissAmbientFeedbackByKey,
  dismissAmbientFeedbackForConversation,
  emitAmbientFeedback as emitBaseAmbientFeedback,
  subscribeAmbientFeedbackSnapshot,
  type AmbientFeedbackAction,
  type AmbientFeedbackInput,
  type AmbientFeedbackItem,
  type AmbientFeedbackSource,
  type AmbientFeedbackTone,
} from '../chat/ambientFeedback';
import { motionAllowed, playMessageMotion, springEase } from '../chat/surfaceMotion';
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../chat/telegramRipple';
import { translate as uiText, useI18n } from '../i18n';
import { resolveScopedRoot, useHostRuntime } from '../runtime/hostContext';
import { Icon } from './Icon';

export type ExtendedAmbientFeedbackInput = AmbientFeedbackInput & {
  /** Shorthand undo callback automatically wired to the feedback pill's action button. */
  undo?: () => void | Promise<unknown>;
  /** Custom label for `undo` (or fallback label for `action`), defaults to translated `'Undo'`. */
  actionLabel?: string;
};

/**
 * Unified global toast & feedback emitter.
 * Supports `{ undo?: () => void, actionLabel?: string }` shorthand in addition to full `AmbientFeedbackInput`.
 */
export function emitAmbientFeedback(input: ExtendedAmbientFeedbackInput): number {
  const { undo, actionLabel, action, ...rest } = input;
  const resolvedAction: AmbientFeedbackAction | undefined = action
    ? { label: action.label || actionLabel || uiText('Undo'), onClick: action.onClick }
    : undo
      ? { label: actionLabel || uiText('Undo'), onClick: undo }
      : undefined;
  return emitBaseAmbientFeedback({
    ...rest,
    ...(resolvedAction ? { action: resolvedAction } : {}),
  });
}

export {
  dismissAmbientFeedback,
  dismissAmbientFeedbackByKey,
  dismissAmbientFeedbackForConversation,
  type AmbientFeedbackAction,
  type AmbientFeedbackInput,
  type AmbientFeedbackItem,
  type AmbientFeedbackSource,
  type AmbientFeedbackTone,
};

const EXIT_MS = 190;

const BOTTOM_OBSTACLE_SELECTOR = [
  '.group-composer',
  '.message-composer',
  '.employee-workbench .composer',
  '.conversation-dialog .composer',
  '.composer',
  '.composer-floating-rail',
  '.message-jump-latest:not([data-visible="false"])',
  '.channel-jump-latest[data-visible="true"]',
  '.message-reply-preview',
  '.group-reply-preview',
  '.composer-reply-bar',
  '.group-mention-menu',
  '.private-mention-menu',
  '.slash-palette',
  '.native-composer-options',
].join(', ');

function isElementVisiblyRendered(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  if (el.dataset.visible === 'false') return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
}

function resolveActiveStage(scopedRoot: HTMLElement, isEmbedded: boolean): HTMLElement | null {
  const standalone =
    scopedRoot.querySelector<HTMLElement>('.conversation-layer:not([hidden]):not([inert]) .employee-workbench') ??
    scopedRoot.querySelector<HTMLElement>('.conversation-layer:not([hidden]):not([inert]) .conversation-dialog');
  if (standalone && standalone.getBoundingClientRect().width > 0) return standalone;

  const layout = scopedRoot.querySelector<HTMLElement>('.office-layout');
  if (!layout) return isEmbedded && scopedRoot !== document.documentElement ? scopedRoot : null;
  const view = layout.dataset.activeView;
  if (view === 'library') {
    return (
      layout.querySelector<HTMLElement>('.library-view:not([hidden]) > .library-content') ??
      layout.querySelector<HTMLElement>('.library-view:not([hidden])')
    );
  }
  if (view === 'news') {
    const newsStage = layout.querySelector<HTMLElement>('.news-view:not([hidden]) > .message-stage');
    if (newsStage && newsStage.getBoundingClientRect().width > 0) return newsStage;
    const newsView = layout.querySelector<HTMLElement>('.news-view:not([hidden])');
    if (newsView) return newsView;
  }
  const msgStage = layout.querySelector<HTMLElement>('.message-view:not([hidden]) > .message-stage');
  if (msgStage && msgStage.getBoundingClientRect().width > 0) return msgStage;
  return (
    layout.querySelector<HTMLElement>('.message-view:not([hidden])') ??
    (isEmbedded && scopedRoot !== document.documentElement ? scopedRoot : null)
  );
}

function resolvePositionContainingBlockRect(
  hostEl: HTMLElement,
  scopedRoot: HTMLElement,
): { left: number; top: number; right: number; bottom: number } | null {
  const pos = getComputedStyle(hostEl).position;
  if (pos === 'absolute') {
    const cb = (hostEl.offsetParent as HTMLElement | null) ?? scopedRoot;
    const r = cb.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  }
  if (pos === 'fixed') {
    for (let anc = hostEl.parentElement; anc && anc !== document.documentElement; anc = anc.parentElement) {
      const cs = getComputedStyle(anc);
      const contain = cs.contain || '';
      if (
        /\b(layout|paint|content|strict)\b/.test(contain) ||
        (cs.transform && cs.transform !== 'none') ||
        (cs.filter && cs.filter !== 'none') ||
        (cs.perspective && cs.perspective !== 'none') ||
        (cs.backdropFilter && cs.backdropFilter !== 'none')
      ) {
        const r = anc.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }
    }
  }
  return null;
}

export function AmbientFeedbackIsland() {
  useI18n();
  const hostRuntime = useHostRuntime();
  const [item, setItem] = useState<AmbientFeedbackItem | null>(null);
  const [queueCount, setQueueCount] = useState(0);
  const [phase, setPhase] = useState<'enter' | 'exit'>('enter');
  const [hovered, setHovered] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const remainingRef = useRef(0);
  const startedAtRef = useRef(0);
  const activeIdRef = useRef(0);
  const prevRenderedIdRef = useRef<number | null>(null);

  const clearTimers = () => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    if (exitTimerRef.current !== undefined) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = undefined;
    }
  };

  useEffect(() => {
    return subscribeAmbientFeedbackSnapshot(({ item: next, queueCount: nextQueueCount }) => {
      setQueueCount(nextQueueCount);
      // Queue count update alone without changing the active notification should not reset timers.
      if (next && activeIdRef.current === next.id) {
        setItem(next);
        return;
      }
      clearTimers();
      if (!next) {
        activeIdRef.current = 0;
        setPhase('exit');
        exitTimerRef.current = setTimeout(() => {
          exitTimerRef.current = undefined;
          setItem(null);
        }, EXIT_MS);
        return;
      }
      activeIdRef.current = next.id;
      remainingRef.current = next.durationMs;
      startedAtRef.current = Date.now();
      setHovered(false);
      setPhase('enter');
      setItem(next);
    });
  }, []);

  useEffect(() => {
    if (!item || phase === 'exit' || hovered) return;
    const trackedId = item.id;
    startedAtRef.current = Date.now();
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      dismissAmbientFeedback(trackedId);
    }, remainingRef.current);
    return () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
        if (activeIdRef.current === trackedId) {
          const elapsed = Date.now() - startedAtRef.current;
          remainingRef.current = Math.max(600, remainingRef.current - elapsed);
        }
      }
    };
  }, [item?.id, phase, hovered]);

  useEffect(() => () => clearTimers(), []);

  // Morphing GPU spring bump when replacing an already-mounted toast.
  useLayoutEffect(() => {
    const pill = pillRef.current;
    if (!item || !pill) {
      prevRenderedIdRef.current = null;
      return;
    }
    const prevId = prevRenderedIdRef.current;
    prevRenderedIdRef.current = item.id;
    if (prevId !== null && prevId !== item.id && motionAllowed()) {
      playMessageMotion(
        pill,
        [{ transform: 'scale(1.032)' }, { transform: 'scale(1)' }],
        170,
        undefined,
        springEase,
      );
    }
  }, [hostRuntime.mode, hostRuntime.rootElement, item?.id]);

  // Center relative to active content stage & dynamically clear active composers ONLY while item !== null.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!item || !host) return;

    let observedStage: HTMLElement | null = null;
    const observedObstacles = new Set<HTMLElement>();
    let rafId = 0;

    const scheduleUpdate = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        updatePosition();
      });
    };

    const ro = new ResizeObserver(() => scheduleUpdate());
    const stageMo = new MutationObserver(() => scheduleUpdate());

    function syncObservers(nextStage: HTMLElement | null, obstacles: HTMLElement[]) {
      if (observedStage !== nextStage) {
        if (observedStage) {
          ro.unobserve(observedStage);
          stageMo.disconnect();
        }
        observedStage = nextStage;
        if (observedStage) {
          ro.observe(observedStage);
          stageMo.observe(observedStage, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['hidden', 'data-visible', 'class', 'style'],
          });
        }
      }
      const nextSet = new Set(obstacles);
      for (const prev of observedObstacles) {
        if (!nextSet.has(prev)) {
          ro.unobserve(prev);
          observedObstacles.delete(prev);
        }
      }
      for (const el of nextSet) {
        if (!observedObstacles.has(el)) {
          ro.observe(el);
          observedObstacles.add(el);
        }
      }
    }

    function updatePosition() {
      const currentHost = hostRef.current;
      if (!currentHost) return;
      const scopedRoot = resolveScopedRoot(currentHost ?? hostRuntime.rootElement);
      const isEmbedded =
        hostRuntime.mode === 'embedded' || scopedRoot.dataset.hostMode === 'embedded';
      const stage = resolveActiveStage(scopedRoot, isEmbedded);
      if (!stage) {
        syncObservers(null, []);
        delete currentHost.dataset.placement;
        currentHost.style.removeProperty('top');
        currentHost.style.removeProperty('right');
        currentHost.style.removeProperty('bottom');
        currentHost.style.removeProperty('left');
        currentHost.style.removeProperty('max-width');
        return;
      }
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0) {
        syncObservers(stage, []);
        return;
      }

      const activeObstacles = Array.from(
        stage.querySelectorAll<HTMLElement>(BOTTOM_OBSTACLE_SELECTOR),
      ).filter(isElementVisiblyRendered);
      syncObservers(stage, activeObstacles);

      const rawZoom = parseFloat(scopedRoot.style.zoom || getComputedStyle(scopedRoot).zoom || '1');
      const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;

      if (isEmbedded && scopedRoot !== document.documentElement) {
        const containerRect = scopedRoot.getBoundingClientRect();
        if (containerRect.width <= 0 || containerRect.height <= 0) return;
        const cLeft = containerRect.left / zoom;
        const cTop = containerRect.top / zoom;
        const cRight = containerRect.right / zoom;
        const cBottom = containerRect.bottom / zoom;
        const cWidth = containerRect.width / zoom;

        const sLeft = Math.max(cLeft, rect.left / zoom);
        const sRight = Math.min(cRight, rect.right / zoom);
        const sTop = Math.max(cTop, rect.top / zoom);
        const sBottom = Math.min(cBottom, rect.bottom / zoom);
        const stageWidth = Math.max(0, sRight - sLeft);
        const stageHeight = Math.max(0, sBottom - sTop);

        let minObstacleTop = cBottom;
        for (const obstacle of activeObstacles) {
          const oRect = obstacle.getBoundingClientRect();
          if (oRect.width <= 0 || oRect.height <= 0) continue;
          const oTop = oRect.top / zoom;
          const oBottom = oRect.bottom / zoom;
          if (oBottom <= sTop || oTop >= cBottom + 4) continue;
          if (oTop < sTop + stageHeight * 0.35) continue;
          if (oTop < minObstacleTop) minObstacleTop = oTop;
        }

        const hasObstacle = minObstacleTop < cBottom;
        const bottomClearance = hasObstacle ? Math.max(24, cBottom - minObstacleTop + 14) : 24;
        const headerRect = scopedRoot.querySelector<HTMLElement>('.company-header')?.getBoundingClientRect();
        const headerBottom = headerRect ? headerRect.bottom / zoom : cTop + 54;
        const tightBottom =
          hasObstacle &&
          (bottomClearance > Math.min(250, stageHeight * 0.44) ||
            cBottom - bottomClearance - 44 < Math.max(headerBottom + 24, sTop + stageHeight * 0.44));

        const cbRaw = resolvePositionContainingBlockRect(currentHost, scopedRoot);
        const cbLeft = cbRaw ? cbRaw.left / zoom : 0;
        const cbTop = cbRaw ? cbRaw.top / zoom : 0;
        const cbRight = cbRaw ? cbRaw.right / zoom : window.innerWidth / zoom;
        const cbBottom = cbRaw ? cbRaw.bottom / zoom : window.innerHeight / zoom;

        if (tightBottom) {
          const targetTop = Math.min(cBottom - 44, Math.max(headerBottom + 10, sTop + 10, cTop + 10));
          const targetRightEdge = Math.min(cRight - 14, Math.max(cLeft + 174, sRight - 14));
          currentHost.dataset.placement = 'top-right';
          currentHost.style.top = `${Math.round(targetTop - cbTop)}px`;
          currentHost.style.right = `${Math.round(Math.max(0, cbRight - targetRightEdge))}px`;
          currentHost.style.removeProperty('bottom');
          currentHost.style.removeProperty('left');
          currentHost.style.maxWidth = `${Math.round(Math.max(160, Math.min(440, stageWidth - 28, cWidth - 28)))}px`;
        } else {
          const maxW = Math.max(160, Math.min(520, stageWidth - 28, cWidth - 28));
          const halfGuard = Math.min(maxW / 2, Math.max(14, cWidth / 2 - 14));
          const rawCenter = sLeft + stageWidth / 2;
          const targetCenter = Math.max(cLeft + halfGuard, Math.min(cRight - halfGuard, rawCenter));
          const targetBottomEdge = Math.max(cTop + 44, cBottom - bottomClearance);
          delete currentHost.dataset.placement;
          currentHost.style.removeProperty('top');
          currentHost.style.removeProperty('right');
          currentHost.style.bottom = `${Math.round(cbBottom - targetBottomEdge)}px`;
          currentHost.style.left = `${Math.round(targetCenter - cbLeft)}px`;
          currentHost.style.maxWidth = `${Math.round(maxW)}px`;
        }
        return;
      }

      const viewportW = window.innerWidth / zoom;
      const viewportH = window.innerHeight / zoom;
      const stageTop = rect.top / zoom;
      const stageWidth = rect.width / zoom;
      const stageHeight = rect.height / zoom;

      let minObstacleTop = viewportH;
      for (const obstacle of activeObstacles) {
        const oRect = obstacle.getBoundingClientRect();
        if (oRect.width <= 0 || oRect.height <= 0) continue;
        const oTop = oRect.top / zoom;
        const oBottom = oRect.bottom / zoom;
        if (oBottom <= stageTop || oTop >= viewportH + 4) continue;
        if (oTop < stageTop + stageHeight * 0.35) continue;
        if (oTop < minObstacleTop) minObstacleTop = oTop;
      }

      const hasObstacle = minObstacleTop < viewportH;
      const bottomClearance = hasObstacle ? Math.max(24, viewportH - minObstacleTop + 14) : 24;
      const headerRect = scopedRoot.querySelector<HTMLElement>('.company-header')?.getBoundingClientRect();
      const headerBottom = headerRect ? headerRect.bottom / zoom : 54;
      const tightBottom =
        hasObstacle &&
        (bottomClearance > Math.min(250, stageHeight * 0.44) ||
          viewportH - bottomClearance - 44 < Math.max(headerBottom + 24, stageTop + stageHeight * 0.44));

      if (tightBottom) {
        currentHost.dataset.placement = 'top-right';
        currentHost.style.top = `${Math.round(Math.max(headerBottom + 10, stageTop + 10))}px`;
        currentHost.style.right = `${Math.round(Math.max(14, viewportW - rect.right / zoom + 14))}px`;
        currentHost.style.removeProperty('bottom');
        currentHost.style.removeProperty('left');
        currentHost.style.maxWidth = `${Math.max(200, Math.min(440, stageWidth - 28))}px`;
      } else {
        delete currentHost.dataset.placement;
        currentHost.style.removeProperty('top');
        currentHost.style.removeProperty('right');
        currentHost.style.bottom = `${Math.round(bottomClearance)}px`;
        const center = (rect.left + rect.width / 2) / zoom;
        currentHost.style.left = `${center}px`;
        currentHost.style.maxWidth = `${Math.max(200, Math.min(520, stageWidth - 28))}px`;
      }
    }

    updatePosition();
    const initialScopedRoot = resolveScopedRoot(host ?? hostRuntime.rootElement);
    if (initialScopedRoot !== document.documentElement) ro.observe(initialScopedRoot);
    const layout = initialScopedRoot.querySelector<HTMLElement>('.office-layout');
    if (layout) ro.observe(layout);
    const chatsView = layout?.querySelector<HTMLElement>('.chats-view');
    const mo = layout
      ? new MutationObserver(() => {
          updatePosition();
          scheduleUpdate();
        })
      : null;
    if (layout && mo) {
      mo.observe(layout, { attributes: true, attributeFilter: ['data-active-view', 'class'] });
      if (chatsView) {
        mo.observe(chatsView, {
          attributes: true,
          attributeFilter: ['data-chats-subpage-active', 'hidden', 'class'],
        });
      }
    }
    window.addEventListener('resize', scheduleUpdate);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      mo?.disconnect();
      stageMo.disconnect();
      ro.disconnect();
      observedObstacles.clear();
      window.removeEventListener('resize', scheduleUpdate);
    };
  }, [hostRuntime.mode, hostRuntime.rootElement, item?.id]);

  if (!item) return null;

  const isError = item.tone === 'error' || item.source === 'error';
  const liveRole = item.role ?? (isError ? 'alert' : 'status');
  const iconName =
    item.icon ??
    (item.tone === 'success'
      ? 'check'
      : item.tone === 'warning' || item.tone === 'error'
        ? 'warning'
        : 'info');

  const drawCheck = item.tone === 'success' && iconName === 'check';

  return (
    <div
      ref={hostRef}
      className="ambient-feedback-host"
      data-unified-toast-host="true"
      aria-live={liveRole === 'alert' ? 'assertive' : 'polite'}
      aria-atomic="true"
    >
      <div
        ref={pillRef}
        role={liveRole}
        className={`ambient-feedback-pill${item.source === 'error' ? ' app-error' : ''}`}
        data-tone={item.tone}
        data-toast-source={item.source}
        data-phase={phase}
        data-paused={hovered ? 'true' : 'false'}
        data-has-action={item.action ? 'true' : undefined}
        style={{ '--ambient-duration': `${item.durationMs}ms` } as React.CSSProperties}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocusCapture={() => setHovered(true)}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHovered(false);
        }}
        onPointerDownCapture={(e) => handleTelegramRipplePointerDown(e, '.ambient-feedback-action')}
        onClickCapture={(e) => handleTelegramRippleClick(e, '.ambient-feedback-action')}
      >
        <span className="ambient-feedback-icon" aria-hidden="true">
          {drawCheck ? (
            <svg
              key={item.id}
              className="ambient-check-svg"
              width="14"
              height="14"
              viewBox="0 0 14 14"
              fill="none"
            >
              <path
                d="M3 7.4L5.7 10.1L11 4.3"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : (
            <Icon name={iconName} />
          )}
        </span>
        <span className="ambient-feedback-copy">
          <strong>{item.label}</strong>
          {item.detail && <small>{item.detail}</small>}
        </span>
        {queueCount > 0 && (
          <span
            className="ambient-feedback-queue"
            data-toast-queue-count={queueCount}
            title={uiText('{0} more notifications queued', [queueCount])}
          >
            +{queueCount}
          </span>
        )}
        {item.action && (
          <button
            type="button"
            className="ambient-feedback-action"
            onClick={() => {
              const fn = item.action!.onClick;
              dismissAmbientFeedback(item.id);
              void fn();
            }}
          >
            {item.action.label}
          </button>
        )}
        <button
          type="button"
          className="ambient-feedback-close"
          aria-label={isError ? uiText('Dismiss error') : uiText('Dismiss notification')}
          title={isError ? uiText('Dismiss error') : uiText('Dismiss notification')}
          onClick={() => dismissAmbientFeedback(item.id)}
        >
          <Icon name="close" />
        </button>
        <span key={item.id} className="ambient-feedback-progress" aria-hidden="true" />
      </div>
    </div>
  );
}
