import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';

import { motionAllowed } from './surfaceMotion';

const FADE_IN_DURATION_MS = 75;
const MIN_EXPAND_BEFORE_FADE_MS = 120;
const FADE_OUT_DURATION_MS = 320;
const DRAG_FADE_DURATION_MS = 130;
const KEYBOARD_HOLD_MS = 150;
const MAX_HOLD_BEFORE_FADE_MS = 650;
const FAILSAFE_CLEANUP_MS = 4000;
const MAX_ACTIVE_WAVES = 3;
const MIN_RIPPLE_HOST_PX = 12;
const EXPAND_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const FADE_EASING = 'cubic-bezier(0.25, 0.1, 0.25, 1)';

const GLOBAL_RIPPLE_SELECTOR = [
  'button',
  '[role="button"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="option"]',
  'summary',
  '.message-contact',
  '.message-archive-entry',
  '.library-nav-row',
  '.library-file-card',
  '.library-folder-card',
  '.settings-nav-item',
  '.channel-source-chip',
  '.message-folder',
].join(', ');

const SKIP_HOST_SELECTOR =
  ':disabled, [aria-disabled="true"], [data-no-ripple], .no-ripple, input, textarea, select, [contenteditable="true"]';

const SKIP_ORIGIN_SELECTOR = 'input, textarea, select, [contenteditable="true"], [data-no-ripple="true"], .no-ripple';

const ACCENT_SURFACE_SELECTOR = [
  '.selected',
  '.primary',
  '[data-variant="primary"]',
  '.send-btn.send',
  '.group-send',
  '.channel-source-chip.active',
  '.channel-source-chip[data-selected="true"]',
  '.channel-all-sources[aria-pressed="true"]',
  '.is-primary',
  '.btn-primary',
].join(', ');

/** Tracks native events already handled by an explicit component ripple handler to prevent duplicates. */
const handledRippleEvents = new WeakSet<Event>();

/** Analytical evaluation of CSS `ease-out` (cubic-bezier(0, 0, 0.58, 1)) to avoid forced style recalc. */
function easeOutProgress(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let u = t;
  for (let i = 0; i < 4; i++) {
    const inv = 1 - u;
    const x = 1.74 * inv * u * u + u * u * u;
    const dx = 3.48 * u - 2.22 * u * u;
    if (Math.abs(dx) < 1e-5) break;
    u = Math.max(0, Math.min(1, u - (x - t) / dx));
  }
  return 3 * u * u - 2 * u * u * u;
}

function resolveRippleTone(target: HTMLElement): string | undefined {
  const explicit = target.dataset.rippleTone;
  if (explicit) return explicit;
  if (target.matches(ACCENT_SURFACE_SELECTOR)) return 'accent';
  return undefined;
}

function ensureRippleLayer(target: HTMLElement): HTMLSpanElement {
  let layer = target.querySelector<HTMLSpanElement>(':scope > .tg-ripple-layer');
  if (!layer) {
    if (getComputedStyle(target).position === 'static') {
      target.dataset.tgRipplePositioned = 'true';
    }
    layer = document.createElement('span');
    layer.className = 'tg-ripple-layer';
    layer.setAttribute('aria-hidden', 'true');
    target.prepend(layer);
  }
  const tone = resolveRippleTone(target);
  if (tone) layer.dataset.rippleTone = tone;
  else delete layer.dataset.rippleTone;
  return layer;
}

function pruneRippleLayer(layer: HTMLSpanElement) {
  if (layer.isConnected && layer.childElementCount === 0) {
    const host = layer.parentElement;
    layer.remove();
    if (host && host.dataset.tgRipplePositioned === 'true') {
      delete host.dataset.tgRipplePositioned;
    }
  }
}

function isRippleEligible(target: HTMLElement | null): target is HTMLElement {
  if (!target || !target.isConnected) return false;
  if (target.matches(SKIP_HOST_SELECTOR)) return false;
  if (target.closest('[data-no-ripple="true"], .no-ripple')) return false;
  return true;
}

/**
 * Authentic Telegram-style whisper-soft water ripple:
 * 1) Gently blooms from the exact pointer coordinates with a feathered neutral or accent veil.
 * 2) Scales expansion duration smoothly to element size so small chips feel crisp and wide rows flow gracefully.
 * 3) Holds briefly while pressed and dissolves from its exact current opacity while still gliding outward — zero hard ring, zero pop.
 */
