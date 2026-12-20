import { useEffect, useRef, useState, type RefObject } from 'react';
import { translate as uiText, useI18n } from '../i18n';
import { formatMessageDateHeading } from '../message-time';

function localizeDateLabel(raw: string, isZh: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (isZh) {
    if (trimmed === 'Today') return '今天';
    if (trimmed === 'Yesterday') return '昨天';
    return uiText(trimmed);
  }
  if (trimmed === '今天') return 'Today';
  if (trimmed === '昨天') return 'Yesterday';
  return trimmed;
}

/**
 * Native Telegram-style floating scroll-only date pill.
 * Tracks the topmost visible `.message-date` inside `scrollRef` in rAF
 * and fades out gracefully after scrolling pauses.
 */
export function FloatingScrollDate({
  scrollRef,
  active = true,
  className = '',
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  active?: boolean;
  className?: string;
}) {
  const { language } = useI18n();
  const isZh = language === 'zh-CN';
  const isChannel = className.includes('is-channel');
  const [label, setLabel] = useState('');
  const [visible, setVisible] = useState(false);
  const [topOffset, setTopOffset] = useState<number | null>(null);
  const rafRef = useRef(0);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastLabelRef = useRef('');
  const lastMetricsRef = useRef<{ top: number; width: number } | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !active) {
      if (hideTimerRef.current !== undefined) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = undefined;
      }
      setVisible(false);
      lastMetricsRef.current = null;
      return;
    }

    lastMetricsRef.current = { top: el.scrollTop, width: el.clientWidth };
    let userScrolled = false;
    const markUserScroll = () => {
      userScrolled = true;
    };

    const update = () => {
      rafRef.current = 0;
      const container = scrollRef.current;
      if (!container) return;
      const top = container.scrollTop;
      const width = container.clientWidth;
      const prev = lastMetricsRef.current;
      lastMetricsRef.current = { top, width };
      // Ignore viewport resize reflows that clamp scrollTop without user scrolling.
      if (prev && Math.abs(prev.width - width) > 1) {
        setVisible(false);
        return;
      }
      if (!userScrolled) {
        setVisible(false);
        return;
      }
      if (prev && Math.abs(top - prev.top) < 6) {
        return;
      }
      const maxScroll = container.scrollHeight - container.clientHeight;
      if (top < 24 || maxScroll < 140) {
        setVisible(false);
        return;
      }
      const containerRect = container.getBoundingClientRect();
      const containerTop = containerRect.top;
      const containerBottom = containerRect.bottom;
      const parentEl = container.parentElement;
      const headerEl = parentEl?.querySelector<HTMLElement>(
        '.channel-reader-header, .message-thread-header, .conversation-header',
      );
      const headerBottom = headerEl ? Math.max(containerTop, headerEl.getBoundingClientRect().bottom) : containerTop;
      const visibleTop = Math.max(headerBottom, containerTop);
      if (!isChannel && parentEl) {
        const parentTop = parentEl.getBoundingClientRect().top;
        const nextTop = Math.max(8, Math.round(visibleTop - parentTop + 6));
        setTopOffset((cur) => (cur === nextTop ? cur : nextTop));
      }
      const threshold = visibleTop + 12;
      const markers = container.querySelectorAll<HTMLElement>('.message-date, .day-divider');
      let currentText = '';
      let inlineMarkerVisible = false;
      if (markers.length > 0) {
        let lo = 0;
        let hi = markers.length - 1;
        let firstAfter = markers.length;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (markers[mid].getBoundingClientRect().top > threshold) {
            firstAfter = mid;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
        const lastBeforeIdx = firstAfter - 1;
        if (lastBeforeIdx >= 0) {
          const rect = markers[lastBeforeIdx].getBoundingClientRect();
          if (rect.bottom >= visibleTop - 8 && rect.top <= containerBottom) inlineMarkerVisible = true;
          currentText = markers[lastBeforeIdx].textContent?.trim() ?? '';
        }
        if (!inlineMarkerVisible && firstAfter < markers.length) {
          const rect = markers[firstAfter].getBoundingClientRect();
          if (rect.bottom >= visibleTop - 8 && rect.top <= containerBottom) inlineMarkerVisible = true;
        }
      }
      if (!inlineMarkerVisible) {
        const unreadMarkers = container.querySelectorAll<HTMLElement>('[data-channel-unread], .unread-divider');
        for (const unreadEl of unreadMarkers) {
          const rect = unreadEl.getBoundingClientRect();
          if (rect.bottom >= visibleTop - 8 && rect.top <= visibleTop + 72) {
            inlineMarkerVisible = true;
            break;
          }
        }
      }
      if (inlineMarkerVisible) {
        setVisible(false);
        return;
      }
      if (!currentText) {
        const datedItems = container.querySelectorAll<HTMLElement>('[data-chat-item][data-post-time]');
        if (datedItems.length > 0) {
          let lo = 0;
          let hi = datedItems.length - 1;
          let foundIdx = -1;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (datedItems[mid].getBoundingClientRect().bottom > threshold - 12) {
              foundIdx = mid;
              hi = mid - 1;
            } else {
              lo = mid + 1;
            }
          }
          if (foundIdx >= 0) {
            const postTime = Number(datedItems[foundIdx].dataset.postTime);
            if (Number.isFinite(postTime) && postTime > 0) {
              currentText = uiText(formatMessageDateHeading(postTime));
            }
          }
        }
      }
      if (!currentText && markers.length > 0) {
        currentText = markers[0].textContent?.trim() ?? '';
      }
      if (!currentText) {
        setVisible(false);
        return;
      }
      if (currentText !== lastLabelRef.current) {
        lastLabelRef.current = currentText;
        setLabel(currentText);
      }
      setVisible(true);
      if (hideTimerRef.current !== undefined) clearTimeout(hideTimerRef.current);
      hideTimerRef.current = setTimeout(() => {
        hideTimerRef.current = undefined;
        setVisible(false);
      }, 1100);
    };

    const onScroll = () => {
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(update);
    };

    el.addEventListener('wheel', markUserScroll, { passive: true });
    el.addEventListener('touchmove', markUserScroll, { passive: true });
    el.addEventListener('pointerdown', markUserScroll, { passive: true });
    el.addEventListener('keydown', markUserScroll);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('wheel', markUserScroll);
      el.removeEventListener('touchmove', markUserScroll);
      el.removeEventListener('pointerdown', markUserScroll);
      el.removeEventListener('keydown', markUserScroll);
      el.removeEventListener('scroll', onScroll);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (hideTimerRef.current !== undefined) clearTimeout(hideTimerRef.current);
    };
  }, [scrollRef, active, isChannel]);

  if (!label) return null;
  const displayLabel = localizeDateLabel(label, isZh);

  return (
    <div
      className={`floating-scroll-date${className ? ` ${className}` : ''}`}
      data-visible={visible ? 'true' : 'false'}
      aria-hidden="true"
      style={
        !isChannel
          ? {
              left: 'auto',
              right: 14,
              ...(topOffset !== null ? { top: topOffset } : {}),
              transform: visible ? 'translate3d(0,0,0)' : 'translate3d(0,-6px,0)',
              pointerEvents: 'none',
            }
          : undefined
      }
    >
      <span className="floating-scroll-date-pill">
        <span key={displayLabel} className="floating-scroll-date-text">{displayLabel}</span>
      </span>
    </div>
  );
}
