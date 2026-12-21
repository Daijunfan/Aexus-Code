import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { isDarkThemeId } from '../../../../shared/preferences';
import { emitAmbientFeedback } from '../../chat/ambientFeedback';
import { resolveScopedRoot, useHostRuntime } from '../../runtime/hostContext';
import { isImeComposing } from '../../utils/clientPlatform';
import { SCOPE_OPTIONS, type CommandItem, type SearchScope } from './paletteScoring';

export type UsePaletteKeyboardAndPreviewParams = {
  closing: boolean;
  onClose: () => void;
  filtered: readonly CommandItem[];
  activeIndex: number;
  setActiveIndex: Dispatch<SetStateAction<number>>;
  scope: SearchScope;
  setScope: Dispatch<SetStateAction<SearchScope>>;
  inputRef: RefObject<HTMLInputElement | null>;
  scopesRef: RefObject<HTMLDivElement | null>;
  keyboardNavRef: MutableRefObject<boolean>;
  composingRef: MutableRefObject<boolean>;
  lastCompositionEndRef: MutableRefObject<number>;
  wasClosingRef: MutableRefObject<boolean>;
  scopeRafRef: MutableRefObject<number | null>;
  recordMru: (id: string) => void;
};

export function usePaletteKeyboardAndPreview({
  closing,
  onClose,
  filtered,
  activeIndex,
  setActiveIndex,
  scope,
  setScope,
  inputRef,
  scopesRef,
  keyboardNavRef,
  composingRef,
  lastCompositionEndRef,
  wasClosingRef,
  scopeRafRef,
  recordMru,
}: UsePaletteKeyboardAndPreviewParams): {
  executeItem: (item: CommandItem) => void;
  dismissPalette: () => void;
} {
  const host = useHostRuntime();
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const executedRef = useRef(false);
  const handoffShortcutsRef = useRef(false);
  const originalThemeRef = useRef<string | null>(null);
  const originalShellThemeRef = useRef<string | null>(null);
  const committedThemeRef = useRef(false);

  const getScopeElements = useCallback((): HTMLElement[] => {
    const primary = host.rootElement ?? resolveScopedRoot(inputRef.current);
    const list: HTMLElement[] = primary ? [primary] : [];
    if (host.mode === 'standalone' && typeof document !== 'undefined' && document.documentElement) {
      if (!list.includes(document.documentElement)) list.push(document.documentElement);
    }
    return list;
  }, [host.mode, host.rootElement, inputRef]);

  const applyThemeDataset = useCallback((els: HTMLElement[], theme: string | null, shellTheme: string | null) => {
    for (const el of els) {
      if (theme !== null) el.dataset.theme = theme;
      else delete el.dataset.theme;
      if (shellTheme !== null) el.dataset.shellTheme = shellTheme;
      else delete el.dataset.shellTheme;
    }
  }, []);

  const restoreThemePreview = useCallback(() => {
    if (committedThemeRef.current) return;
    applyThemeDataset(getScopeElements(), originalThemeRef.current, originalShellThemeRef.current);
  }, [applyThemeDataset, getScopeElements]);

  const executeItem = useCallback(
    (item: CommandItem) => {
      executedRef.current = true;
      if (item.id.startsWith('theme:')) committedThemeRef.current = true;
      if (item.id === 'act:shortcuts') {
        handoffShortcutsRef.current = true;
        if (previousFocusRef.current?.isConnected) {
          previousFocusRef.current.focus({ preventScroll: true });
        }
      }
      if (!item.ephemeral) recordMru(item.id);
      item.run();
      if (item.feedback) emitAmbientFeedback(item.feedback);
    },
    [recordMru],
  );

  // Focus input on mount without firing any eager IPC pre-fetches.
  useEffect(() => {
    const primary = getScopeElements()[0];
    executedRef.current = false;
    handoffShortcutsRef.current = false;
    committedThemeRef.current = false;
    originalThemeRef.current = primary?.dataset.theme ?? null;
    originalShellThemeRef.current = primary?.dataset.shellTheme ?? null;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());

    return () => {
      cancelAnimationFrame(frame);
      if (scopeRafRef.current !== null) {
        cancelAnimationFrame(scopeRafRef.current);
        scopeRafRef.current = null;
      }
      restoreThemePreview();
      if (!executedRef.current && !handoffShortcutsRef.current && previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus({ preventScroll: true });
      }
    };
  }, [getScopeElements, inputRef, scopeRafRef, restoreThemePreview]);

  // Handle 135ms exit-animation lifecycle cleanly.
  useEffect(() => {
    const prevClosing = wasClosingRef.current;
    wasClosingRef.current = closing;
    if (closing) {
      restoreThemePreview();
      return;
    }
    if (prevClosing) {
      const primary = getScopeElements()[0];
      executedRef.current = false;
      handoffShortcutsRef.current = false;
      committedThemeRef.current = false;
      originalThemeRef.current = primary?.dataset.theme ?? null;
      originalShellThemeRef.current = primary?.dataset.shellTheme ?? null;
      const frame = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      return () => cancelAnimationFrame(frame);
    }
  }, [closing, getScopeElements, inputRef, wasClosingRef, restoreThemePreview]);

  // Raycast-style live theme preview while highlighting theme:* items (reverted cleanly if dismissed).
  useEffect(() => {
    if (closing || committedThemeRef.current) return;
    const els = getScopeElements();
    const primary = els[0];
    const item = filtered[activeIndex];
    if (item?.id.startsWith('theme:')) {
      const nextTheme = item.id.slice(6);
      applyThemeDataset(els, nextTheme, isDarkThemeId(nextTheme) ? 'dark' : 'light');
    } else if (originalThemeRef.current !== null && primary?.dataset.theme !== originalThemeRef.current) {
      restoreThemePreview();
    }
  }, [activeIndex, applyThemeDataset, filtered, closing, getScopeElements, restoreThemePreview]);

  const dismissPalette = useCallback(() => {
    restoreThemePreview();
    onClose();
  }, [restoreThemePreview, onClose]);

  useEffect(() => {
    if (closing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (host.mode === 'embedded') {
        const scopeEl = host.rootElement ?? resolveScopedRoot(inputRef.current);
        const target = event.target instanceof Node ? event.target : document.activeElement;
        const inPaletteScope = Boolean(
          !target ||
            target === document.body ||
            target === document.documentElement ||
            scopeEl?.contains(target) ||
            host.portalContainer?.contains(target),
        );
        if (event.key === 'Escape') {
          if (!inPaletteScope) return;
        } else if (!host.visible || !inPaletteScope) {
          return;
        }
      }
      if (isImeComposing(event) || composingRef.current) return;
      const inPostCompositionGuard = performance.now() - lastCompositionEndRef.current < 40;
      if (event.key === 'Escape') {
        if (inPostCompositionGuard) return;
        event.preventDefault();
        event.stopPropagation();
        dismissPalette();
        return;
      }
      if (event.key === 'Tab') {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        event.preventDefault();
        if (inPostCompositionGuard) return;
        const currentIdx = SCOPE_OPTIONS.findIndex((opt) => opt.id === scope);
        const step = event.shiftKey ? -1 : 1;
        const nextIdx = ((currentIdx < 0 ? 0 : currentIdx) + step + SCOPE_OPTIONS.length) % SCOPE_OPTIONS.length;
        const nextScope = SCOPE_OPTIONS[nextIdx].id;
        setScope(nextScope);
        inputRef.current?.focus({ preventScroll: true });
        if (scopeRafRef.current !== null) cancelAnimationFrame(scopeRafRef.current);
        scopeRafRef.current = requestAnimationFrame(() => {
          scopeRafRef.current = null;
          scopesRef.current
            ?.querySelector<HTMLElement>(`[data-spotlight-scope="${nextScope}"]`)
            ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        });
        return;
      }
      if (inPostCompositionGuard && event.key === 'Enter') {
        event.preventDefault();
        return;
      }
      const nextDown =
        event.key === 'ArrowDown' ||
        (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'n');
      const nextUp =
        event.key === 'ArrowUp' ||
        (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'p');

      if (nextDown) {
        event.preventDefault();
        keyboardNavRef.current = true;
        setActiveIndex((i) => (filtered.length ? (i + 1) % filtered.length : 0));
      } else if (nextUp) {
        event.preventDefault();
        keyboardNavRef.current = true;
        setActiveIndex((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
      } else if (event.key === 'Home') {
        event.preventDefault();
        keyboardNavRef.current = true;
        setActiveIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        keyboardNavRef.current = true;
        setActiveIndex(Math.max(0, filtered.length - 1));
      } else if (event.key === 'Enter' && filtered[activeIndex]) {
        event.preventDefault();
        executeItem(filtered[activeIndex]);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    filtered, activeIndex, scope, dismissPalette, executeItem, closing, composingRef,
    host.mode, host.visible, host.rootElement, host.portalContainer,
    inputRef, keyboardNavRef, lastCompositionEndRef, scopeRafRef, scopesRef, setActiveIndex, setScope,
  ]);

  return { executeItem, dismissPalette };
}