export function spawnTelegramRipple(
  target: HTMLElement | null,
  origin?: { clientX: number; clientY: number; pointerId?: number },
): void {
  if (!isRippleEligible(target) || !motionAllowed()) return;

  const rect = target.getBoundingClientRect();
  if (rect.width < MIN_RIPPLE_HOST_PX || rect.height < MIN_RIPPLE_HOST_PX) return;

  const width = target.offsetWidth || rect.width;
  const height = target.offsetHeight || rect.height;
  const scaleX = width ? rect.width / width : 1;
  const scaleY = height ? rect.height / height : 1;
  const x = origin ? Math.max(0, Math.min(width, (origin.clientX - rect.left) / scaleX)) : width / 2;
  const y = origin ? Math.max(0, Math.min(height, (origin.clientY - rect.top) / scaleY)) : height / 2;
  // Slightly wider radius keeps the feathered 82%..100% halo softly washing over corners
  const radius = Math.hypot(Math.max(x, width - x), Math.max(y, height - y)) * 1.18;
  const expandDuration = Math.round(Math.min(440, Math.max(340, radius * 1.4)));

  const layer = ensureRippleLayer(target);
  while (layer.childElementCount >= MAX_ACTIVE_WAVES) {
    layer.firstElementChild?.remove();
  }

  const wave = document.createElement('span');
  wave.className = 'tg-ripple-wave';
  wave.dataset.tgRipple = 'expanding';
  wave.style.left = `${x - radius}px`;
  wave.style.top = `${y - radius}px`;
  wave.style.width = `${radius * 2}px`;
  wave.style.height = `${radius * 2}px`;
  layer.append(wave);

  if (typeof wave.animate !== 'function') {
    wave.remove();
    pruneRippleLayer(layer);
    return;
  }

  const startedAt = performance.now();
  const expandAnim = wave.animate(
    [{ transform: 'scale(0.14)' }, { transform: 'scale(1)' }],
    { duration: expandDuration, easing: EXPAND_EASING, fill: 'forwards' },
  );
  const fadeInAnim = wave.animate(
    [{ opacity: 0 }, { opacity: 1 }],
    { duration: FADE_IN_DURATION_MS, easing: 'ease-out', fill: 'forwards' },
  );

  let released = false;
  let destroyed = false;
  let fadeTimer: ReturnType<typeof setTimeout> | undefined;
  let holdCapTimer: ReturnType<typeof setTimeout> | undefined;
  let failsafeTimer: ReturnType<typeof setTimeout> | undefined;
  let fadeOutAnim: Animation | undefined;
  let sortObserver: MutationObserver | undefined;

  const cleanupListeners = () => {
    window.removeEventListener('pointerup', onPointerEnd, true);
    window.removeEventListener('pointercancel', onPointerEnd, true);
    window.removeEventListener('blur', onBlur);
    target.removeEventListener('pointerleave', onPointerLeave);
    if (holdCapTimer !== undefined) {
      clearTimeout(holdCapTimer);
      holdCapTimer = undefined;
    }
    sortObserver?.disconnect();
    sortObserver = undefined;
  };

  const destroyWave = () => {
    if (destroyed) return;
    destroyed = true;
    cleanupListeners();
    if (fadeTimer !== undefined) {
      clearTimeout(fadeTimer);
      fadeTimer = undefined;
    }
    if (failsafeTimer !== undefined) {
      clearTimeout(failsafeTimer);
      failsafeTimer = undefined;
    }
    expandAnim.cancel();
    fadeInAnim.cancel();
    fadeOutAnim?.cancel();
    wave.remove();
    pruneRippleLayer(layer);
  };

  const beginFade = (fast: boolean) => {
    if (destroyed || !wave.isConnected) {
      destroyWave();
      return;
    }
    wave.dataset.tgRipple = 'fading';
    const elapsed = performance.now() - startedAt;
    const t = elapsed / FADE_IN_DURATION_MS;
    const currentOpacity = t >= 1 ? 1 : Math.max(0.05, Math.min(1, easeOutProgress(t)));
    fadeInAnim.cancel();
    fadeOutAnim = wave.animate(
      [{ opacity: currentOpacity }, { opacity: 0 }],
      { duration: fast ? DRAG_FADE_DURATION_MS : FADE_OUT_DURATION_MS, easing: FADE_EASING, fill: 'forwards' },
    );
    fadeOutAnim.addEventListener('finish', destroyWave, { once: true });
    fadeOutAnim.addEventListener('cancel', destroyWave, { once: true });
  };

  const release = (fast = false) => {
    if (released || destroyed) return;
    released = true;
    cleanupListeners();
    if (fast) {
      beginFade(true);
      return;
    }
    const elapsed = performance.now() - startedAt;
    const delay = Math.max(0, MIN_EXPAND_BEFORE_FADE_MS - elapsed);
    if (delay <= 8) {
      beginFade(false);
    } else {
      fadeTimer = setTimeout(() => {
        fadeTimer = undefined;
        beginFade(false);
      }, delay);
    }
  };

  const onPointerEnd = (event: PointerEvent) => {
    if (origin?.pointerId !== undefined && event.pointerId !== origin.pointerId) return;
    release(false);
  };

  const onPointerLeave = (event: PointerEvent) => {
    if (origin?.pointerId !== undefined && event.pointerId !== origin.pointerId) return;
    release(false);
  };

  const onBlur = () => release(true);

  failsafeTimer = setTimeout(destroyWave, FAILSAFE_CLEANUP_MS);

  if (origin) {
    window.addEventListener('pointerup', onPointerEnd, true);
    window.addEventListener('pointercancel', onPointerEnd, true);
    window.addEventListener('blur', onBlur);
    target.addEventListener('pointerleave', onPointerLeave);
    holdCapTimer = setTimeout(() => {
      holdCapTimer = undefined;
      release(false);
    }, MAX_HOLD_BEFORE_FADE_MS);
    const sortRow = target.closest<HTMLElement>('[data-sort-key]');
    if (sortRow) {
      sortObserver = new MutationObserver(() => {
        if (sortRow.dataset.sortDragging === 'true') release(true);
      });
      sortObserver.observe(sortRow, { attributes: true, attributeFilter: ['data-sort-dragging'] });
    }
  } else {
    fadeTimer = setTimeout(() => {
      fadeTimer = undefined;
      release(false);
    }, KEYBOARD_HOLD_MS);
  }
}

export function handleTelegramRipplePointerDown(
  event: ReactPointerEvent<HTMLElement>,
  selector: string,
): void {
  if (event.button !== 0 || !event.isPrimary) return;
  if (handledRippleEvents.has(event.nativeEvent)) return;
  const host = (event.target as Element | null)?.closest<HTMLElement>(selector);
  if (!host || !event.currentTarget.contains(host)) return;
  handledRippleEvents.add(event.nativeEvent);
  spawnTelegramRipple(host, {
    clientX: event.clientX,
    clientY: event.clientY,
    pointerId: event.pointerId,
  });
}

export function handleTelegramRippleClick(
  event: ReactMouseEvent<HTMLElement>,
  selector: string,
): void {
  // Pointer clicks already started their ripple on pointerdown; spawn centered ripple for keyboard activation.
  if (event.detail !== 0) return;
  if (handledRippleEvents.has(event.nativeEvent)) return;
  const host = (event.target as Element | null)?.closest<HTMLElement>(selector);
  if (!host || !event.currentTarget.contains(host)) return;
  handledRippleEvents.add(event.nativeEvent);
  spawnTelegramRipple(host);
}

const GLOBAL_RIPPLE_INSTALLED = Symbol.for('aexus.globalTelegramRippleInstalled');

/**
 * Installs a single delegated document-level Telegram water-ripple listener so every interactive
 * button, tab, menu item, chip, and sidebar row across the app gets tactile 60fps pointer-centered ripples.
 */
export function installGlobalTelegramRipple(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const win = window as unknown as Record<symbol, boolean | undefined>;
  if (win[GLOBAL_RIPPLE_INSTALLED]) return;
  win[GLOBAL_RIPPLE_INSTALLED] = true;

  const findHost = (rawTarget: EventTarget | null): HTMLElement | null => {
    if (!(rawTarget instanceof Element)) return null;
    if (rawTarget.closest(SKIP_ORIGIN_SELECTOR)) return null;
    const host = rawTarget.closest<HTMLElement>(GLOBAL_RIPPLE_SELECTOR);
    if (!isRippleEligible(host)) return null;
    return host;
  };

  document.addEventListener(
    'pointerdown',
    (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary) return;
      if (handledRippleEvents.has(event)) return;
      const host = findHost(event.target);
      if (!host) return;
      handledRippleEvents.add(event);
      spawnTelegramRipple(host, {
        clientX: event.clientX,
        clientY: event.clientY,
        pointerId: event.pointerId,
      });
    },
    false,
  );

  document.addEventListener(
    'click',
    (event: MouseEvent) => {
      if (event.detail !== 0) return;
      if (handledRippleEvents.has(event)) return;
      const host = findHost(event.target);
      if (!host) return;
      handledRippleEvents.add(event);
      spawnTelegramRipple(host);
    },
    false,
  );
}
