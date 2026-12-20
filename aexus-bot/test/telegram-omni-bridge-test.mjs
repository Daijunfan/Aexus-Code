// Comprehensive contract, compositor-CSS & headless Chromium DOM/interaction verification for:
// 1. Telegram x MarginNote x XMind 1-Click MindMap Excerpt & Full-Duplex Provenance Capsule (`saveToStudyMindMap.ts`)
// 2. 3-in-1 Liquid-Glass `QuoteSelection` Capsule + Viewport Edge Anti-Clipping (1200px / 390px / 320px + 400px @ --page-zoom: 1.5 <= 392px + safe insets + data-placement sync + zero ghost capsule on hidden view)
// 3. `MessageActions` & `ChannelPostActions` ("Pin to MindMap" + auto `complete()` full post + `protectedContent` guard)
// 4. Upgraded `saveToMission.ts` Markdown blockquote + provenance timestamp anchor + `missionTargetBlockId` cleanup + serial deduplication queues (`enqueueMindMapSave` / `enqueueMissionSave`) + zero unhandled rejections
// 5. Virtualized `MessageViewport` Offscreen Reverse-Trace Jump (`scrollToMessage` multi-frame convergence -> `consumePendingTraceFlash` + `triggerTraceFlashOnElement`), session-level jump without `messageId`, navigator priority, non-stealing `sessionStorage`, and `ChannelPostDetail` drawer pulse
// 6. `ReplyPreview` Mouse-Only Spatio-Temporal Hover Card (zero native title overlap, touch ignored) + `GlobalCommandPalette` (`Cmd+K`) `Tab` / `Shift+Tab` Scope Glider + Chinese IME `compositionend` <40ms anti-misfire & composition search pause
// 7. 100% GPU `transform` / `opacity` `@keyframes` audit, aligned `THEMES` (`default`/`black`/`space`/`midnight`/`sage`/`white`/`light`), and hidden-window child-element `transitionDuration === '0s'` & `animationName === 'none'` gates.
// Zero real user state touched; headless Chromium only; zero visible windows; 0 billed model calls.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build, stop as stopEsbuild } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-omni-bridge-'))

function extractKeyframesBodies(cssText) {
  const results = []
  const re = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g
  let match
  while ((match = re.exec(cssText)) !== null) {
    const name = match[1]
    let depth = 1
    let idx = match.index + match[0].length
    const start = idx
    while (idx < cssText.length && depth > 0) {
      if (cssText[idx] === '{') depth++
      else if (cssText[idx] === '}') depth--
      idx++
    }
    results.push({ name, body: cssText.slice(start, idx - 1) })
  }
  return results
}

function auditPureCompositorKeyframes(fileLabel, cssText) {
  const keyframes = extractKeyframesBodies(cssText)
  assert.ok(keyframes.length > 0, `${fileLabel}: expected at least one @keyframes rule`)
  for (const kf of keyframes) {
    const declMatches = [...kf.body.matchAll(/\{([^{}]*)\}/g)]
    for (const [, block] of declMatches) {
      const props = block
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((decl) => decl.split(':')[0].trim().toLowerCase())
      for (const prop of props) {
        assert.ok(
          prop === 'transform' || prop === 'opacity',
          `${fileLabel} @keyframes ${kf.name} animates non-compositor property "${prop}" (must be 100% transform/opacity)`,
        )
      }
    }
  }
}

// ============================================================================
// PART 1: Static Source & CSS Compositor / Theme / Motion Gate Audit
// ============================================================================
const ambientCss = fs.readFileSync(path.join(renderer, 'styles/ambient-motion.css'), 'utf8')
const polishCss = fs.readFileSync(path.join(renderer, 'styles/message-polish.css'), 'utf8')
const mindMapBridgeSrc = fs.readFileSync(path.join(renderer, 'chat/saveToStudyMindMap.ts'), 'utf8')
const saveMissionSrc = fs.readFileSync(path.join(renderer, 'chat/saveToMission.ts'), 'utf8')
const cmdkSrc = fs.readFileSync(path.join(renderer, 'components/GlobalCommandPalette.tsx'), 'utf8')
const quoteSelSrc = fs.readFileSync(path.join(renderer, 'chat/QuoteSelection.tsx'), 'utf8')
const replyPreviewSrc = fs.readFileSync(path.join(renderer, 'chat/ReplyPreview.tsx'), 'utf8')
const selectionBarSrc = fs.readFileSync(path.join(renderer, 'components/MessageSelectionBar.tsx'), 'utf8')
const peekDrawerSrc = fs.readFileSync(path.join(renderer, 'chat/AgentLivePeekDrawer.tsx'), 'utf8')
const presenceBarSrc = fs.readFileSync(path.join(renderer, 'chat/LivePresenceBar.tsx'), 'utf8')
const workspaceSrc = fs.readFileSync(path.join(renderer, 'components/MessageWorkspace.tsx'), 'utf8')
const messageViewSrc = fs.readFileSync(path.join(renderer, 'components/MessageView.tsx'), 'utf8')
const activityPillSrc = fs.readFileSync(path.join(renderer, 'components/GlobalActivityPill.tsx'), 'utf8')
const messageMenuSrc = fs.readFileSync(path.join(renderer, 'components/MessageMenu.tsx'), 'utf8')
const convSearchSrc = fs.readFileSync(path.join(renderer, 'chat/ConversationSearch.tsx'), 'utf8')
const homeViewSrc = fs.readFileSync(path.join(renderer, 'components/HomeView.tsx'), 'utf8')
const teamViewsSrc = fs.readFileSync(path.join(renderer, 'components/TeamViews.tsx'), 'utf8')
const channelConvSrc = fs.readFileSync(path.join(renderer, 'components/ChannelConversation.tsx'), 'utf8')
const privateConvSrc = fs.readFileSync(path.join(renderer, 'components/PrivateConversation.tsx'), 'utf8')
const groupConvSrc = fs.readFileSync(path.join(renderer, 'components/GroupConversation.tsx'), 'utf8')

assert.match(mindMapBridgeSrc, /export const CHAT_TARGET_JUMP_KEY\s*=\s*'aexus\.chatTargetJump'/)
assert.match(mindMapBridgeSrc, /export const CHAT_TARGET_JUMP_EVENT\s*=\s*'aexus:jump-chat-message'/)
assert.match(mindMapBridgeSrc, /export async function saveSnippetToStudyMindMap/)
assert.match(mindMapBridgeSrc, /export function sanitizeTraceUrl/)
assert.match(mindMapBridgeSrc, /function enqueueMindMapSave/)
assert.match(saveMissionSrc, /formatBlockquote/)
assert.match(saveMissionSrc, /function enqueueMissionSave/)
assert.match(saveMissionSrc, /removeItem\(MISSION_TARGET_BLOCK_KEY\)/)
assert.match(cmdkSrc, /data-spotlight-tab-hint="true"/)
assert.match(cmdkSrc, /lastCompositionEndRef/)
assert.match(cmdkSrc, /wasClosingRef/)
assert.match(cmdkSrc, /scopeRafRef/)
assert.match(quoteSelSrc, /selectionEpochRef/)
assert.match(quoteSelSrc, /hasBlockingOverlayForQuote/)
assert.match(quoteSelSrc, /shell:overlay-open/)
assert.doesNotMatch(workspaceSrc, /visibilityState/)
assert.match(replyPreviewSrc, /isReplyAnchorSurfaceActive/)
assert.match(messageMenuSrc, /isMenuSurfaceActive/)
assert.match(messageMenuSrc, /shell:overlay-open/)
assert.match(convSearchSrc, /isConversationSurfaceActive/)
assert.match(convSearchSrc, /hasVisibleModalDialog/)
assert.match(teamViewsSrc, /export function hasVisibleModalDialog/)
assert.match(homeViewSrc, /hasVisibleModalDialog/)
assert.doesNotMatch(homeViewSrc, /querySelector\('\[aria-modal="true"\]'\)/)
assert.doesNotMatch(presenceBarSrc, /querySelector\('\[aria-modal="true"\]'\)/)
assert.doesNotMatch(groupConvSrc, /querySelector\('\[aria-modal="true"\]'\)/)
assert.doesNotMatch(messageViewSrc, /querySelector\('\[aria-modal="true"\]'\)/)
assert.doesNotMatch(activityPillSrc, /querySelector\('\[aria-modal="true"\]'\)/)
assert.match(selectionBarSrc, /isSurfaceNodeActive/)
assert.match(selectionBarSrc, /hasVisibleModalDialog/)
assert.match(peekDrawerSrc, /useIsMessageSurfaceVisible/)
assert.match(peekDrawerSrc, /hasVisibleModalDialog/)
assert.match(presenceBarSrc, /useIsMessageSurfaceVisible/)
assert.match(workspaceSrc, /isWorkspaceHostActive/)
assert.match(workspaceSrc, /data-workspace-host-probe/)
assert.match(channelConvSrc, /consumePendingTraceFlash\(conversation,id\)/)
assert.match(privateConvSrc, /isDirectItemVisible/)
assert.match(groupConvSrc, /onSaveToMission=\{botMode\|\|group\.details\?\.protectedContent\?undefined:handleSaveToMission\}/)

auditPureCompositorKeyframes('ambient-motion.css', ambientCss)
auditPureCompositorKeyframes('message-polish.css', polishCss)

assert.equal(ambientCss.includes('[data-theme=paper]'), false, 'ambient-motion.css must not use non-existent [data-theme=paper]')
assert.equal(polishCss.includes('[data-theme=paper]'), false, 'message-polish.css must not use non-existent [data-theme=paper]')

for (const token of [
  '.message-quote-selection.is-omni-capsule',
  'max-width:calc(100vw - 16px)',
  'html[data-client-mode="web"] .message-quote-selection',
  'calc(100vw / var(--page-zoom, 1) - 16px)',
  '.spotlight-scopes>.message-selection-glider',
  '[data-trace-flash="true"]',
  '@keyframes trace-flash-halo',
  'prefers-reduced-motion:reduce',
  'html[data-window-hidden="true"]',
  '[data-theme=default]',
  '[data-theme=black]',
  '[data-theme=space]',
  '[data-theme=midnight]',
  '[data-theme=sage]',
  '[data-theme=light]',
  '[data-theme=white]',
]) {
  assert.ok(ambientCss.includes(token), `ambient-motion.css must contain ${token}`)
}

for (const token of [
  '.reply-hover-preview-card',
  'max-width:min(368px,calc(100vw - 20px))',
  'html[data-client-mode="web"] .reply-hover-preview-card',
  'calc(100vw / var(--page-zoom, 1) - 20px)',
  '.reply-origin-badge',
  'transform:scale(.985)',
  '@keyframes reply-hover-card-in',
  'prefers-reduced-motion:reduce',
  'html[data-window-hidden="true"]',
  '[data-theme=default]',
  '[data-theme=white]',
]) {
  assert.ok(polishCss.includes(token), `message-polish.css must contain ${token}`)
}

console.log('PASS 1: Source contracts, aligned THEMES & 100% pure transform/opacity compositor @keyframes verified across ambient-motion.css & message-polish.css')

// ============================================================================
// PART 2: Real Headless Chromium Bundle & Interactive E2E Suite
// ============================================================================
const styleImports = [
  ...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
]
  .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
  .join('\n')

let browser
let page
try {
  const entryCode = `
    import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
    import { createRoot } from 'react-dom/client';
    ${styleImports}
    import './styles/channel-posts.css';
    import './styles/channels.css';
    import { setInterfaceLanguage } from './i18n';
    import { AmbientFeedbackIsland } from './components/AmbientFeedbackIsland';
    import { MessengerContext } from './components/useMessenger';
    import { EMPTY_MESSENGER } from '../../shared/messenger';
    import { Turn, BlockView, useChatTargetJump } from './chat/Chat';
    import { MessageViewport } from './chat/MessageViewport';
    import { QuoteSelection } from './chat/QuoteSelection';
    import { MessageActions } from './chat/MessageActions';
    import { ReplyPreview } from './chat/ReplyPreview';
    import { ChannelNewsCard } from './components/ChannelNewsCard';
    import { ChannelPostDetail } from './components/ChannelPostDetail';
    import { ChannelConversation } from './components/ChannelConversation';
    import { PrivateConversation, composerDraftCache } from './components/PrivateConversation';
    import { GroupConversation } from './components/GroupConversation';
    import { HomeView } from './components/HomeView';
    import { ForwardMessageDialog } from './components/ForwardMessageDialog';
    import { MessageLibrary } from './components/MessageLibrary';
    import { LivePresenceBar } from './chat/LivePresenceBar';
    import { hasVisibleModalDialog } from './components/TeamViews';
    import { GlobalCommandPalette } from './components/GlobalCommandPalette';
    import { highlightQuote } from './chat/quoteTextRange';
    import {
      buildConversationTraceUrl,
      CHAT_TARGET_JUMP_EVENT,
      CHAT_TARGET_JUMP_KEY,
      consumePendingTraceFlash,
      markPendingTraceFlash,
      normalizeChatTargetJump,
      sanitizeTraceUrl,
      saveSnippetToStudyMindMap,
      sliceUtf16Safe,
      triggerTraceFlashOnElement,
    } from './chat/saveToStudyMindMap';
    import { escapeMissionInlineText, sanitizeMissionHttpUrl, saveChatSnippetToMission } from './chat/saveToMission';

    setInterfaceLanguage('en');
    window.__setLang = setInterfaceLanguage;
    window.__saveSnippetToStudyMindMap = saveSnippetToStudyMindMap;
    window.__buildConversationTraceUrl = buildConversationTraceUrl;
    window.__highlightQuote = highlightQuote;
    window.__sanitizeTraceUrl = sanitizeTraceUrl;
    window.__sliceUtf16Safe = sliceUtf16Safe;
    window.__sanitizeMissionHttpUrl = sanitizeMissionHttpUrl;
    window.__escapeMissionInlineText = escapeMissionInlineText;
    window.__saveChatSnippetToMission = saveChatSnippetToMission;
    window.__markPendingTraceFlash = markPendingTraceFlash;
    window.__consumePendingTraceFlash = consumePendingTraceFlash;
    window.__hasVisibleModalDialog = hasVisibleModalDialog;
    window.__privateCloseCount = 0;
    window.__normalizeChatTargetJump = normalizeChatTargetJump;
    window.__CHAT_TARGET_JUMP_EVENT = CHAT_TARGET_JUMP_EVENT;
    window.__CHAT_TARGET_JUMP_KEY = CHAT_TARGET_JUMP_KEY;
    window.__navigated = [];
    window.__quotes = [];
    window.__replyTargets = [];
    window.__forwarded = [];
    window.__readerJumpEvents = [];
    window.__missionJumpEvents = [];
    window.__unhandledRejections = [];

    window.addEventListener('unhandledrejection', (e) => {
      window.__unhandledRejections.push(String(e.reason?.message || e.reason || 'unhandled'));
    });

    window.addEventListener('aexus:jump-reader-document', (e) => {
      window.__readerJumpEvents.push(e.detail);
    });
    window.addEventListener('aexus:jump-mission-page', (e) => {
      window.__missionJumpEvents.push(e.detail);
    });

    const quoteSource = 'EdgeLeftToken alpha hypothesis verified. Middle insight **crucial falsification metric** in seminar. EdgeRightToken omega conclusion.';
    const longReplyExcerpt = ('This is a deliberately detailed scientific hypothesis excerpt exceeding eighty-four characters so that hovering the ReplyPreview bar summons the spatio-temporal preview card cleanly inside the viewport. ').padEnd(378, 'x') + '🚀SurrogateTail';

    const truncatedPost = {
      id: 'post-trunc-1',
      channelId: 'chan-ai',
      sourceId: 'src-arxiv',
      externalId: 'arxiv-99',
      plugin: 'x',
      sourceName: 'ArXiv Radar',
      authorName: 'Dr. Turing',
      title: 'Sparse Mixture of Experts Scaling Law',
      body: 'Truncated preview snippet of the channel post for **channel selection pin**.',
      bodyTruncated: true,
      url: 'https://example.com/arxiv/99',
      publishedAt: Date.now(),
      media: [],
      saved: false,
    };

    const virtualItems = Array.from({ length: 55 }, (_, idx) => ({
      id: idx === 4 ? 'msg-virtual-offscreen-5' : idx === 52 ? 'msg-quote-1' : idx === 53 ? 'msg-protected' : idx === 54 ? 'msg-target-42' : 'msg-filler-' + idx,
      text:
        idx === 4
          ? 'Offscreen virtualized theorem #' + idx + ': multi-frame scroll convergence before trace halo!'
          : idx === 52
            ? quoteSource
            : idx === 53
              ? 'Confidential protected message'
              : idx === 54
                ? 'Target message bubble for full-duplex reverse trace.'
                : 'Filler research turn #' + idx + ' occupying vertical height so earlier items stay unmounted in virtualizer.',
    }));

    function ConversationStage({ chatRef, jumpState, setJumpState, currentConv, quoteIdentity }) {
      const viewportRef = useRef(null);
      const followingRef = useRef(true);
      useChatTargetJump('employee:aster', chatRef, { currentConversation: currentConv });

      useLayoutEffect(() => {
        if (followingRef.current && viewportRef.current) {
          viewportRef.current.scrollToEnd();
        }
      }, []);

      useLayoutEffect(() => {
        if (!jumpState || jumpState.conversation !== 'employee:aster' || !jumpState.id) return;
        followingRef.current = false;
        const ctrl = new AbortController();
        let timer;
        let stopTrace = () => {};
        void viewportRef.current?.scrollToMessage(jumpState.id, { block: 'center', signal: ctrl.signal }).then((node) => {
          if (!node || ctrl.signal.aborted) return;
          if (consumePendingTraceFlash('employee:aster', jumpState.id)) {
            stopTrace = triggerTraceFlashOnElement(node);
          }
          timer = setTimeout(() => {
            setJumpState((prev) => (prev === jumpState ? null : prev));
          }, 2400);
        });
        return () => {
          ctrl.abort();
          clearTimeout(timer);
          stopTrace();
        };
      }, [jumpState, setJumpState]);

      return (
        <section
          ref={chatRef}
          className="message-conversation message-stage transcript"
          tabIndex={-1}
          style={{ height: 420, overflowY: 'auto', position: 'relative', display: 'block' }}
          onScroll={(e) => {
            const el = e.currentTarget;
            followingRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 5;
          }}
        >
          <Turn
            item={{ id: 'turn-fallback-probe', role: 'assistant', blocks: [{ kind: 'text', text: 'Turn fallback registration probe.' }] }}
            conversationEmployee="aster"
          />
          <MessageViewport
            items={virtualItems}
            scrollRef={chatRef}
            apiRef={viewportRef}
            enabled
            renderAllBelow={10}
            following={() => followingRef.current}
            onProgrammaticScroll={() => {}}
            renderItem={(entry) => {
              if (entry.id === 'msg-quote-1') {
                return (
                  <div className="turn assistant" data-chat-item="msg-quote-1" style={{ minHeight: 72 }}>
                    <BlockView block={{ kind: 'text', text: quoteSource }} english />
                    <MessageActions
                      conversation="employee:aster"
                      id="msg-quote-1"
                      text={quoteSource}
                      onSaveToMindMap={(excerpt) =>
                        saveSnippetToStudyMindMap({
                          text: excerpt || quoteSource,
                          sourceTitle: 'Aster',
                          authorName: 'Aster',
                          conversation: 'employee:aster',
                          messageId: 'msg-quote-1',
                        })
                      }
                      onSaveToMission={(excerpt) =>
                        saveChatSnippetToMission({
                          sourceTitle: 'Aster',
                          authorName: 'Aster',
                          text: excerpt || quoteSource,
                          conversation: 'employee:aster',
                          messageId: 'msg-quote-1',
                        })
                      }
                    />
                  </div>
                );
              }
              if (entry.id === 'msg-protected') {
                return (
                  <div className="turn assistant" data-chat-item="msg-protected" style={{ minHeight: 64 }}>
                    <BlockView block={{ kind: 'text', text: 'Confidential protected message' }} english />
                    <MessageActions
                      conversation="group:vault"
                      id="msg-protected"
                      protectedContent
                      text="Confidential protected message"
                      onSaveToMindMap={() => {}}
                      onSaveToMission={() => {}}
                    />
                  </div>
                );
              }
              if (entry.id === 'msg-target-42') {
                return (
                  <div className="turn user" data-chat-item="msg-target-42" style={{ minHeight: 88 }}>
                    <div className="bubble">
                      <ReplyPreview
                        reply={{
                          id: 'orig-9',
                          role: 'assistant',
                          text: longReplyExcerpt,
                          conversation: 'group:seminar',
                          conversationTitle: 'Hypothesis Tribunal',
                        }}
                        author="Prof. Noether"
                        onNavigate={() => window.__navigated.push({ target: { conversation: 'group:seminar', id: 'orig-9' } })}
                      />
                      <BlockView block={{ kind: 'text', text: entry.text }} english />
                    </div>
                  </div>
                );
              }
              return (
                <div className="turn assistant" data-chat-item={entry.id} style={{ minHeight: 68, padding: '8px 12px' }}>
                  <BlockView block={{ kind: 'text', text: entry.text }} english />
                </div>
              );
            }}
          />

          <QuoteSelection
            container={chatRef}
            conversation="employee:aster"
            identity={quoteIdentity}
            sourceTitle="Aster Research Chat"
            messages={virtualItems.map((it) => ({ id: it.id, source: it.text, authorName: 'Aster' }))}
            onQuote={(id, quote) => window.__quotes.push({ id, quote })}
          />
        </section>
      );
    }

    function Harness() {
      const chatRef = useRef(null);
      const channelRef = useRef(null);
      const [paletteOpen, setPaletteOpen] = useState(false);
      const [paletteClosing, setPaletteClosing] = useState(false);
      const [quoteIdentity, setQuoteIdentity] = useState('aster');
      const [convMounted, setConvMounted] = useState(true);
      const [messageViewHidden, setMessageViewHidden] = useState(false);
      const [drawerPostId, setDrawerPostId] = useState(null);
      const [jumpState, setJumpState] = useState(null);
      const [standaloneWorkbench, setStandaloneWorkbench] = useState(false);
      const [showGroupStage, setShowGroupStage] = useState(false);
      const [groupStageId, setGroupStageId] = useState('lab-group');
      const [showChannelStage, setShowChannelStage] = useState(false);
      const [showPrivateStage, setShowPrivateStage] = useState(false);
      const [showHomeShell, setShowHomeShell] = useState(false);
      const [shellView, setShellView] = useState({ kind: 'messages', employee: 'nova', revision: 1 });
      const [injectHiddenModal, setInjectHiddenModal] = useState(false);
      const [selectionState, setSelectionState] = useState(null);
      const [forwardState, setForwardState] = useState(null);
      const [libraryState, setLibraryState] = useState(null);
      const selectionRef = useRef(null);
      const libraryRef = useRef(null);
      selectionRef.current = selectionState;
      libraryRef.current = libraryState;
      const viewedSessionRef = useRef(null);
      const draftCachesRef = useRef({ messages: composerDraftCache(), work: composerDraftCache() });
      const lastOpenedRef = useRef(new Map());
      const jumpStateRef = useRef(null);
      jumpStateRef.current = jumpState;

      window.__setPaletteOpen = setPaletteOpen;
      window.__setPaletteClosing = setPaletteClosing;
      window.__setQuoteIdentity = setQuoteIdentity;
      window.__setConvMounted = setConvMounted;
      window.__setMessageViewHidden = setMessageViewHidden;
      window.__setDrawerPostId = setDrawerPostId;
      window.__setStandaloneWorkbench = setStandaloneWorkbench;
      window.__setShowGroupStage = setShowGroupStage;
      window.__setGroupStageId = setGroupStageId;
      window.__setJumpState = setJumpState;
      window.__setShowChannelStage = setShowChannelStage;
      window.__setShowPrivateStage = setShowPrivateStage;
      window.__setShowHomeShell = setShowHomeShell;
      window.__setShellView = setShellView;
      window.__setInjectHiddenModal = setInjectHiddenModal;
      window.__setSelectionState = setSelectionState;
      window.__getSelectionState = () => selectionRef.current;
      window.__setForwardState = setForwardState;
      window.__setLibraryState = setLibraryState;
      window.__getLibraryState = () => libraryRef.current;
      window.__getJumpState = () => jumpStateRef.current;

      const mockStore = useMemo(() => ({
        sessions: [
          {
            id: 'aster',
            title: 'Aster',
            engine: 'codex',
            cwd: '/tmp/aster',
            createdAt: Date.now(),
          },
          {
            id: 'nova',
            title: 'Nova',
            engine: 'codex',
            cwd: '/tmp/nova',
            createdAt: Date.now(),
          },
        ],
        preferences: { theme: 'white', language: 'en' },
      }), []);

      const mockLiveChannel = useMemo(() => ({
        id: 'chan-live',
        name: 'Live Frontier Channel',
        kind: 'x',
        sourceCount: 1,
        postCount: 2,
        unreadCount: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }), []);

      const mockGroup = useMemo(() => ({
        id: 'lab-group',
        name: 'Falsification Lab',
        ownerId: 'aster',
        memberIds: ['aster'],
        members: [{ id: 'aster', title: 'Aster' }],
        unread: false,
        readSequence: 2,
        lastIncomingSequence: 2,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }), []);

      const mockGroupB = useMemo(() => ({
        id: 'seminar-group',
        name: 'Hypothesis Seminar',
        ownerId: 'nova',
        memberIds: ['nova'],
        members: [{ id: 'nova', title: 'Nova' }],
        unread: false,
        readSequence: 1,
        lastIncomingSequence: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }), []);

      const activeGroup = groupStageId === 'seminar-group' ? mockGroupB : mockGroup;

      const mockMessenger = useMemo(() => ({
        attachmentRequest: null,
        setAttachmentRequest: () => {},
        channelViews: {},
        rememberChannelView: () => {},
        replyTarget: null,
        setReplyTarget: (val) => { window.__replyTargets.push(val); },
        replyIntent: null,
        setReplyIntent: () => {},
        prepareReply: async () => {},
        navigationReturn: null,
        navigate: async (target, from, current) => {
          window.__navigated.push({ target, from, current });
          if (target.conversation !== current) {
            const [kind, id] = target.conversation.split(':');
            await window.agents.call('view.open', {
              kind: 'messages',
              ...(kind === 'group' ? { chatId: id } : kind === 'channel' ? { channelId: id } : { employee: id }),
            });
          }
          setJumpState(target);
        },
        state: EMPTY_MESSENGER,
        ready: true,
        error: '',
        conversations: async () => true,
        reorder: async () => true,
        message: async () => true,
        saveFolder: async () => EMPTY_MESSENGER,
        deleteFolder: async () => EMPTY_MESSENGER,
        saveForward: async (val) => val ?? undefined,
        draft: async () => true,
        scheduleDraft: () => {},
        getDraft: () => undefined,
        clearDraft: async () => true,
        prepareSend: async () => {},
        flushDrafts: async () => {},
        refresh: async () => {},
        library: libraryState,
        setLibrary: setLibraryState,
        jump: jumpState,
        setJump: setJumpState,
        forward: forwardState,
        setForward: (val) => {
          if (val) window.__forwarded.push(val);
          setForwardState(val);
        },
        selection: selectionState,
        setSelection: setSelectionState,
        toggleSelection: (conversation, id) => {
          setSelectionState((prev) => {
            if (!prev || prev.conversation !== conversation) return { conversation, ids: [id] };
            const ids = prev.ids.includes(id) ? prev.ids.filter((x) => x !== id) : [...prev.ids, id];
            return ids.length ? { conversation, ids } : null;
          });
        },
        messages: async () => true,
      }), [jumpState, libraryState, forwardState, selectionState]);

      return (
        <MessengerContext.Provider value={mockMessenger}>
          <div className="message-view has-conversation" hidden={messageViewHidden} style={{ padding: 16, display: messageViewHidden ? 'none' : 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, position: 'relative' }}>
            {convMounted ? (
              <ConversationStage
                chatRef={chatRef}
                jumpState={jumpState}
                setJumpState={setJumpState}
                currentConv={standaloneWorkbench ? 'employee:aster' : undefined}
                quoteIdentity={quoteIdentity}
              />
            ) : null}

            {showGroupStage ? (
              <div style={{ height: 420, display: 'flex', flexDirection: 'column', minHeight: 0, position: 'relative' }}>
                <GroupConversation
                  group={activeGroup}
                  store={mockStore}
                  sessions={[]}
                  drafts={{}}
                  onBack={() => {}}
                  onPrivate={() => {}}
                />
              </div>
            ) : null}

            {showChannelStage ? (
              <div style={{ height: 420, display: 'flex', flexDirection: 'column', minHeight: 0, position: 'relative' }}>
                <ChannelConversation
                  channel={mockLiveChannel}
                  store={mockStore}
                  onBack={() => {}}
                />
              </div>
            ) : null}

            {showPrivateStage ? (
              <div style={{ height: 420, display: 'flex', flexDirection: 'column', minHeight: 0, position: 'relative' }}>
                <PrivateConversation
                  employee={mockStore.sessions[1]}
                  liveSession={{ id: 'sess-nova', cardId: 'nova', title: 'Nova', engine: 'codex', cwd: '/tmp/nova', busy: false, items: [], commands: [], models: [] }}
                  store={mockStore}
                  view={shellView}
                  messageMode
                  inMessageView={shellView.kind === 'messages' && !messageViewHidden}
                  viewedSessionRef={viewedSessionRef}
                  draftCachesRef={draftCachesRef}
                  lastOpenedRef={lastOpenedRef}
                  act={async (cmd, args) => { window.__calls.push({ cmd, args }); return {}; }}
                  refresh={async () => {}}
                  onClose={() => { window.__privateCloseCount += 1; }}
                  onError={() => {}}
                  onClearedSelection={() => {}}
                />
              </div>
            ) : null}

            {showPrivateStage ? (
              <div data-presence-probe="true">
                <LivePresenceBar
                  mode="private"
                  entries={[{ id: 'nova', title: 'Nova', employee: mockStore.sessions[1], phase: 'thinking', needsApproval: false }]}
                  onPeekEmployee={() => {}}
                />
              </div>
            ) : null}

            {forwardState && !messageViewHidden ? (
              <ForwardMessageDialog store={mockStore} groups={[mockGroup]} />
            ) : null}

            {libraryState ? (
              <MessageLibrary store={mockStore} />
            ) : null}

            {injectHiddenModal ? (
              <div id="frozen-hidden-modal" role="dialog" aria-modal="true" aria-label="Frozen Hidden Modal">
                Frozen modal inside warm message-view
              </div>
            ) : null}

            <section ref={channelRef} className="channel-conversation" tabIndex={-1} style={{ position: 'relative', minHeight: 220 }}>
              <div className="channel-news-item" data-chat-item={truncatedPost.id}>
                <ChannelNewsCard
                  post={truncatedPost}
                  onAuthor={() => {}}
                  onChanged={() => {}}
                />
              </div>
              <QuoteSelection
                container={channelRef}
                conversation={'channel:' + truncatedPost.channelId}
                sourceTitle="AI Frontier Channel"
                messages={[
                  {
                    id: truncatedPost.id,
                    source: truncatedPost.body,
                    title: truncatedPost.title,
                    authorName: truncatedPost.authorName,
                    channelId: truncatedPost.channelId,
                    url: truncatedPost.url,
                  },
                ]}
                onQuote={(id, quote) => window.__quotes.push({ id, quote })}
              />
              {drawerPostId && (
                <ChannelPostDetail
                  id={drawerPostId}
                  channelId="chan-ai"
                  presentation="drawer"
                  onClose={() => setDrawerPostId(null)}
                  onChanged={() => {}}
                  onAuthor={() => {}}
                />
              )}
            </section>

            {/* Hidden-window motion gate probes for infinite animations */}
            <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
              <div className="live-presence-wrap" data-animate="true" style={{ position: 'relative' }}>
                <div className="live-presence-pill">
                  <span className="live-presence-label">Aster is thinking…</span>
                  <span className="group-typing-dots live-presence-dots"><i /><i /><i /></span>
                </div>
                <div className="live-presence-popover" style={{ position: 'static' }}>
                  <div className="live-presence-popover-head"><span className="live-presence-popover-dot" /><strong>Active</strong></div>
                </div>
              </div>
              <span className="group-header-live"><i />1 thinking</span>
            </div>
          </div>

          <GlobalCommandPalette
            open={paletteOpen}
            closing={paletteClosing}
            onClose={() => setPaletteOpen(false)}
            store={{
              sessions: [
                {
                  id: 'aster',
                  title: 'Aster',
                  engine: 'codex',
                  cwd: '/tmp/aster',
                  createdAt: Date.now(),
                },
              ],
              preferences: { theme: 'white', language: 'en' },
            }}
            sessions={[]}
            groups={[]}
            channels={[]}
            view={{ kind: 'messages', revision: 1 }}
            focusMode={false}
            onToggleFocusMode={() => {}}
            onOpenShortcuts={() => {}}
            onRefreshHosts={() => {}}
            act={async (cmd, args) => {
              window.__calls.push({ cmd, args });
              return {};
            }}
          />
          {showHomeShell ? (
            <HomeView
              store={mockStore}
              sessions={[]}
              groups={[mockGroup]}
              channels={[mockLiveChannel]}
              view={shellView}
              assetWidth={320}
              onAssetResize={() => {}}
              act={async (cmd, args) => {
                window.__calls.push({ cmd, args });
                return {};
              }}
            >
              <div className="library-view" hidden={shellView.kind !== 'library'} style={{ padding: 8 }}>
                Library Active Surface
              </div>
            </HomeView>
          ) : null}
          <div id="cross-view-reader-probe" style={{ padding: 8 }}>Library PDF Selection Preserved</div>
          <AmbientFeedbackIsland />
        </MessengerContext.Provider>
      );
    }

    createRoot(document.getElementById('root')).render(<Harness />);
  `

  await build({
    stdin: { contents: entryCode, resolveDir: renderer, loader: 'tsx' },
    bundle: true,
    outfile: path.join(temp, 'bundle.js'),
    jsx: 'automatic',
    banner: { js: 'window.__viteGlob = () => ({});' },
    define: {
      'import.meta.glob': 'window.__viteGlob',
    },
    plugins: [
      {
        name: 'vite-url-stub',
        setup(b) {
          b.onResolve({ filter: /\?url\b/ }, (args) => ({ path: args.path, namespace: 'vite-url' }))
          b.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({
            contents: 'export default "blob:vite-url-stub";',
            loader: 'js',
          }))
          b.onResolve({ filter: /\?raw\b/ }, (args) => ({ path: args.path, namespace: 'vite-raw' }))
          b.onLoad({ filter: /.*/, namespace: 'vite-raw' }, () => ({
            contents: 'export default "";',
            loader: 'js',
          }))
        },
      },
    ],
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      '.svg': 'dataurl',
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.jpeg': 'dataurl',
      '.webp': 'dataurl',
      '.gif': 'dataurl',
    },
    logLevel: 'silent',
  })

  browser = await chromium.launch({ headless: true })
  page = await browser.newPage({ viewport: { width: 1200, height: 860 } })
  page.setDefaultTimeout(8000)
  const pageErrors = []
  page.on('pageerror', (err) => {
    console.error('PAGEERROR:', err.stack || err.message)
    pageErrors.push(err.message)
  })

  await page.route('https://omni-bridge.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-theme="white" data-presentation="messages"><body><div id="root"></div></body></html>',
    }),
  )
  await page.goto('https://omni-bridge.test/')

  await page.evaluate(() => {
    window.__calls = []
    window.__studySets = []
    window.__studyCards = []
    window.__missionPages = []
    window.__missionMarkdown = []
    window.__rejectNoteParamOnCreate = true
    window.__simulateConflictOnce = false
    window.__simulateSaveFailure = false
    window.__apiDelayMs = 0

    const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve())

    window.__eventSubs = new Set()
    window.__emitAgentEvent = (ev) => {
      for (const fn of [...window.__eventSubs]) fn(ev)
    }
    window.agents = {
      platform: 'macos',
      mode: 'desktop',
      rendererReady: () => {},
      onEvent: (fn) => {
        window.__eventSubs.add(fn)
        return () => window.__eventSubs.delete(fn)
      },
      call: async (cmd, args = {}) => {
        window.__calls.push({ cmd, args })
        await sleep(window.__apiDelayMs)
        if (window.__simulateSaveFailure && (cmd === 'reader.call' || cmd === 'notebook.call')) {
          throw new Error('Simulated storage write failure')
        }
        if (cmd === 'reader.call') {
          const { method, params = {} } = args
          if (method === 'study.list') {
            return { sets: window.__studySets.slice() }
          }
          if (method === 'study.create') {
            const created = {
              id: `set-inbox-${window.__studySets.length + 1}`,
              title: params.title,
              revision: 1,
              deletedAt: null,
            }
            window.__studySets.push(created)
            return created
          }
          if (method === 'study.get') {
            const found = window.__studySets.find((s) => s.id === params.setId) || {
              id: params.setId,
              title: 'Inbox · Chat & Channel Highlights',
              revision: 1,
            }
            return { studySet: { id: found.id, revision: found.revision }, cards: window.__studyCards.slice() }
          }
          if (method === 'study.note.create') {
            if (window.__simulateConflictOnce) {
              window.__simulateConflictOnce = false
              const s = window.__studySets.find((x) => x.id === params.setId)
              if (s) s.revision = 7
              throw new Error('CONFLICT: study set revision mismatch')
            }
            const setObj = window.__studySets.find((s) => s.id === params.setId)
            if (setObj && params.expectedRevision !== setObj.revision) {
              throw new Error(`CONFLICT: expected ${setObj.revision}, got ${params.expectedRevision}`)
            }
            if (window.__rejectNoteParamOnCreate && Object.prototype.hasOwnProperty.call(params, 'note')) {
              throw new Error('Unknown parameter: note')
            }
            if (params.trace && params.trace.url !== undefined && params.trace.url !== null) {
              if (
                typeof params.trace.url !== 'string' ||
                params.trace.url.length > 2048 ||
                !/^(?:https?:\/\/|aexus:\/\/)[^\s]*$/i.test(params.trace.url)
              ) {
                throw new Error('INVALID_PARAMS: trace.url must start with https://, http://, or aexus:// without whitespace')
              }
            }
            if (setObj) setObj.revision += 1
            const newCard = {
              id: `card-${window.__studyCards.length + 1}`,
              title: params.title,
              text: params.text,
              note: params.note || '',
              color: params.color,
              tags: params.tags,
              trace: params.trace,
            }
            window.__studyCards.push(newCard)
            return {
              id: params.setId,
              revision: setObj ? setObj.revision : 2,
              lastInsertedCard: { id: newCard.id, note: newCard.note },
              cards: window.__studyCards.slice(),
            }
          }
          if (method === 'study.card.update') {
            const target = window.__studyCards.find((c) => c.id === params.cardId)
            if (target && params.note !== undefined) target.note = params.note
            const setObj = window.__studySets.find((s) => s.id === params.setId)
            if (setObj) setObj.revision += 1
            return {
              id: params.setId,
              revision: setObj ? setObj.revision : 3,
              cards: window.__studyCards.slice(),
            }
          }
        }
        if (cmd === 'notebook.call') {
          if (args.method === 'page.list') return window.__missionPages.slice()
          if (args.method === 'page.create') {
            const createdPage = { id: `page-today-${window.__missionPages.length + 1}`, title: args.params.title }
            window.__missionPages.push(createdPage)
            return createdPage
          }
          if (args.method === 'page.write-markdown') {
            window.__missionMarkdown.push({ pageId: args.params.pageId, markdown: args.params.markdown })
            return { ok: true }
          }
          if (args.method === 'workspace.get') return { pages: [{ id: 'page-1', title: 'Research Spec' }] }
        }
        if (cmd === 'channel.post') {
          if (args.id === 'chan-err-500') {
            throw new Error('Simulated channel.post failure')
          }
          const isRepeat = args.id === 'chan-repeat-2' || args.id === 'chan-offstream-repeat'
          const isLive = typeof args.id === 'string' && args.id.startsWith('chan-')
          return {
            id: args.id || 'post-trunc-1',
            channelId: isLive ? 'chan-live' : 'chan-ai',
            sourceId: 'src-arxiv',
            externalId: args.id || 'arxiv-99',
            plugin: 'x',
            sourceName: 'ArXiv Radar',
            authorName: 'Dr. Turing',
            title: isLive ? 'Live Stream Post ' + args.id : 'Sparse Mixture of Experts Scaling Law',
            body: isRepeat
              ? 'Baseline falsification signal in section one. Deep analysis confirms falsification signal in section two.'
              : isLive
                ? 'Live channel stream post body for ' + args.id
                : 'FULL_UNTRUNCATED_CHANNEL_BODY_VERIFIED_99',
            bodyTruncated: false,
            url: 'https://example.com/arxiv/99',
            publishedAt: Date.now() - 10000,
            media: [],
            saved: false,
          }
        }
        if (cmd === 'channel.posts') {
          return {
            posts: [
              {
                id: 'chan-stream-1',
                channelId: 'chan-live',
                sourceId: 'src-arxiv',
                externalId: 'chan-stream-1',
                plugin: 'x',
                sourceName: 'ArXiv Radar',
                authorName: 'Dr. Turing',
                title: 'Live Stream Post chan-stream-1',
                body: 'Live channel stream post body for chan-stream-1',
                bodyTruncated: false,
                url: 'https://example.com/arxiv/1',
                publishedAt: Date.now() - 20000,
                media: [],
                saved: false,
              },
              {
                id: 'chan-repeat-2',
                channelId: 'chan-live',
                sourceId: 'src-arxiv',
                externalId: 'chan-repeat-2',
                plugin: 'x',
                sourceName: 'ArXiv Radar',
                authorName: 'Dr. Turing',
                title: 'Repeated Phrase Probe',
                body: 'Baseline falsification signal in section one. Deep analysis confirms falsification signal in section two.',
                bodyTruncated: false,
                url: 'https://example.com/arxiv/2',
                publishedAt: Date.now() - 15000,
                media: [],
                saved: false,
              },
            ],
            nextCursor: null,
          }
        }
        if (cmd === 'channel.read-state') {
          return {
            entries: (args.entryIds || []).map((id) => ({ id, state: 'read', readAt: Date.now() })),
          }
        }
        if (cmd === 'channel.acknowledge') return { acknowledged: true }
        if (cmd === 'messenger.social') return []
        if (cmd === 'plugin.list') return []
        if (cmd === 'session.inbox') return []
        if (cmd === 'session.open') return { sessionId: 'sess-nova' }
        if (cmd === 'session.transcript') return { items: [] }
        if (cmd === 'direct.read') return { ok: true }
        if (cmd === 'direct.history') {
          if (args.around === 'dm-interrupted-remote') {
            return {
              items: [
                {
                  id: 'dm-interrupted-remote',
                  role: 'user',
                  directSequence: 5,
                  delivery: { state: 'interrupted' },
                  blocks: [{ kind: 'text', text: 'Interrupted queued turn not shown in DM stream.' }],
                },
              ],
              nextBefore: null,
              readSequence: 2,
              hasNewer: false,
            }
          }
          return {
            items: [
              {
                id: 'dm-visible-1',
                role: 'assistant',
                directSequence: 1,
                blocks: [{ kind: 'text', text: 'Nova ready in direct conversation.' }],
              },
              {
                id: 'dm-queued-hidden',
                role: 'user',
                directSequence: 2,
                delivery: { state: 'queued' },
                blocks: [{ kind: 'text', text: 'Queued turn hidden from visibleItems.' }],
              },
            ],
            nextBefore: null,
            readSequence: 2,
            hasNewer: false,
          }
        }
        if (cmd === 'chat.history') {
          if (args.id === 'seminar-group') {
            return {
              messages: [
                {
                  id: 'sem-msg-1',
                  groupId: 'seminar-group',
                  sequence: 1,
                  kind: 'message',
                  author: { kind: 'agent', employeeId: 'nova' },
                  authorName: 'Nova',
                  text: 'Seminar hypothesis baseline ready.',
                  mentions: [],
                  deliveries: [],
                  reactions: [],
                  createdAt: Date.now() - 40000,
                },
              ],
              nextBefore: null,
            }
          }
          return {
            messages: [
              {
                id: 'grp-msg-plain',
                groupId: 'lab-group',
                sequence: 1,
                kind: 'message',
                author: { kind: 'operator' },
                text: 'Routine logistics check in lab channel.',
                mentions: [],
                deliveries: [],
                reactions: [],
                createdAt: Date.now() - 60000,
              },
              {
                id: 'grp-msg-decision',
                groupId: 'lab-group',
                sequence: 2,
                kind: 'decision',
                author: { kind: 'agent', employeeId: 'aster' },
                authorName: 'Aster',
                text: 'Approved final architecture decision for sprint.',
                mentions: [],
                deliveries: [],
                reactions: [],
                createdAt: Date.now() - 30000,
              },
            ],
            nextBefore: null,
          }
        }
        if (cmd === 'chat.topic-list') return []
        if (cmd === 'chat.acknowledge') return { acknowledged: true }
        if (cmd === 'host.list') return []
        if (cmd === 'plan.query') return { rows: window.__mockPlanRows || [] }
        if (cmd === 'library.search') {
          if (window.__searchDelayMs > 0) await sleep(window.__searchDelayMs)
          return args.query === 'race-probe'
            ? { items: [{ id: 'doc-race-1', title: 'Stale Race Document', kind: 'pdf' }] }
            : { items: [] }
        }
        if (cmd === 'messenger.search') {
          if (window.__searchDelayMs > 0) await sleep(window.__searchDelayMs)
          if (args.query === 'surrogateprobe') {
            return {
              messages: [
                {
                  id: 'msg-emoji-90',
                  conversation: 'employee:aster',
                  conversationTitle: 'Aster',
                  author: 'Aster',
                  text: ('surrogateprobe ' + 'M'.repeat(74)) + '🔥TailAfter90',
                  createdAt: Date.now() - 5000,
                },
              ],
            }
          }
          return { messages: [] }
        }
        return {}
      },
    }
  })

  await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'bundle.css'), 'utf8') })
  await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'bundle.js'), 'utf8') })
  await page.evaluate(() => document.fonts.ready)

  // --- CHECK 2: QuoteSelection Capsule Anti-Clipping (1200px, 390px, 320px + 400px @ --page-zoom: 1.5 <= 392px) + Zero Ghost Capsule on Hidden View ---
  const selectTextInNode = async (locator, substring) => {
    await locator.scrollIntoViewIfNeeded()
    await locator.evaluate((node, sub) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
      let current
      while ((current = walker.nextNode())) {
        const idx = current.nodeValue.indexOf(sub)
        if (idx >= 0) {
          const range = document.createRange()
          range.setStart(current, idx)
          range.setEnd(current, idx + sub.length)
          const sel = window.getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
          document.dispatchEvent(new Event('selectionchange'))
          return
        }
      }
      throw new Error('Substring not found: ' + sub)
    }, substring)
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  }

  const chatRow = page.locator('[data-chat-item="msg-quote-1"]')
  const toolbar = page.locator('.message-quote-selection.is-omni-capsule:not([data-message-exit])')
  await expect(chatRow).toBeVisible()

  for (const width of [1200, 390, 320]) {
    await page.setViewportSize({ width, height: 860 })
    await page.waitForTimeout(40)
    for (const token of ['EdgeLeftToken', 'crucial falsification metric', 'EdgeRightToken']) {
      await selectTextInNode(chatRow, token)
      await expect(toolbar).toBeVisible()
      await expect(toolbar.getByRole('button', { name: 'Quote selected text', exact: true })).toBeVisible()
      await expect(toolbar.locator('[data-quote-action="mindmap"]')).toBeVisible()
      await expect(toolbar.locator('[data-quote-action="mission"]')).toBeVisible()

      const bounds = await toolbar.evaluate((el) => {
        const r = el.getBoundingClientRect()
        return {
          left: r.left,
          right: r.right,
          vw: window.innerWidth,
        }
      })
      assert.ok(bounds.left >= 7, `Capsule clipped on left at ${width}px (${token}): ${JSON.stringify(bounds)}`)
      assert.ok(bounds.right <= bounds.vw - 7, `Capsule clipped on right at ${width}px (${token}): ${JSON.stringify(bounds)}`)
    }
  }

  // ① Desktop Electron setZoomFactor(1.5) @ 720px physical window (layout viewport 480px, cssZoom === 1, --page-zoom: 1.5):
  //    MUST NOT double-divide 100vw by --page-zoom -> all 3 capsule buttons show full text with zero ellipsis truncation!
  await page.setViewportSize({ width: 480, height: 860 })
  for (const lang of ['en', 'zh-CN']) {
    await page.evaluate((l) => {
      window.__setLang(l)
      document.documentElement.removeAttribute('data-client-mode')
      document.documentElement.style.zoom = ''
      document.documentElement.style.setProperty('--page-zoom', '1.5')
    }, lang)
    await page.waitForTimeout(40)
    await selectTextInNode(chatRow, 'crucial falsification metric')
    await expect(toolbar).toBeVisible()
    const desktopZoomCheck = await toolbar.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const spans = Array.from(el.querySelectorAll('.quote-capsule-btn > span:not(.codicon)')).map((sp) => ({
        text: sp.textContent,
        clientW: sp.clientWidth,
        scrollW: sp.scrollWidth,
      }))
      return { width: r.width, left: r.left, right: r.right, spans }
    })
    assert.equal(desktopZoomCheck.spans.length, 3, 'All 3 capsule buttons rendered')
    for (const sp of desktopZoomCheck.spans) {
      assert.ok(
        sp.scrollW <= sp.clientW + 1,
        `Desktop setZoomFactor(1.5) @ 720px physical (480px layout, lang=${lang}) truncated "${sp.text}": scrollW=${sp.scrollW} > clientW=${sp.clientW} (capsule=${JSON.stringify(desktopZoomCheck)})`,
      )
    }
    assert.ok(desktopZoomCheck.left >= 7.5 && desktopZoomCheck.right <= 472.5)
  }
  await page.evaluate(() => window.__setLang('en'))

  // Web mode style.zoom = 1.5 @ 400px viewport (both with data-client-mode="web" and standalone style.zoom): visual right <= 392px!
  await page.setViewportSize({ width: 400, height: 860 })
  for (const clientMode of ['web', null]) {
    await page.evaluate((cm) => {
      if (cm) document.documentElement.setAttribute('data-client-mode', cm)
      else document.documentElement.removeAttribute('data-client-mode')
      document.documentElement.style.setProperty('--page-zoom', '1.5')
      document.documentElement.style.zoom = '1.5'
    }, clientMode)
    await page.waitForTimeout(40)
    for (const token of ['EdgeLeftToken', 'crucial falsification metric', 'EdgeRightToken']) {
      await selectTextInNode(chatRow, token)
      await expect(toolbar).toBeVisible()
      const zoomBounds = await toolbar.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return {
          left: r.left,
          right: r.right,
          width: r.width,
          overflow: cs.overflow,
        }
      })
      assert.equal(zoomBounds.overflow, 'hidden', 'QuoteSelection must enforce overflow: hidden')
      assert.ok(zoomBounds.left >= 7.5, `Web zoom 1.5x left >= 8 at 400px (mode=${clientMode}, ${token}): ${JSON.stringify(zoomBounds)}`)
      assert.ok(
        zoomBounds.right <= 392.1,
        `Web zoom 1.5x visual right must be <= 392px at 400px (mode=${clientMode}, ${token}): ${JSON.stringify(zoomBounds)}`,
      )
    }
  }

  // Reset zoom and viewport
  await page.evaluate(() => {
    document.documentElement.removeAttribute('data-client-mode')
    document.documentElement.style.removeProperty('--page-zoom')
    document.documentElement.style.zoom = ''
  })
  await page.setViewportSize({ width: 1200, height: 860 })

  // Verify switching to Library / hiding `.message-view` immediately clears ghost QuoteSelection capsule!
  await selectTextInNode(chatRow, 'crucial falsification metric')
  await expect(toolbar).toBeVisible()
  await page.evaluate(() => {
    document.documentElement.dataset.presentation = 'library'
    window.__setMessageViewHidden(true)
  })
  await expect(toolbar).toHaveCount(0)
  await page.evaluate(() => {
    document.documentElement.dataset.presentation = 'messages'
    window.__setMessageViewHidden(false)
  })

  // Verify floating top chrome inset (`--message-read-inset`) flips capsule below & syncs `data-placement="below"`
  await page.evaluate(() => {
    const conv = document.querySelector('.message-conversation')
    conv.style.setProperty('--message-read-inset', '105px')
  })
  await selectTextInNode(chatRow, 'EdgeLeftToken')
  await expect(toolbar).toBeVisible()
  await expect(toolbar).toHaveAttribute('data-placement', 'below')
  await page.evaluate(() => {
    document.querySelector('.message-conversation').style.removeProperty('--message-read-inset')
    window.getSelection()?.removeAllRanges()
  })
  await expect(toolbar).toHaveCount(0)

  // Verify container DOM unmount/remount (returning from details/tools) rebinds pointer selection listeners
  await page.evaluate(() => window.__setConvMounted(false))
  await page.waitForTimeout(30)
  await page.evaluate(() => window.__setConvMounted(true))
  await expect(chatRow).toBeVisible()
  await chatRow.locator('[data-quote-text]').evaluate((el) => {
    el.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))
  })
  await selectTextInNode(chatRow, 'crucial falsification metric')
  await page.evaluate(() => {
    document.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }))
  })
  await expect(toolbar).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(toolbar).toHaveCount(0)

  // Verify async save dismissSelection() NEVER wipes user selection made outside chat container!
  await selectTextInNode(chatRow, 'crucial falsification metric')
  await expect(toolbar).toBeVisible()
  await page.evaluate(() => {
    window.__apiDelayMs = 110
  })
  await toolbar.locator('[data-quote-action="mindmap"]').click()
  await selectTextInNode(page.locator('#cross-view-reader-probe'), 'Library PDF Selection Preserved')
  await expect.poll(() => page.evaluate(() => window.__studyCards.length)).toBe(1)
  const midSentencePinCheck = await page.evaluate(() => window.__studyCards[0]?.trace || null)
  assert.ok(
    midSentencePinCheck && midSentencePinCheck.quoteOffset > 0,
    `Mid-sentence QuoteSelection pin must persist non-zero quoteOffset, got: ${JSON.stringify(midSentencePinCheck)}`,
  )
  assert.equal(midSentencePinCheck.quote, 'crucial falsification metric')
  assert.ok(
    typeof midSentencePinCheck.url === 'string' &&
      midSentencePinCheck.url.startsWith('aexus://chat/employee%3Aaster') &&
      midSentencePinCheck.url.includes(`offset=${midSentencePinCheck.quoteOffset}`),
    `Chat trace.url must include offset=<quoteOffset>: ${midSentencePinCheck.url}`,
  )
  const highlightFallbackCheck = await chatRow.evaluate((row, source) => {
    // 1) Legacy offset: 0 card with mid-sentence quote -> fallback must match & highlight!
    const clean1 = window.__highlightQuote(row, source, { text: 'crucial falsification metric', offset: 0 })
    const okLegacyZeroOffset = row.dataset.quoteHighlighted === 'true' && CSS.highlights.has('agents-message-quote')
    clean1()

    // 2) Multi-line unnormalized quote text -> normalizeQuoteText fallback matches & highlights!
    const clean2 = window.__highlightQuote(row, source, {
      text: 'Middle insight\n   crucial falsification metric',
      offset: 0,
    })
    const okMultilineFallback = row.dataset.quoteHighlighted === 'true' && CSS.highlights.has('agents-message-quote')
    clean2()

    // 3) Repeated phrase disambiguation via nearest positive offset!
    const repeatedHost = document.createElement('div')
    repeatedHost.innerHTML =
      '<div data-quote-text="true"><p>First repeated phrase here. Filler words between. Second repeated phrase end.</p></div>'
    document.body.appendChild(repeatedHost)
    const repeatedSource = 'First repeated phrase here. Filler words between. Second repeated phrase end.'
    const clean3 = window.__highlightQuote(repeatedHost, repeatedSource, { text: 'repeated phrase', offset: 55 })
    const hl = CSS.highlights.get('agents-message-quote')
    const ranges = hl ? Array.from(hl.values()) : []
    const matchedStart = ranges[0]?.startOffset ?? -1
    clean3()
    repeatedHost.remove()
    return { okLegacyZeroOffset, okMultilineFallback, matchedStart }
  }, 'EdgeLeftToken alpha hypothesis verified. Middle insight **crucial falsification metric** in seminar. EdgeRightToken omega conclusion.')
  assert.equal(highlightFallbackCheck.okLegacyZeroOffset, true, 'Legacy offset:0 card must highlight mid-sentence quote')
  assert.equal(highlightFallbackCheck.okMultilineFallback, true, 'Multiline quote must normalize and highlight')
  assert.equal(highlightFallbackCheck.matchedStart, 57, 'Nearest positive quoteOffset must highlight 2nd repeated phrase at index 57, not 1st at index 6')

  const preservedExternalSel = await page.evaluate(() => window.getSelection()?.toString() || '')
  assert.equal(
    preservedExternalSel,
    'Library PDF Selection Preserved',
    'dismissSelection() must not clear selection outside chat container after async save',
  )
  await page.evaluate(() => {
    window.__apiDelayMs = 0
    window.__studySets = []
    window.__studyCards = []
    window.getSelection()?.removeAllRanges()
  })
  console.log('PASS 2: Desktop Electron setZoomFactor(1.5) 0-truncation, Web zoom 1.5x @ 400px <= 392px, scoped dismissSelection, inset flip, DOM remount & zero ghost capsule verified')

  // --- CHECK 3: Concurrent Double-Click Deduplication (`enqueueMindMapSave` & `enqueueMissionSave`) + Conflict Retry (`studySet.revision`) + `missionTargetBlockId` Cleanup + Friendly Error Toast ---
  await page.evaluate(() => {
    window.__apiDelayMs = 45
    sessionStorage.setItem('aexus.missionTargetBlockId', 'stale-block-999')
  })

  await page.evaluate(async () => {
    await Promise.all([
      window.__saveSnippetToStudyMindMap({
        text: 'Concurrent excerpt A',
        sourceTitle: 'Aster Research Chat',
        authorName: 'Aster',
        conversation: 'employee:aster',
        messageId: 'msg-quote-1',
      }),
      window.__saveSnippetToStudyMindMap({
        text: 'Concurrent excerpt B',
        sourceTitle: 'Aster Research Chat',
        authorName: 'Aster',
        conversation: 'employee:aster',
        messageId: 'msg-target-42',
      }),
    ])
    await Promise.all([
      window.__saveChatSnippetToMission({
        sourceTitle: 'Aster Research Chat',
        authorName: 'Aster',
        text: 'Concurrent mission note 1',
        conversation: 'employee:aster',
        messageId: 'msg-quote-1',
      }),
      window.__saveChatSnippetToMission({
        sourceTitle: 'Aster Research Chat',
        authorName: 'Aster',
        text: 'Concurrent mission note 2',
        conversation: 'employee:aster',
        messageId: 'msg-target-42',
      }),
    ])
    window.__apiDelayMs = 0
  })

  const dedupCheck = await page.evaluate(() => ({
    studySetCount: window.__studySets.length,
    studyCardCount: window.__studyCards.length,
    missionPageCount: window.__missionPages.length,
    missionWriteCount: window.__missionMarkdown.length,
    firstNote: window.__studyCards[0]?.note || '',
  }))
  assert.equal(dedupCheck.studySetCount, 1, 'Serial MindMap queue must create exactly 1 Inbox Study Set under concurrent saves')
  assert.equal(dedupCheck.studyCardCount, 2, 'Both MindMap excerpts persisted sequentially')
  assert.ok(dedupCheck.firstNote.includes('Aster Research Chat'), 'Double-insurance study.card.update wrote provenance note')
  assert.equal(dedupCheck.missionPageCount, 1, 'Serial Mission queue must create exactly 1 Today page under concurrent saves')
  assert.equal(dedupCheck.missionWriteCount, 2, 'Both Mission blockquotes appended sequentially')

  await page.locator('.ambient-feedback-action').click()
  await expect.poll(() => page.evaluate(() => window.__missionJumpEvents.length)).toBe(1)
  const missionJumpCheck = await page.evaluate(() => ({
    staleBlock: sessionStorage.getItem('aexus.missionTargetBlockId'),
    pageTarget: sessionStorage.getItem('aexus.missionTargetPageId'),
  }))
  assert.equal(missionJumpCheck.staleBlock, null, 'saveToMission jump action must clear stale aexus.missionTargetBlockId')
  assert.equal(missionJumpCheck.pageTarget, 'page-today-1')

  await page.evaluate(async () => {
    window.__simulateConflictOnce = true
    await window.__saveSnippetToStudyMindMap({
      text: 'Conflict recovery excerpt',
      sourceTitle: 'Aster Research Chat',
      authorName: 'Aster',
      conversation: 'employee:aster',
      messageId: 'msg-quote-1',
    })
  })
  assert.equal(await page.evaluate(() => window.__studyCards.length), 3, 'Conflict retry recovered via studySet.revision')

  // ③ Verify sanitizeTraceUrl: encodes spaces on http/https/aexus URLs, strips tg:// & protocol-relative // URLs from trace.url while preserving in note!
  const urlSanitizeCheck = await page.evaluate(async () => {
    const encoded = window.__sanitizeTraceUrl('https://example.com/research paper/v1 final.pdf?q=alpha beta')
    const aexusOk = window.__sanitizeTraceUrl('aexus://channel/post/42')
    const tgDropped = window.__sanitizeTraceUrl('tg://resolve?domain=ai_radar&post=99')
    const protoRelDropped = window.__sanitizeTraceUrl('//cdn.example.com/post/99')
    const jsDropped = window.__sanitizeTraceUrl('javascript:alert(1)')

    await window.__saveSnippetToStudyMindMap({
      text: 'Space URL channel excerpt',
      sourceTitle: 'AI Frontier Channel',
      authorName: 'Dr. Turing',
      conversation: 'channel:chan-ai',
      channelId: 'chan-ai',
      channelPostId: 'post-space-url',
      url: 'https://example.com/research paper/v1 final.pdf?q=alpha beta',
    })
    const spaceCard = window.__studyCards.at(-1)

    await window.__saveSnippetToStudyMindMap({
      text: 'Telegram scheme channel excerpt',
      sourceTitle: 'AI Frontier Channel',
      authorName: 'Dr. Turing',
      conversation: 'channel:chan-ai',
      channelId: 'chan-ai',
      channelPostId: 'post-tg-url',
      url: 'tg://resolve?domain=ai_radar&post=99',
    })
    const tgCard = window.__studyCards.at(-1)

    // Pop those 2 test cards so downstream card count assertions remain clean
    window.__studyCards.splice(-2, 2)

    return {
      encoded,
      aexusOk,
      tgDropped,
      protoRelDropped,
      jsDropped,
      spaceTraceUrl: spaceCard?.trace?.url,
      tgTraceHasUrl: Object.prototype.hasOwnProperty.call(tgCard?.trace || {}, 'url'),
      tgNote: tgCard?.note || '',
    }
  })
  assert.equal(urlSanitizeCheck.encoded, 'https://example.com/research%20paper/v1%20final.pdf?q=alpha%20beta')
  assert.equal(urlSanitizeCheck.aexusOk, 'aexus://channel/post/42')
  assert.equal(urlSanitizeCheck.tgDropped, undefined)
  assert.equal(urlSanitizeCheck.protoRelDropped, undefined)
  assert.equal(urlSanitizeCheck.jsDropped, undefined)
  assert.equal(urlSanitizeCheck.spaceTraceUrl, 'https://example.com/research%20paper/v1%20final.pdf?q=alpha%20beta')
  assert.equal(urlSanitizeCheck.tgTraceHasUrl, false, 'tg:// must be omitted from trace.url')
  assert.ok(urlSanitizeCheck.tgNote.includes('tg://resolve?domain=ai_radar&post=99'), 'Original tg:// URL still preserved in card note')

  await page.evaluate(() => {
    window.__simulateSaveFailure = true
  })
  await chatRow.click({ button: 'right' })
  const errMenu = page.getByRole('menu', { name: 'Message options', exact: true })
  await expect(errMenu).toBeVisible()
  await errMenu.locator('[data-message-action="pin-to-mindmap"]').click()
  await expect(page.locator('.ambient-feedback-pill[data-tone="error"]')).toContainText('Simulated storage write failure')
  await page.evaluate(() => {
    window.__simulateSaveFailure = false
  })
  assert.deepEqual(await page.evaluate(() => window.__unhandledRejections), [], 'Zero unhandled promise rejections on save failure')
  console.log('PASS 3: Serial save queues deduplicate concurrent Study Sets & Today pages, conflict retry reads studySet.revision, stale blockId is cleared, and errors show friendly toast with 0 unhandled rejections')

  // --- CHECK 4: MessageActions protectedContent guard & ChannelPostActions complete() full-text MindMap pin ---
  await page.locator('[data-chat-item="msg-protected"]').click({ button: 'right' })
  const protectedMenu = page.getByRole('menu', { name: 'Message options', exact: true })
  await expect(protectedMenu).toBeVisible()
  await expect(protectedMenu.locator('[data-message-action="pin-to-mindmap"]')).toHaveCount(0)
  await page.keyboard.press('Escape')

  await page.locator('[data-chat-item="post-trunc-1"] .channel-news-card').click({ button: 'right' })
  const articleMenu = page.getByRole('menu', { name: 'Article actions', exact: true })
  await expect(articleMenu).toBeVisible()
  await articleMenu.locator('[data-channel-action="pin-to-mindmap"]').click()
  await expect.poll(() => page.evaluate(() => window.__studyCards.length)).toBe(4)
  const channelCard = await page.evaluate(() => window.__studyCards[3])
  assert.ok(channelCard.text.includes('FULL_UNTRUNCATED_CHANNEL_BODY_VERIFIED_99'))

  // Cross-view (<ChannelNewsCard> / <ChannelPostActions> rendered inside Library presentation !== 'messages'):
  // Forward & Quote-to-chat must immediately invoke view.open { kind: 'messages', channelId }!
  await page.evaluate(() => {
    document.documentElement.dataset.presentation = 'library'
    window.__calls = []
    window.__forwarded = []
    window.__replyTargets = []
  })
  await page.locator('[data-channel-quick-forward="post-trunc-1"]').click()
  await expect
    .poll(() =>
      page.evaluate(() => ({
        fwd: window.__forwarded.length,
        opened: window.__calls.some((c) => c.cmd === 'view.open' && c.args?.kind === 'messages' && c.args?.channelId === 'chan-ai'),
      })),
    )
    .toEqual({ fwd: 1, opened: true })
  await page.evaluate(() => window.__setForwardState(null))

  await page.evaluate(() => {
    window.__calls = []
  })
  await page.locator('[data-chat-item="post-trunc-1"] .channel-news-card').click({ button: 'right' })
  const crossViewMenu = page.getByRole('menu', { name: 'Article actions', exact: true })
  await expect(crossViewMenu).toBeVisible()
  await crossViewMenu.getByRole('menuitem', { name: 'Quote to chat', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(() => ({
        replies: window.__replyTargets.length,
        opened: window.__calls.some((c) => c.cmd === 'view.open' && c.args?.kind === 'messages' && c.args?.channelId === 'chan-ai'),
      })),
    )
    .toEqual({ replies: 1, opened: true })
  await page.evaluate(() => {
    document.documentElement.dataset.presentation = 'messages'
  })
  console.log('PASS 4: MessageActions protectedContent guard, ChannelPostActions complete() full-text pin & cross-view Forward/Quote auto-switch verified')

  // --- CHECK 5: Offscreen Virtualized List Reverse-Trace Jump + Session-Level No-messageId Jump + Standalone Workbench Mode + ChannelPostDetail Drawer Pulse ---
  await expect(page.locator('[data-chat-item="msg-virtual-offscreen-5"]')).toHaveCount(0)

  await page.evaluate(() => {
    window.__setStandaloneWorkbench(true)
  })
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  await page.evaluate(() => {
    window.__calls = []
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: {
          conversation: 'employee:aster',
          messageId: 'msg-virtual-offscreen-5',
          quote: { text: 'multi-frame scroll convergence', offset: 34 },
        },
      }),
    )
  })
  const offscreenBubble = page.locator('[data-chat-item="msg-virtual-offscreen-5"]')
  await expect(offscreenBubble).toBeVisible({ timeout: 5000 })
  await expect(offscreenBubble).toHaveAttribute('data-trace-flash', 'true')
  const workbenchJumpCheck = await page.evaluate(() => ({
    lastNav: window.__navigated.at(-1),
    reopenedMessages: window.__calls.some((c) => c.cmd === 'view.open' && c.args?.kind === 'messages'),
  }))
  assert.equal(workbenchJumpCheck.lastNav.current, 'employee:aster', 'useChatTargetJump won priority over Turn fallback navigator and passed current')
  assert.deepEqual(workbenchJumpCheck.lastNav.target.quote, { text: 'multi-frame scroll convergence', offset: 34 })
  assert.equal(workbenchJumpCheck.reopenedMessages, false, 'Standalone workbench mode preserved without switching back to messages')
  await expect.poll(() => offscreenBubble.getAttribute('data-trace-flash'), { timeout: 4000 }).toBeNull()
  await page.evaluate(() => window.__setStandaloneWorkbench(false))

  const normalizedSessionOnly = await page.evaluate(() =>
    window.__normalizeChatTargetJump({ groupId: 'seminar' }),
  )
  assert.deepEqual(normalizedSessionOnly, { conversation: 'group:seminar' })
  await page.evaluate(() => {
    window.__calls = []
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'group:seminar' },
      }),
    )
  })
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__calls.some((c) => c.cmd === 'view.open' && c.args?.kind === 'messages' && c.args?.chatId === 'seminar'),
      ),
    )
    .toBe(true)

  await page.evaluate(() => {
    window.__setConvMounted(false)
    sessionStorage.setItem(
      window.__CHAT_TARGET_JUMP_KEY,
      JSON.stringify({ conversation: 'channel:chan-ai', messageId: 'post-drawer-77' }),
    )
  })
  await page.evaluate(() => window.__setConvMounted(true))
  await page.waitForTimeout(60)
  const preservedForeignAnchor = await page.evaluate(() => sessionStorage.getItem(window.__CHAT_TARGET_JUMP_KEY))
  assert.ok(
    preservedForeignAnchor && preservedForeignAnchor.includes('channel:chan-ai'),
    'employee:aster must not steal channel:chan-ai pending jump from sessionStorage',
  )
  await page.evaluate(() => sessionStorage.removeItem(window.__CHAT_TARGET_JUMP_KEY))

  await page.evaluate(() => {
    window.__markPendingTraceFlash('channel:chan-ai', 'post-drawer-77')
    window.__setDrawerPostId('post-drawer-77')
  })
  const drawerCard = page.locator('.channel-post-detail .channel-news-card')
  await expect(drawerCard).toBeVisible()
  await expect(drawerCard).toHaveAttribute('data-trace-flash', 'true')
  await page.evaluate(() => window.__setDrawerPostId(null))

  // ② GroupConversation: filtered-out jump auto-resets filter & flashes target; missing target & wheel interruption release ui.jump!
  await page.evaluate(() => window.__setShowGroupStage(true))
  const groupConv = page.locator('.group-conversation[data-group-id="lab-group"]')
  await expect(groupConv).toBeVisible()
  await expect(groupConv.locator('[data-chat-item="grp-msg-plain"]')).toBeVisible()
  await groupConv.locator('[data-group-filter-toggle="true"]').click()
  await groupConv.locator('[data-group-filter-chip="decisions"]').click()
  await expect(groupConv.locator('[data-chat-item="grp-msg-plain"]')).toHaveCount(0)

  // Jump to filtered-out message -> automatically clears filter, reveals message, and pulses trace halo!
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'group:lab-group', messageId: 'grp-msg-plain' },
      }),
    )
  })
  await expect(groupConv.locator('[data-chat-item="grp-msg-plain"]')).toBeVisible()
  await expect(groupConv.locator('[data-chat-item="grp-msg-plain"]')).toHaveAttribute('data-trace-flash', 'true')
  await expect(groupConv.locator('[data-group-filter-chip="all"]')).toHaveClass(/is-active/)

  // Jump to missing/deleted message when pagination is exhausted -> must release ui.jump back to null immediately!
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'group:lab-group', messageId: 'grp-msg-missing-404' },
      }),
    )
  })
  await expect.poll(() => page.evaluate(() => window.__getJumpState())).toBeNull()

  // Jump to existing message and interrupt with user wheel -> immediately releases ui.jump!
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'group:lab-group', messageId: 'grp-msg-decision' },
      }),
    )
  })
  await expect.poll(() => page.evaluate(() => window.__getJumpState()?.id)).toBe('grp-msg-decision')
  await groupConv.locator('.group-transcript').evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
  })
  await expect.poll(() => page.evaluate(() => window.__getJumpState())).toBeNull()
  await page.evaluate(() => window.__setShowGroupStage(false))

  console.log('PASS 5: Offscreen virtualized scroll convergence -> trace pulse, GroupConversation filter reveal & ui.jump release, session-level jump, navigator priority & ChannelPostDetail drawer pulse verified')

  // --- CHECK 6: ReplyPreview Mouse-Only Hover (Touch Ignored & Native Title Suppressed) + GlobalCommandPalette Chinese IME Guard ---
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'employee:aster', messageId: 'msg-target-42' },
      }),
    )
  })
  const replyBtn = page.locator('[data-chat-item="msg-target-42"] .message-reply-preview')
  await expect(replyBtn).toBeVisible()
  await expect(replyBtn).toHaveAttribute('data-long-quote', 'true')
  assert.equal(await replyBtn.getAttribute('title'), null, 'Native title must be suppressed when custom ReplyHoverCard is enabled')

  await replyBtn.evaluate((el) => {
    el.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true, pointerType: 'touch' }))
  })
  await page.waitForTimeout(310)
  await expect(page.locator('.reply-hover-preview-card')).toHaveCount(0)

  await replyBtn.hover()
  const hoverCard = page.locator('.reply-hover-preview-card')
  await expect(hoverCard).toBeVisible({ timeout: 2000 })
  await expect(hoverCard).toContainText('Prof. Noether')
  await page.mouse.move(5, 5)
  await expect(hoverCard).toHaveCount(0)

  await page.evaluate(() => {
    window.__setLang('zh-CN')
    window.__calls = []
    window.__setPaletteOpen(true)
  })
  const spotlight = page.locator('.spotlight-dialog[role="dialog"]')
  await expect(spotlight).toBeVisible()
  const cmdInput = spotlight.locator('input[role="combobox"]')
  await expect(cmdInput).toBeFocused()

  await cmdInput.evaluate((input) => {
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    nativeSetter.call(input, 'nihao')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await page.waitForTimeout(160)
  const searchCallsWhileComposing = await page.evaluate(
    () => window.__calls.filter((c) => c.cmd === 'library.search' || c.cmd === 'messenger.search').length,
  )
  assert.equal(searchCallsWhileComposing, 0, 'Remote omni-search must pause while Chinese IME Pinyin is uncommitted')

  const sameFrameResult = await cmdInput.evaluate((input) => {
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    nativeSetter.call(input, '你好')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    return {
      dialogStillOpen: Boolean(document.querySelector('.spotlight-dialog[role="dialog"]')),
      activeScope: document.querySelector('.spotlight-scope-pill[aria-selected="true"]')?.getAttribute('data-spotlight-scope'),
    }
  })
  assert.equal(sameFrameResult.dialogStillOpen, true, 'Same-frame Enter after compositionend must NOT execute item or close Cmd+K')
  assert.equal(sameFrameResult.activeScope, 'all', 'Same-frame Tab after compositionend must NOT switch scope')

  await expect
    .poll(() =>
      page.evaluate(
        () => window.__calls.filter((c) => (c.cmd === 'library.search' || c.cmd === 'messenger.search') && c.args?.query === '你好').length,
      ),
    )
    .toBe(2)

  await page.waitForTimeout(55)
  await page.keyboard.press('Control+Tab')
  await expect(spotlight.locator('[data-spotlight-scope="all"]')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Tab')
  await expect(spotlight.locator('[data-spotlight-scope="files"]')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Shift+Tab')
  await expect(spotlight.locator('[data-spotlight-scope="all"]')).toHaveAttribute('aria-selected', 'true')

  // Verify GlobalCommandPalette navigateMissionTarget('page', ...) clears stale aexus.missionTargetBlockId!
  await page.evaluate(() => {
    window.__setLang('en')
    sessionStorage.setItem('aexus.missionTargetBlockId', 'stale-cmdk-block-77')
  })
  await cmdInput.fill('Research Spec')
  const specOption = spotlight.locator('[role="option"]', { hasText: 'Research Spec' }).first()
  await expect(specOption).toBeVisible()
  await specOption.click()
  await expect(spotlight).toHaveCount(0)
  const cmdkMissionBlockCheck = await page.evaluate(() => ({
    staleBlock: sessionStorage.getItem('aexus.missionTargetBlockId'),
    pageId: sessionStorage.getItem('aexus.missionTargetPageId'),
    selectedPlan: window.__calls.some((c) => c.cmd === 'view.select' && c.args?.id === 'plan'),
  }))
  assert.equal(cmdkMissionBlockCheck.staleBlock, null, 'GlobalCommandPalette page jump must clear stale aexus.missionTargetBlockId')
  assert.equal(cmdkMissionBlockCheck.pageId, 'page-1')
  assert.equal(cmdkMissionBlockCheck.selectedPlan, true)
  console.log('PASS 6: ReplyPreview mouse-only pointer filter + native title deduplication, Cmd+K Chinese IME guard & stale missionTargetBlockId cleanup verified')

  // --- CHECK 7: Multi-theme surface contrast (`default`/`black`/`space`/`midnight`/`sage`/`light`/`white`) & Hidden-Window Child-Element Zero-Motion Gate ---
  await page.evaluate(() => window.__setLang('en'))
  for (const theme of ['default', 'black', 'space', 'midnight', 'sage', 'light', 'white']) {
    await page.evaluate((t) => {
      document.documentElement.dataset.theme = t
    }, theme)
    await selectTextInNode(chatRow, 'crucial falsification metric')
    await expect(toolbar).toBeVisible()
    const themeCheck = await toolbar.evaluate((el) => {
      const btn = el.querySelector('button')
      const cs = getComputedStyle(el)
      const btnCs = getComputedStyle(btn)
      return {
        bg: cs.backgroundColor,
        color: btnCs.color,
      }
    })
    assert.notEqual(themeCheck.bg, themeCheck.color, `Readable foreground/background separation in ${theme} theme`)
  }

  await page.evaluate(() => {
    document.documentElement.dataset.windowHidden = 'true'
  })
  const hiddenChildrenGate = await page.evaluate(() => {
    const selectors = [
      '.message-quote-selection',
      '.message-quote-selection .quote-capsule-btn',
      '.group-typing-dots > i',
      '.live-presence-label',
      '.live-presence-popover-dot',
      '.group-header-live > i',
    ]
    return selectors.map((sel) => {
      const el = document.querySelector(sel)
      if (!el) return { sel, missing: true }
      const cs = getComputedStyle(el)
      return {
        sel,
        anim: cs.animationName,
        dur: cs.transitionDuration,
        willChange: cs.willChange,
      }
    })
  })
  for (const entry of hiddenChildrenGate) {
    assert.ok(!entry.missing, `Expected probe element ${entry.sel} in DOM`)
    assert.equal(entry.anim, 'none', `Expected animationName === "none" on ${entry.sel} when hidden, got ${entry.anim}`)
    assert.equal(entry.dur, '0s', `Expected transitionDuration === "0s" on ${entry.sel} when hidden, got ${entry.dur}`)
    assert.equal(entry.willChange, 'auto', `Expected willChange === "auto" on ${entry.sel} when hidden, got ${entry.willChange}`)
  }
  console.log('PASS 7: Multi-theme contrast (default/black/space/midnight/sage/light/white) & hidden-window child-element transitionDuration === "0s" / animationName === "none" verified')

  // --- CHECK 8: Round 6 Async Race & Lifecycle Remediation (Cmd+K 135ms Reopen & Theme Rollback, QuoteSelection Epoch Guard, ReplyHoverCard Surface Invalidation, Channel & Private Jump Release) ---
  await page.evaluate(() => {
    delete document.documentElement.dataset.windowHidden
    document.documentElement.dataset.theme = 'white'
    document.documentElement.dataset.presentation = 'messages'
    window.__searchDelayMs = 0
    window.__apiDelayMs = 0
  })

  // 8A: GlobalCommandPalette 135ms closing immediate theme rollback + rapid reopen (closing: true -> false without unmount) + in-flight search invalidation
  await page.evaluate(() => {
    window.__calls = []
    window.__setPaletteClosing(false)
    window.__setPaletteOpen(true)
  })
  await expect(spotlight).toBeVisible()
  await cmdInput.fill('Black')
  const blackThemeOption = spotlight.locator('[role="option"]', { hasText: 'Black' }).first()
  await expect(blackThemeOption).toBeVisible()
  await blackThemeOption.hover()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('black')

  // Start a slow remote search, then enter closing: true (135ms exit phase while still mounted)
  await page.evaluate(() => {
    window.__searchDelayMs = 200
  })
  await cmdInput.fill('race-probe')
  await page.waitForTimeout(100)
  await page.evaluate(() => {
    window.__setPaletteClosing(true)
  })
  // Uncommitted theme preview must roll back IMMEDIATELY on closing: true without waiting 135ms for unmount!
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.theme),
    'white',
    'Uncommitted theme preview must roll back immediately when closing becomes true',
  )
  await page.waitForTimeout(240)
  await expect(spotlight.locator('[role="option"]', { hasText: 'Stale Race Document' })).toHaveCount(0)

  // Execute an item first, then simulate HomeView 135ms exit interrupted by rapid Cmd+K reopen (open stays true, closing flips true -> false)
  await page.evaluate(() => {
    window.__searchDelayMs = 0
    window.__setPaletteOpen(false)
    window.__setPaletteClosing(false)
  })
  await page.evaluate(() => {
    window.__setPaletteOpen(true)
  })
  await expect(spotlight).toBeVisible()
  await cmdInput.fill('Research Spec')
  // Intercept onClose to mimic HomeView keeping open=true during 135ms closing animation
  await spotlight.locator('[role="option"]', { hasText: 'Research Spec' }).first().click()
  await page.evaluate(() => {
    window.__setPaletteOpen(true)
    window.__setPaletteClosing(true)
  })
  await page.waitForTimeout(30)
  // Rapidly press Cmd+K during 135ms closing window -> closing flips true -> false without remounting!
  await page.evaluate(() => {
    window.__calls = []
    window.__setPaletteClosing(false)
  })
  await expect(cmdInput).toBeFocused()
  await cmdInput.fill('Research Spec')
  await spotlight.locator('[role="option"]', { hasText: 'Research Spec' }).first().click()
  assert.equal(
    await page.evaluate(() => window.__calls.some((c) => c.cmd === 'view.select' && c.args?.id === 'plan')),
    true,
    'Rapid reopen during 135ms closing phase must reset executedRef so subsequent selection executes cleanly',
  )
  await page.evaluate(() => {
    window.__setPaletteOpen(false)
    window.__setPaletteClosing(false)
  })

  // 8B: QuoteSelection selectionEpochRef prevents slow in-flight MindMap save from dismissing a newer selection
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges()
    window.__apiDelayMs = 200
  })
  await selectTextInNode(chatRow, 'EdgeLeftToken alpha hypothesis')
  await expect(toolbar).toBeVisible()
  await toolbar.locator('[data-quote-action="mindmap"]').click()
  await page.waitForTimeout(45)
  // While the 200ms save RPC is still in flight, user selects a different phrase in the same conversation!
  await selectTextInNode(chatRow, 'EdgeRightToken omega conclusion')
  await expect(toolbar).toBeVisible()
  // Wait for the earlier 200ms save RPC to finish and verify it did NOT wipe out the new selection or close the capsule!
  await page.waitForTimeout(260)
  await expect(toolbar).toBeVisible()
  assert.equal(
    await page.evaluate(() => window.getSelection()?.toString() || ''),
    'EdgeRightToken omega conclusion',
    'Stale async MindMap save completion must NOT clear a newer user selection',
  )
  await page.evaluate(() => {
    window.__apiDelayMs = 0
    window.getSelection()?.removeAllRanges()
    document.dispatchEvent(new Event('selectionchange'))
  })
  await expect(toolbar).toHaveCount(0)

  // 8C: ReplyPreview ReplyHoverCard Portal immediately vanishes on data-presentation change, ancestor [inert], or pointerdown
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'employee:aster', messageId: 'msg-target-42' },
      }),
    )
  })
  await expect(replyBtn).toBeVisible()
  await replyBtn.hover()
  await expect(hoverCard).toBeVisible({ timeout: 2000 })
  await page.evaluate(() => {
    document.documentElement.dataset.presentation = 'library'
  })
  await expect(hoverCard).toHaveCount(0)

  await page.evaluate(() => {
    document.documentElement.dataset.presentation = 'messages'
  })
  await page.mouse.move(5, 5)
  await replyBtn.hover()
  await expect(hoverCard).toBeVisible({ timeout: 2000 })
  await page.evaluate(() => {
    document.querySelector('.message-view')?.setAttribute('inert', '')
  })
  await expect(hoverCard).toHaveCount(0)
  await page.evaluate(() => {
    document.querySelector('.message-view')?.removeAttribute('inert')
  })

  await page.mouse.move(5, 5)
  await replyBtn.hover()
  await expect(hoverCard).toBeVisible({ timeout: 2000 })
  await page.evaluate(() => {
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
  })
  await expect(hoverCard).toHaveCount(0)
  await page.mouse.move(5, 5)

  // 8D: ChannelConversation reveal() closes open drawer on alreadyVisibleInStream & cleans pendingTraceFlash on error; PrivateConversation releases ui.jump on queued/interrupted items
  await page.evaluate(() => window.__setShowChannelStage(true))
  const liveChan = page.locator('.channel-conversation[aria-label="Channel Live Frontier Channel"]')
  await expect(liveChan.locator('[data-chat-item="chan-stream-1"]')).toBeVisible()

  // First jump to off-stream post -> opens contextDrawer
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'channel:chan-live', messageId: 'chan-offstream-99' },
      }),
    )
  })
  await expect(liveChan.locator('.channel-post-detail')).toBeVisible()

  // Now jump to chan-stream-1 (alreadyVisibleInStream === true) -> must close contextDrawer and flash in-stream item!
  await page.evaluate(() => {
    window.__markPendingTraceFlash('channel:chan-live', 'chan-stream-1')
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'channel:chan-live', messageId: 'chan-stream-1' },
      }),
    )
  })
  await expect(liveChan.locator('.channel-post-detail')).toHaveCount(0)
  await expect(liveChan.locator('[data-chat-item="chan-stream-1"]')).toHaveAttribute('data-trace-flash', 'true')

  // Jump to chan-err-500 (channel.post throws) -> must consumePendingTraceFlash & release ui.jump
  await page.evaluate(() => {
    window.__markPendingTraceFlash('channel:chan-live', 'chan-err-500')
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'channel:chan-live', messageId: 'chan-err-500' },
      }),
    )
  })
  await expect.poll(() => page.evaluate(() => window.__getJumpState())).toBeNull()
  assert.equal(
    await page.evaluate(() => window.__consumePendingTraceFlash('channel:chan-live', 'chan-err-500')),
    false,
    'Failed channel.post reveal must consume pending trace flash immediately',
  )
  await page.evaluate(() => window.__setShowChannelStage(false))

  // Mount PrivateConversation (employee:nova) and verify queued (local) & interrupted (remote around) jumps release ui.jump immediately
  await page.evaluate(() => window.__setShowPrivateStage(true))
  await expect(page.locator('[data-chat-item="dm-visible-1"]')).toBeVisible()

  await page.evaluate(() => {
    window.__markPendingTraceFlash('employee:nova', 'dm-queued-hidden')
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'employee:nova', messageId: 'dm-queued-hidden' },
      }),
    )
  })
  await expect.poll(() => page.evaluate(() => window.__getJumpState())).toBeNull()
  assert.equal(
    await page.evaluate(() => window.__consumePendingTraceFlash('employee:nova', 'dm-queued-hidden')),
    false,
    'Local queued (filtered) DM jump must consume pending trace flash and release ui.jump',
  )

  await page.evaluate(() => {
    window.__markPendingTraceFlash('employee:nova', 'dm-interrupted-remote')
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'employee:nova', messageId: 'dm-interrupted-remote' },
      }),
    )
  })
  await expect.poll(() => page.evaluate(() => window.__getJumpState())).toBeNull()
  assert.equal(
    await page.evaluate(() => window.__consumePendingTraceFlash('employee:nova', 'dm-interrupted-remote')),
    false,
    'Remote interrupted (filtered) DM jump must consume pending trace flash and release ui.jump',
  )
  await page.evaluate(() => window.__setShowPrivateStage(false))

  console.log('PASS 8: Round 6 async race & lifecycle guards (Cmd+K 135ms reopen & theme rollback, QuoteSelection selectionEpochRef, ReplyHoverCard surface invalidation, Channel & Private jump release) verified')

  // --- CHECK 9: Cross-View Keep-Alive Isolation (MessageMenu Portal Cleanup & No Hidden Focus Theft, Hidden Modal Non-Blocking Cmd+K/Cmd+1-3, Zero Cmd+F / Escape Hijack from Hidden Conversations) ---
  await page.evaluate(() => {
    window.__calls = []
    window.__privateCloseCount = 0
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 1 })
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShowChannelStage(true)
    window.__setShowPrivateStage(true)
    window.__setShowHomeShell(true)
  })
  await expect(liveChan.locator('[data-chat-item="chan-stream-1"]')).toBeVisible()
  await expect(page.locator('[data-chat-item="dm-visible-1"]')).toBeVisible()

  // 9A: MessageMenu immediately closes on view switch & shell:overlay-open without stealing focus back onto hidden trigger
  const chanOptionsBtn = liveChan.locator('button[aria-label="Channel options"]')
  await chanOptionsBtn.click()
  const chanMenu = page.locator('.channel-options-menu[role="menu"]')
  await expect(chanMenu).toBeVisible()

  await page.evaluate(() => {
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', employee: 'nova', revision: 2 })
  })
  await expect(chanMenu).toHaveCount(0)
  const stoleHiddenFocus = await page.evaluate(
    () => document.activeElement?.getAttribute('aria-label') === 'Channel options',
  )
  assert.equal(stoleHiddenFocus, false, 'Unmounting MessageMenu must not focus a trigger inside hidden .message-view')

  // Restore messages view, reopen MessageMenu, and verify shell:overlay-open closes it immediately
  await page.evaluate(() => {
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 3 })
  })
  await chanOptionsBtn.click()
  await expect(chanMenu).toBeVisible()
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('shell:overlay-open'))
  })
  await expect(chanMenu).toHaveCount(0)

  // 9B: Open ChannelConversation drawer + inject [aria-modal="true"] inside .message-view, then hide .message-view -> drawer auto-closes & Cmd+K / Cmd+3 are NOT blocked!
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'channel:chan-live', messageId: 'chan-offstream-99' },
      }),
    )
    window.__setInjectHiddenModal(true)
  })
  await expect(liveChan.locator('.channel-post-detail')).toBeVisible()
  assert.equal(await page.evaluate(() => window.__hasVisibleModalDialog()), true, 'Visible modal in active view is detected')

  // Switch to Library while keeping .message-view mounted with hidden=true
  await page.evaluate(() => {
    window.__calls = []
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', employee: 'nova', revision: 4 })
  })
  await expect(liveChan.locator('.channel-post-detail')).toHaveCount(0)
  assert.equal(
    await page.evaluate(() => Boolean(document.getElementById('frozen-hidden-modal'))),
    true,
    'Frozen modal node remains mounted inside .message-view[hidden]',
  )
  assert.equal(
    await page.evaluate(() => window.__hasVisibleModalDialog()),
    false,
    'hasVisibleModalDialog must ignore [aria-modal="true"] inside hidden/inert/frozen views',
  )

  // Cmd/Ctrl+K must open HomeView spotlight cleanly despite hidden [aria-modal="true"]!
  const modKeyName = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.press(modKeyName + '+k')
  const homeSpotlight = page.locator('.home .spotlight-dialog[role="dialog"], .spotlight-dialog[role="dialog"]')
  await expect(homeSpotlight.first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(homeSpotlight).toHaveCount(0)

  // Cmd/Ctrl+3 must trigger TeamViews view.select { id: 'plan' } despite hidden [aria-modal="true"]!
  await page.keyboard.press(modKeyName + '+3')
  await expect
    .poll(() =>
      page.evaluate(() => window.__calls.some((c) => c.cmd === 'view.select' && c.args?.id === 'plan')),
    )
    .toBe(true)

  // 9C: Open ConversationSearch in Messages, then switch to Library/Mission -> hidden ConversationSearch, ChannelConversation & PrivateConversation must NOT hijack Cmd+F or Escape!
  await page.evaluate(() => {
    window.__setInjectHiddenModal(false)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 5 })
  })
  await page.keyboard.press(modKeyName + '+f')
  await expect(page.locator('.conversation-search')).toBeVisible()
  // Close ChannelConversation's search bar while in messages view so we can prove Cmd+F in Library does NOT reopen it
  if ((await liveChan.locator('button[aria-label="Close search"]').count()) > 0) {
    await liveChan.locator('button[aria-label="Close search"]').click()
  }
  await expect(liveChan.locator('.channel-feed-search')).toHaveCount(0)

  // Switch away to Library with ConversationSearch still open inside .message-view[hidden]
  await page.evaluate(() => {
    window.__privateCloseCount = 0
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', employee: 'nova', revision: 6 })
  })
  const backgroundKeyProbe = await page.evaluate((isMac) => {
    const cmdF = new KeyboardEvent('keydown', {
      key: 'f',
      metaKey: isMac,
      ctrlKey: !isMac,
      bubbles: true,
      cancelable: true,
    })
    window.dispatchEvent(cmdF)
    const esc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    window.dispatchEvent(esc)
    return {
      cmdFPrevented: cmdF.defaultPrevented,
      escPrevented: esc.defaultPrevented,
      privateCloseCount: window.__privateCloseCount,
      channelSearchMounted: Boolean(document.querySelector('.channel-feed-search')),
    }
  }, process.platform === 'darwin')
  assert.equal(backgroundKeyProbe.cmdFPrevented, false, 'Hidden conversations must NOT hijack Cmd/Ctrl+F in Library/Mission')
  assert.equal(backgroundKeyProbe.escPrevented, false, 'Hidden ConversationSearch / PrivateConversation must NOT hijack Escape in Library/Mission')
  assert.equal(backgroundKeyProbe.privateCloseCount, 0, 'Hidden PrivateConversation must NOT invoke onClose on Escape')
  assert.equal(backgroundKeyProbe.channelSearchMounted, false, 'Hidden ChannelConversation must NOT open search bar on Cmd/Ctrl+F')

  await page.evaluate(() => {
    window.__setShowHomeShell(false)
    window.__setShowChannelStage(false)
    window.__setShowPrivateStage(false)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
  })

  console.log('PASS 9: Cross-view keep-alive isolation (MessageMenu portal auto-close & focus guard, hidden modal non-blocking Cmd+K/Cmd+1-3, zero Cmd+F/Escape hijack) verified')

  // --- CHECK 10: MessageSelectionBar Top-Modal & Hidden Escape Guard, AgentLivePeekDrawer & LivePresenceBar Hidden Shutdown, and MessageWorkspace Portal Auto-Close ---
  await page.evaluate(() => {
    window.__calls = []
    window.__setForwardState(null)
    window.__setLibraryState(null)
    window.__setSelectionState(null)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 10 })
    window.__setShowPrivateStage(true)
    window.__setShowHomeShell(true)
  })
  await expect(page.locator('[data-chat-item="dm-visible-1"]')).toBeVisible()

  // 10A: MessageSelectionBar must NOT swallow Escape meant for ForwardMessageDialog or Cmd+K, and must NOT intercept Escape when hidden
  await page.evaluate(() => {
    window.__setSelectionState({ conversation: 'employee:nova', ids: ['dm-visible-1'] })
  })
  const selectionBar = page.locator('.message-selection-bar')
  await expect(selectionBar).toBeVisible()

  // Click Forward in MessageSelectionBar -> opens ForwardMessageDialog (MessageWorkspace)
  await selectionBar.locator('button[aria-label="Forward selected messages"]').click()
  const forwardDialog = page.locator('.message-forward-dialog[aria-modal="true"]')
  await expect(forwardDialog).toBeVisible()

  // First Escape closes ForwardMessageDialog WITHOUT clearing MessageSelectionBar!
  await page.keyboard.press('Escape')
  await expect(forwardDialog).toHaveCount(0)
  await expect(selectionBar).toBeVisible()
  assert.equal(
    await page.evaluate(() => window.__getSelectionState()?.ids?.length ?? 0),
    1,
    'First Escape must close ForwardMessageDialog without MessageSelectionBar swallowing it',
  )

  // Open Cmd+K while MessageSelectionBar is active -> first Escape closes Cmd+K WITHOUT clearing MessageSelectionBar!
  await page.keyboard.press(modKeyName + '+k')
  const spotlight10 = page.locator('.spotlight-dialog[role="dialog"]').first()
  await expect(spotlight10).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(spotlight10).toHaveCount(0)
  await expect(selectionBar).toBeVisible()

  // Mount GroupConversation (without PrivateConversation) with active MessageSelectionBar, then switch to Library (.message-view[hidden]) -> Escape must NOT be intercepted!
  await page.evaluate(() => {
    window.__setShowPrivateStage(false)
    window.__setShowGroupStage(true)
    window.__setSelectionState({ conversation: 'group:lab-group', ids: ['grp-msg-plain'] })
  })
  await expect(selectionBar).toBeVisible()
  await page.evaluate(() => {
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', chatId: 'lab-group', revision: 11 })
  })
  const hiddenSelEsc = await page.evaluate(() => {
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    window.dispatchEvent(ev)
    return {
      prevented: ev.defaultPrevented,
      stillSelected: window.__getSelectionState()?.ids?.length ?? 0,
    }
  })
  assert.equal(hiddenSelEsc.prevented, false, 'Hidden MessageSelectionBar must NOT preventDefault on Escape in Library')
  assert.equal(hiddenSelEsc.stillSelected, 1, 'Hidden MessageSelectionBar must preserve selection while in Library')

  // Return to messages -> pressing Escape now clears MessageSelectionBar cleanly!
  await page.evaluate(() => {
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 12 })
  })
  await expect(selectionBar).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(selectionBar).toHaveCount(0)
  await page.evaluate(() => {
    window.__setShowGroupStage(false)
    window.__setShowPrivateStage(true)
  })
  await expect(page.locator('[data-chat-item="dm-visible-1"]')).toBeVisible()

  // 10B: AgentLivePeekDrawer & LivePresenceBar auto-close on view hide, stop background session:* polling, and do NOT hijack Escape
  await page.locator('[data-private-peek-toggle="true"]').click()
  await expect(page.locator('.agent-peek-overlay')).toBeVisible()
  await page.locator('[data-presence-probe="true"] .live-presence-trigger, [data-presence-probe="true"] button').first().click()
  await expect(page.locator('[data-presence-probe="true"] .live-presence-popover')).toBeVisible()

  // While peek drawer is open, Cmd+K Escape must close Cmd+K first without closing AgentLivePeekDrawer!
  await page.keyboard.press(modKeyName + '+k')
  await expect(spotlight10).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(spotlight10).toHaveCount(0)
  await expect(page.locator('.agent-peek-overlay')).toBeVisible()

  // Now switch away to Library -> both AgentLivePeekDrawer and LivePresenceBar popover must immediately close & stop polling!
  await page.evaluate(() => {
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', employee: 'nova', revision: 13 })
    window.__calls = []
  })
  await expect(page.locator('.agent-peek-overlay')).toHaveCount(0)
  await expect(page.locator('[data-presence-probe="true"] .live-presence-popover')).toHaveCount(0)

  await page.evaluate(() => {
    window.__emitAgentEvent({ channel: 'session:turn-start', payload: { cardId: 'nova', sessionId: 'sess-nova' } })
  })
  await page.waitForTimeout(160)
  const bgTranscriptPolls = await page.evaluate(
    () => window.__calls.filter((c) => c.cmd === 'session.transcript').length,
  )
  assert.equal(bgTranscriptPolls, 0, 'Hidden/closed AgentLivePeekDrawer must issue 0 background session.transcript polls')

  const hiddenPeekEsc = await page.evaluate(() => {
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    window.dispatchEvent(ev)
    return ev.defaultPrevented
  })
  assert.equal(hiddenPeekEsc, false, 'Hidden AgentLivePeekDrawer / LivePresenceBar must NOT hijack Escape')

  // 10C: MessageWorkspace (MessageLibrary) body Portal auto-closes with zero occlusion & zero hidden focus theft when switching to Library
  await page.evaluate(() => {
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 14 })
    window.__setLibraryState({ conversation: 'employee:nova' })
  })
  const workspaceOverlay = page.locator('.message-workspace-overlay')
  await expect(workspaceOverlay).toBeVisible()

  // Simulate clicking "Open in Library" inside MessageLibrary -> presentation flips to 'library' & .message-view becomes hidden
  await page.evaluate(() => {
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', employee: 'nova', revision: 15 })
  })
  await expect(workspaceOverlay).toHaveCount(0)
  assert.equal(
    await page.evaluate(() => window.__getLibraryState()),
    null,
    'MessageWorkspace / MessageLibrary must auto-close library state when leaving messages view',
  )
  assert.equal(
    await page.evaluate(() => Boolean(document.activeElement?.closest('.message-view'))),
    false,
    'Closing MessageWorkspace on view switch must NOT steal focus back into hidden .message-view',
  )

  await page.evaluate(() => {
    window.__setShowHomeShell(false)
    window.__setShowPrivateStage(false)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
  })

  console.log('PASS 10: MessageSelectionBar modal/hidden Escape guard, AgentLivePeekDrawer & LivePresenceBar hidden shutdown, and MessageWorkspace portal auto-close verified')

  // --- CHECK 11: QuoteSelection Modal Shield & Escape Priority + OS Window/Tab Hide (visibilityState === 'hidden') Stateful Persistence vs. In-App View Switch ---
  await page.evaluate(() => {
    window.__calls = []
    window.__setForwardState(null)
    window.__setLibraryState(null)
    window.__setSelectionState(null)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 16 })
    window.__setShowHomeShell(true)
    window.__setShowChannelStage(true)
    window.__setShowPrivateStage(true)
  })
  await expect(chatRow).toBeVisible()

  // 11A: Select text so QuoteSelection capsule opens -> verify zIndex < 500 -> open Cmd+K & ForwardMessageDialog -> capsule immediately unmounts & first Escape closes modal directly!
  await selectTextInNode(chatRow, 'crucial falsification metric')
  await expect(toolbar).toBeVisible()
  const quoteZIndex = await toolbar.evaluate((el) => Number(getComputedStyle(el).zIndex) || 0)
  assert.ok(quoteZIndex > 0 && quoteZIndex < 500, 'QuoteSelection z-index must sit strictly below modal backdrops (< 500), got ' + quoteZIndex)

  await page.keyboard.press(modKeyName + '+k')
  const spotlight11 = page.locator('.spotlight-dialog[role="dialog"]').first()
  await expect(spotlight11).toBeVisible()
  await expect(toolbar).toHaveCount(0)

  // Even if selectionchange fires while modal is open, QuoteSelection must stay suppressed
  await page.evaluate(() => document.dispatchEvent(new Event('selectionchange')))
  await page.waitForTimeout(40)
  await expect(toolbar).toHaveCount(0)

  // First Escape must close Cmd+K directly without being swallowed by QuoteSelection!
  await page.keyboard.press('Escape')
  await expect(spotlight11).toHaveCount(0)

  // Test portal modal without shell:overlay-open (ForwardMessageDialog via MutationObserver)
  await selectTextInNode(chatRow, 'crucial falsification metric')
  await expect(toolbar).toBeVisible()
  await page.evaluate(() => {
    window.__setForwardState({
      messages: [{ conversation: 'employee:aster', id: 'msg-quote-1' }],
      text: 'crucial falsification metric',
      images: 0,
    })
  })
  const forwardDialog11 = page.locator('.message-forward-dialog[aria-modal="true"]')
  await expect(forwardDialog11).toBeVisible()
  await expect(toolbar).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(forwardDialog11).toHaveCount(0)

  // Clear browser selection cleanly
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges()
    document.dispatchEvent(new Event('selectionchange'))
  })

  // 11B: OS window minimize / browser tab switch (document.visibilityState === 'hidden') MUST preserve MessageWorkspace, ChannelPostDetail drawer & AgentLivePeekDrawer!
  await page.locator('[data-private-peek-toggle="true"]').click()
  await expect(page.locator('.agent-peek-overlay')).toBeVisible()
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'channel:chan-live', messageId: 'chan-offstream-99' },
      }),
    )
    window.__setLibraryState({ conversation: 'employee:nova' })
  })
  await expect(liveChan.locator('.channel-post-detail')).toBeVisible()
  await expect(workspaceOverlay).toBeVisible()
  const libSearchInput = workspaceOverlay.locator('.message-library-search input')
  await libSearchInput.fill('keep-my-draft')

  // Simulate OS window minimize / Cmd+Tab / browser tab switch: document.visibilityState === 'hidden'
  await page.evaluate(() => {
    window.__calls = []
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.waitForTimeout(60)
  await expect(workspaceOverlay).toBeVisible()
  assert.equal(await libSearchInput.inputValue(), 'keep-my-draft', 'MessageWorkspace input state must survive OS window/tab hide')
  assert.notEqual(await page.evaluate(() => window.__getLibraryState()), null, 'MessageWorkspace must NOT call onClose on OS visibilityState === hidden')
  await expect(liveChan.locator('.channel-post-detail')).toBeVisible()
  await expect(page.locator('.agent-peek-overlay')).toBeVisible()

  // While OS-hidden, AgentLivePeekDrawer pauses session.transcript polling, then catches up on visibilityState === 'visible'!
  await page.evaluate(() => {
    window.__calls = []
    window.__emitAgentEvent({ channel: 'session:turn-start', payload: { cardId: 'nova', sessionId: 'sess-nova' } })
  })
  await page.waitForTimeout(160)
  assert.equal(
    await page.evaluate(() => window.__calls.filter((c) => c.cmd === 'session.transcript').length),
    0,
    'AgentLivePeekDrawer must pause transcript polling while OS window is hidden',
  )

  await page.evaluate(() => {
    delete document.visibilityState
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect
    .poll(() => page.evaluate(() => window.__calls.filter((c) => c.cmd === 'session.transcript').length))
    .toBeGreaterThanOrEqual(1)
  await expect(workspaceOverlay).toBeVisible()
  await expect(liveChan.locator('.channel-post-detail')).toBeVisible()
  await expect(page.locator('.agent-peek-overlay')).toBeVisible()

  // Now perform IN-APP view switch to Library (.message-view[hidden] + data-presentation = 'library') -> all three immediately close with zero occlusion!
  await page.evaluate(() => {
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', employee: 'nova', revision: 17 })
  })
  await expect(workspaceOverlay).toHaveCount(0)
  await expect(liveChan.locator('.channel-post-detail')).toHaveCount(0)
  await expect(page.locator('.agent-peek-overlay')).toHaveCount(0)

  await page.evaluate(() => {
    window.__setShowHomeShell(false)
    window.__setShowChannelStage(false)
    window.__setShowPrivateStage(false)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
  })

  console.log('PASS 11: QuoteSelection modal shield & Escape priority + OS visibilityState === "hidden" stateful preservation vs. in-app view hide verified')

  // --- CHECK 12: Pass 15 GroupConversation & PrivateConversation Jump Switch/Unmount Cleanup, Handoff Idempotent rAF Lifecycle, and Playbooks/Mention Popover Auto-Close Guards ---
  await page.evaluate(() => {
    window.__calls = []
    window.__setJumpState(null)
    window.__setGroupStageId('lab-group')
    window.__setShowGroupStage(true)
    window.__setShowPrivateStage(false)
    window.__setShowHomeShell(true)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 18 })
  })
  const groupStageLab = page.locator('.group-conversation[data-group-id="lab-group"]')
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toBeVisible()

  // 12A: Switch-group & unmount within 2.4s must immediately clear stale ui.jump without re-jumping on return, while preserving fresh cross-group jumps!
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'group:lab-group', messageId: 'grp-msg-decision' },
      }),
    )
  })
  await expect.poll(() => page.evaluate(() => window.__getJumpState()?.id)).toBe('grp-msg-decision')
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toHaveAttribute('data-message-jump', 'true')

  // Switch group to seminar-group within 2.4s -> stale lab-group ui.jump MUST be cleared immediately!
  await page.evaluate(() => window.__setGroupStageId('seminar-group'))
  const groupStageSem = page.locator('.group-conversation[data-group-id="seminar-group"]')
  await expect(groupStageSem.locator('[data-chat-item="sem-msg-1"]')).toBeVisible()
  assert.equal(
    await page.evaluate(() => window.__getJumpState()),
    null,
    'Switching group within 2.4s must deterministically clear previous group ui.jump',
  )

  // Switch back to lab-group within 2.4s -> MUST NOT re-trigger duplicate jump!
  await page.evaluate(() => window.__setGroupStageId('lab-group'))
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toBeVisible()
  assert.equal(
    await groupStageLab.locator('[data-chat-item="grp-msg-decision"]').getAttribute('data-message-jump'),
    null,
    'Returning to lab-group within 2.4s must NOT re-highlight stale jump target',
  )

  // Unmount GroupConversation within 2.4s -> must also immediately clear ui.jump!
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'group:lab-group', messageId: 'grp-msg-decision' },
      }),
    )
  })
  await expect.poll(() => page.evaluate(() => window.__getJumpState()?.id)).toBe('grp-msg-decision')
  await page.evaluate(() => window.__setShowGroupStage(false))
  assert.equal(
    await page.evaluate(() => window.__getJumpState()),
    null,
    'Unmounting GroupConversation within 2.4s must clear ui.jump',
  )

  // Remount lab-group -> zero duplicate jump; then dispatch a FRESH cross-group jump to seminar-group while leaving lab-group -> fresh jump MUST execute!
  await page.evaluate(() => window.__setShowGroupStage(true))
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toBeVisible()
  assert.equal(
    await groupStageLab.locator('[data-chat-item="grp-msg-decision"]').getAttribute('data-message-jump'),
    null,
    'Remounting GroupConversation must NOT re-trigger cleared jump',
  )
  await page.evaluate(() => {
    window.__setJumpState({ conversation: 'group:seminar-group', id: 'sem-msg-1' })
    window.__setGroupStageId('seminar-group')
  })
  await expect(groupStageSem.locator('[data-chat-item="sem-msg-1"]')).toHaveAttribute('data-message-jump', 'true')
  await page.evaluate(() => window.__setGroupStageId('lab-group'))
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toBeVisible()
  assert.equal(await page.evaluate(() => window.__getJumpState()), null)

  // PrivateConversation parity: jump in employee:nova, then switch shellView.employee away to 'aster' within 2.4s while keeping PrivateConversation warm-mounted -> ui.jump must clear immediately!
  await page.evaluate(() => window.__setShowPrivateStage(true))
  await expect(page.locator('[data-chat-item="dm-visible-1"]')).toBeVisible()
  await page.evaluate(() => {
    window.__setJumpState({ conversation: 'employee:nova', id: 'dm-visible-1' })
  })
  await expect(page.locator('[data-chat-item="dm-visible-1"]')).toHaveAttribute('data-message-jump', 'true')
  await page.evaluate(() => {
    window.__setShellView({ kind: 'messages', employee: 'aster', revision: 19 })
  })
  assert.equal(
    await page.evaluate(() => window.__getJumpState()),
    null,
    'Switching active employee on warm-mounted PrivateConversation within 2.4s must clear ui.jump',
  )
  await page.evaluate(() => {
    window.__setShowPrivateStage(false)
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 20 })
  })

  // 12B: Handoff button idempotency (rapid double-click & already-open @ menu keep menu open) + rAF cancellation on group switch / surface hide!
  const decisionRow = groupStageLab.locator('[data-chat-item="grp-msg-decision"]')
  await decisionRow.hover()
  await decisionRow.locator('.message-options-trigger').click()
  await page.locator('[data-message-action="handoff"]').click()
  const mentionMenu = groupStageLab.locator('.group-mention-menu')
  await expect(mentionMenu).toBeVisible()

  // Trigger Handoff while @ mention menu is ALREADY open (via contextmenu + programmatic .click() so no pointerdown closes it beforehand) AND synchronous double-invoke -> menu MUST stay open!
  await decisionRow.evaluate((el) => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 180, clientY: 180 }))
  })
  await expect(page.locator('[data-message-action="handoff"]')).toBeVisible()
  await expect(mentionMenu).toBeVisible()
  await page.evaluate(() => {
    const btn = document.querySelector('[data-message-action="handoff"]')
    btn?.click()
    btn?.click()
  })
  await page.waitForTimeout(40)
  await expect(mentionMenu).toBeVisible()

  // Close @ menu via outside pointerdown -> verifies mentionMenu outside-click auto-close!
  await groupStageLab.locator('.group-transcript').click({ position: { x: 12, y: 12 } })
  await expect(mentionMenu).toHaveCount(0)

  // Same-frame Handoff + immediate group switch before rAF runs -> handoffRafRef MUST cancel and NOT open @ menu in seminar-group!
  await decisionRow.hover()
  await decisionRow.locator('.message-options-trigger').click()
  await page.evaluate(() => {
    const handoffBtn = document.querySelector('[data-message-action="handoff"]')
    handoffBtn?.click()
    window.__setGroupStageId('seminar-group')
  })
  await expect(groupStageSem.locator('[data-chat-item="sem-msg-1"]')).toBeVisible()
  await page.waitForTimeout(40)
  await expect(groupStageSem.locator('.group-mention-menu')).toHaveCount(0)
  await page.evaluate(() => window.__setGroupStageId('lab-group'))
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toBeVisible()

  // 12C: playbooksOpen Templates popover auto-close guards (outside click, Escape priority over reply banner, modal shield, group switch, in-app view hide) vs. OS visibilityState === 'hidden' preservation!
  const playbooksTrigger = groupStageLab.locator('[data-group-playbooks-trigger="true"]')
  const playbooksMenu = groupStageLab.locator('[data-group-playbooks-menu="true"]')

  // Outside click closes playbooksMenu
  await playbooksTrigger.click()
  await expect(playbooksMenu).toBeVisible()
  await groupStageLab.locator('.group-transcript').click({ position: { x: 12, y: 12 } })
  await expect(playbooksMenu).toHaveCount(0)

  // Escape closes playbooksMenu first WITHOUT cancelling active group reply banner!
  await decisionRow.hover()
  await decisionRow.locator('button[aria-label="Quick reply"]').click()
  await expect(groupStageLab.locator('.group-replying')).toBeVisible()
  await playbooksTrigger.click()
  await expect(playbooksMenu).toBeVisible()
  await groupStageLab.locator('textarea[aria-label="Group message"]').focus()
  await page.keyboard.press('Escape')
  await expect(playbooksMenu).toHaveCount(0)
  await expect(groupStageLab.locator('.group-replying')).toBeVisible()

  // Opening Cmd+K auto-closes playbooksMenu and first Escape closes Cmd+K directly
  await playbooksTrigger.click()
  await expect(playbooksMenu).toBeVisible()
  await page.keyboard.press(modKeyName + '+k')
  const spotlight12 = page.locator('.spotlight-dialog[role="dialog"]').first()
  await expect(spotlight12).toBeVisible()
  await expect(playbooksMenu).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(spotlight12).toHaveCount(0)

  // OS window hide (document.visibilityState === 'hidden') MUST preserve playbooksOpen, whereas group switch & in-app view hide MUST auto-close it!
  await playbooksTrigger.click()
  await expect(playbooksMenu).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.waitForTimeout(40)
  await expect(playbooksMenu).toBeVisible()
  await page.evaluate(() => {
    delete document.visibilityState
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })

  // Group switch auto-closes playbooksMenu
  await page.evaluate(() => window.__setGroupStageId('seminar-group'))
  await expect(groupStageSem.locator('[data-group-playbooks-menu="true"]')).toHaveCount(0)
  await page.evaluate(() => window.__setGroupStageId('lab-group'))
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toBeVisible()

  // In-app view switch (.message-view[hidden] + data-presentation = 'library') auto-closes playbooksMenu and never hijacks Escape
  await playbooksTrigger.click()
  await expect(playbooksMenu).toBeVisible()
  await page.evaluate(() => {
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', chatId: 'lab-group', revision: 21 })
  })
  await expect(playbooksMenu).toHaveCount(0)
  const hiddenPlaybookEsc = await page.evaluate(() => {
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    window.dispatchEvent(ev)
    return ev.defaultPrevented
  })
  assert.equal(hiddenPlaybookEsc, false, 'Hidden GroupComposer must NOT intercept Escape in Library')

  await page.evaluate(() => {
    window.__setShowHomeShell(false)
    window.__setShowGroupStage(false)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
  })

  console.log('PASS 12: GroupConversation & PrivateConversation jump switch/unmount cleanup, idempotent Handoff rAF lifecycle, and Templates/Mention popover auto-close guards verified')

  // --- CHECK 13: Pass 16 Hidden Keep-Alive Deferred ui.jump Convergence (Group/Channel/Private), .messenger-menu + Templates/@ Escape Layering, and Blurred Dropdown Escape Priority Inside MessageWorkspace ---
  await page.evaluate(() => {
    window.__calls = []
    window.__setJumpState(null)
    window.__setGroupStageId('lab-group')
    window.__setShowGroupStage(true)
    window.__setShowChannelStage(true)
    window.__setShowPrivateStage(true)
    window.__setShowHomeShell(true)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 30 })
  })
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toBeVisible()
  await expect(liveChan.locator('[data-chat-item="chan-stream-1"]')).toBeVisible()
  await expect(page.locator('[data-chat-item="dm-visible-1"]')).toBeVisible()

  // 13A-1: GroupConversation inside .message-view[hidden] must NOT pre-consume cross-view ui.jump or trace flash until unhidden!
  await page.evaluate(() => {
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', employee: 'nova', revision: 31 })
  })
  await page.waitForTimeout(30)
  await page.evaluate(() => {
    window.__markPendingTraceFlash('group:lab-group', 'grp-msg-decision')
    window.__setJumpState({ conversation: 'group:lab-group', id: 'grp-msg-decision' })
  })
  await page.waitForTimeout(70)
  assert.equal(
    await page.evaluate(() => window.__getJumpState()?.id),
    'grp-msg-decision',
    'Hidden GroupConversation must preserve incoming cross-view ui.jump until visible',
  )
  assert.equal(
    await page.evaluate(() => document.querySelector('[data-chat-item="grp-msg-decision"]')?.getAttribute('data-trace-flash') ?? null),
    null,
    'Hidden GroupConversation must NOT pre-consume trace flash on 0x0 container',
  )
  await page.evaluate(() => {
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 32 })
  })
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toHaveAttribute('data-message-jump', 'true')
  await expect(groupStageLab.locator('[data-chat-item="grp-msg-decision"]')).toHaveAttribute('data-trace-flash', 'true')
  await page.evaluate(() => window.__setJumpState(null))

  // 13A-2: ChannelConversation inside .message-view[hidden] must NOT clear ui.jump in .finally() or pre-consume trace flash until unhidden!
  await page.evaluate(() => {
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', employee: 'nova', revision: 33 })
  })
  await page.waitForTimeout(30)
  await page.evaluate(() => {
    window.__markPendingTraceFlash('channel:chan-live', 'chan-stream-1')
    window.__setJumpState({ conversation: 'channel:chan-live', id: 'chan-stream-1' })
  })
  await page.waitForTimeout(70)
  assert.equal(
    await page.evaluate(() => window.__getJumpState()?.id),
    'chan-stream-1',
    'Hidden ChannelConversation must NOT clear incoming cross-view ui.jump before unhide',
  )
  assert.equal(
    await page.evaluate(() => document.querySelector('[data-chat-item="chan-stream-1"]')?.getAttribute('data-trace-flash') ?? null),
    null,
    'Hidden ChannelConversation must NOT pre-consume trace flash while hidden',
  )
  await page.evaluate(() => {
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 34 })
  })
  await expect(liveChan.locator('[data-chat-item="chan-stream-1"]')).toHaveAttribute('data-message-jump', 'true')
  await expect(liveChan.locator('[data-chat-item="chan-stream-1"]')).toHaveAttribute('data-trace-flash', 'true')
  await expect.poll(() => page.evaluate(() => window.__getJumpState())).toBeNull()

  // 13A-3: PrivateConversation inside .message-view[hidden] (even with view.employee === 'nova') must NOT pre-consume ui.jump until unhidden!
  await page.evaluate(() => {
    window.__setMessageViewHidden(true)
    document.documentElement.dataset.presentation = 'library'
    window.__setShellView({ kind: 'library', employee: 'nova', revision: 35 })
  })
  await page.waitForTimeout(30)
  await page.evaluate(() => {
    window.__markPendingTraceFlash('employee:nova', 'dm-visible-1')
    window.__setJumpState({ conversation: 'employee:nova', id: 'dm-visible-1' })
  })
  await page.waitForTimeout(70)
  assert.equal(
    await page.evaluate(() => window.__getJumpState()?.id),
    'dm-visible-1',
    'Hidden PrivateConversation must preserve incoming cross-view ui.jump until visible',
  )
  assert.equal(
    await page.evaluate(() => document.querySelector('[data-chat-item="dm-visible-1"]')?.getAttribute('data-trace-flash') ?? null),
    null,
    'Hidden PrivateConversation must NOT pre-consume trace flash while hidden',
  )
  await page.evaluate(() => {
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
    window.__setShellView({ kind: 'messages', employee: 'nova', revision: 36 })
  })
  await expect(page.locator('[data-chat-item="dm-visible-1"]')).toHaveAttribute('data-message-jump', 'true')
  await expect(page.locator('[data-chat-item="dm-visible-1"]')).toHaveAttribute('data-trace-flash', 'true')
  await page.evaluate(() => window.__setJumpState(null))

  // 13B: When .messenger-menu is open alongside Templates (playbooksOpen) or @ (mentionMenu), first Escape closes ONLY .messenger-menu!
  await playbooksTrigger.click()
  await expect(playbooksMenu).toBeVisible()
  await decisionRow.evaluate((el) => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 180, clientY: 180 }))
  })
  const contextMessengerMenu = page.locator('.messenger-menu[role="menu"]')
  await expect(contextMessengerMenu).toBeVisible()
  await expect(playbooksMenu).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(contextMessengerMenu).toHaveCount(0)
  await expect(playbooksMenu).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(playbooksMenu).toHaveCount(0)

  // Same check for @ mentionMenu + .messenger-menu
  await groupStageLab.locator('button[aria-label="Mention a member"]').click()
  await expect(mentionMenu).toBeVisible()
  await decisionRow.evaluate((el) => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 180, clientY: 180 }))
  })
  await expect(contextMessengerMenu).toBeVisible()
  await expect(mentionMenu).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(contextMessengerMenu).toHaveCount(0)
  await expect(mentionMenu).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(mentionMenu).toHaveCount(0)

  // 13C: Inside MessageSessionSettings (MessageWorkspace [aria-modal="true"]), blurred open Dropdown closes FIRST on Escape without closing settings modal!
  await page.locator('button[aria-label="Conversation settings"]').click()
  const runtimeSettingsModal = page.locator('.message-runtime-settings[aria-modal="true"]')
  await expect(runtimeSettingsModal).toBeVisible()

  const modelPicker = runtimeSettingsModal.locator('.picker[data-control="model"]')
  await modelPicker.locator('button.ctl').click()
  await expect(modelPicker.locator('> .menu')).toBeVisible()

  // Simulate losing focus from .picker (e.g. clicking non-focusable loading item / disabled row so activeElement is outside .picker)
  await page.evaluate(() => {
    const ctl = document.querySelector('.message-runtime-settings .picker[data-control="model"] button.ctl')
    if (ctl instanceof HTMLElement) ctl.blur()
    const modal = document.querySelector('.message-runtime-settings[aria-modal="true"]')
    if (modal instanceof HTMLElement) {
      modal.tabIndex = -1
      modal.focus()
    }
  })
  const focusInsidePicker = await page.evaluate(() =>
    Boolean(document.activeElement?.closest('.picker')),
  )
  assert.equal(focusInsidePicker, false, 'Focus moved outside .picker before pressing Escape')

  // First Escape MUST close ONLY the Dropdown while keeping Conversation settings modal open!
  await page.keyboard.press('Escape')
  await expect(modelPicker.locator('> .menu')).toHaveCount(0)
  await expect(runtimeSettingsModal).toBeVisible()

  // Second Escape closes Conversation settings modal cleanly!
  await page.keyboard.press('Escape')
  await expect(runtimeSettingsModal).toHaveCount(0)

  await page.evaluate(() => {
    window.__setShowHomeShell(false)
    window.__setShowGroupStage(false)
    window.__setShowChannelStage(false)
    window.__setShowPrivateStage(false)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
  })

  console.log('PASS 13: Hidden keep-alive deferred ui.jump convergence (Group/Channel/Private), .messenger-menu + Templates/@ Escape layering, and blurred Dropdown Escape priority inside MessageWorkspace verified')

  // --- CHECK 14: Pass 17 Channel Repeated-Phrase Non-Zero quoteOffset Loop, saveToMission Protocol Whitelist & Markdown Sanitization, and UTF-16 Surrogate-Safe Truncation ---
  const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

  // 14A: ChannelNewsCard quoteText + repeated phrase 2nd-occurrence non-zero quoteOffset capture & stream/drawer jump-back highlight!
  await page.evaluate(() => {
    window.__setLang('en')
    window.__quotes = []
    window.__replyTargets = []
    window.__studyCards = []
    window.__setJumpState(null)
    window.__setShowChannelStage(true)
    window.__setMessageViewHidden(false)
    document.documentElement.dataset.presentation = 'messages'
  })
  const repeatItem = liveChan.locator('[data-chat-item="chan-repeat-2"]')
  await expect(repeatItem).toBeVisible()
  await expect(repeatItem.locator('.channel-news-body[data-quote-text]')).toBeVisible()

  // Select the SECOND occurrence of "falsification signal" (at UTF-16 offset 69, NOT first occurrence at 9)
  await repeatItem.scrollIntoViewIfNeeded()
  await repeatItem.evaluate((row) => {
    const body = row.querySelector('.channel-news-body')
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const txt = node.nodeValue || ''
      const first = txt.indexOf('falsification signal')
      const second = first >= 0 ? txt.indexOf('falsification signal', first + 1) : -1
      if (second >= 0) {
        const range = document.createRange()
        range.setStart(node, second)
        range.setEnd(node, second + 'falsification signal'.length)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
        return
      }
    }
    throw new Error('Could not locate 2nd repeated phrase in channel-news-body')
  })

  await expect(toolbar).toBeVisible()
  await toolbar.locator('[data-quote-action="mindmap"]').click()
  await expect.poll(() => page.evaluate(() => window.__studyCards.length)).toBe(1)
  const capturedChannelTrace = await page.evaluate(() => window.__studyCards[0]?.trace)
  assert.equal(capturedChannelTrace?.quote, 'falsification signal')
  assert.equal(
    capturedChannelTrace?.quoteOffset,
    69,
    'Selecting 2nd repeated phrase in ChannelNewsCard must persist exact non-zero quoteOffset (69, not 9)',
  )

  // Jump back in-stream to chan-repeat-2 with quoteOffset: 69 -> must highlight the 2nd occurrence at offset 69!
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges()
    if (typeof CSS !== 'undefined' && 'highlights' in CSS) CSS.highlights.delete('agents-message-quote')
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: {
          conversation: 'channel:chan-live',
          messageId: 'chan-repeat-2',
          quote: { text: 'falsification signal', offset: 69 },
        },
      }),
    )
  })
  await expect(repeatItem).toHaveAttribute('data-quote-highlighted', 'true')
  const streamHighlightStart = await page.evaluate(() => {
    const hl = CSS.highlights?.get('agents-message-quote')
    const firstRange = hl ? [...hl.values()][0] : null
    return firstRange ? firstRange.startOffset : -1
  })
  assert.equal(streamHighlightStart, 69, 'In-stream ChannelConversation jump must highlight 2nd occurrence at offset 69')

  // Jump to off-stream chan-offstream-repeat -> opens ChannelPostDetail drawer and highlights 2nd occurrence at offset 69!
  await page.evaluate(() => {
    if (typeof CSS !== 'undefined' && 'highlights' in CSS) CSS.highlights.delete('agents-message-quote')
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: {
          conversation: 'channel:chan-live',
          messageId: 'chan-offstream-repeat',
          quote: { text: 'falsification signal', offset: 69 },
        },
      }),
    )
  })
  const detailDrawerCard = liveChan.locator('.channel-post-detail .channel-news-card')
  await expect(detailDrawerCard).toBeVisible()
  await expect(detailDrawerCard).toHaveAttribute('data-quote-highlighted', 'true')
  const drawerHighlightStart = await page.evaluate(() => {
    const hl = CSS.highlights?.get('agents-message-quote')
    const firstRange = hl ? [...hl.values()][0] : null
    return firstRange ? firstRange.startOffset : -1
  })
  assert.equal(drawerHighlightStart, 69, 'ChannelPostDetail drawer jump must highlight 2nd occurrence at offset 69')
  await liveChan.locator('.channel-post-detail-close').click()
  await expect(liveChan.locator('.channel-post-detail')).toHaveCount(0)
  await page.evaluate(() => window.__setShowChannelStage(false))

  // 14B: saveToMission protocol whitelist (https?:// only) & Markdown parenthesis / bracket / backslash / newline sanitization!
  await page.evaluate(async () => {
    window.__missionMarkdown = []
    await window.__saveChatSnippetToMission({
      sourceTitle: 'Phish [Click](https://evil.test)\\\r\n### Injected Heading',
      authorName: 'Mallory]\n*bold*',
      text: 'Line 1\rLine 2\r\nLine 3',
      conversation: 'channel:chan-live',
      messageId: 'post-1',
      url: 'javascript:alert(document.cookie)',
    })
    await window.__saveChatSnippetToMission({
      sourceTitle: 'Local File Probe',
      authorName: 'Auditor',
      text: 'Checking file protocol downgrade',
      conversation: 'channel:chan-live',
      messageId: 'post-2',
      url: 'file:///etc/passwd',
    })
    await window.__saveChatSnippetToMission({
      sourceTitle: 'Wikipedia Reference',
      authorName: 'Bayes',
      text: 'Posterior probability note',
      conversation: 'channel:chan-live',
      messageId: 'post-3',
      url: 'https://en.wikipedia.org/wiki/Bayes_(theorem) ',
    })
  })
  const missionWrites = await page.evaluate(() => window.__missionMarkdown.map((x) => x.markdown))
  assert.equal(missionWrites.length, 3)

  // Verify javascript: & file:// never generate clickable Markdown links and newlines/brackets/backslashes are sanitized
  assert.equal(/\[Original\]\(|\[原文链接\]\(/i.test(missionWrites[0]), false, 'javascript: URL must NOT produce clickable Markdown link')
  assert.equal(missionWrites[0].includes('(javascript:'), false, 'javascript: scheme must not appear in link destination')
  assert.equal(missionWrites[0].split('\n')[0].startsWith('### '), true)
  assert.equal(missionWrites[0].includes('\n### Injected Heading'), false, 'Newlines in sourceTitle must be collapsed to prevent heading injection')
  assert.equal(missionWrites[0].includes('\\[Click\\]'), true, 'Brackets in sourceTitle must be escaped')
  assert.equal(missionWrites[0].includes('> Line 1\n> Line 2\n> Line 3'), true, 'Bare CR and CRLF in snippet must format cleanly as blockquote lines')

  assert.equal(/\[Original\]\(|\[原文链接\]\(/i.test(missionWrites[1]), false, 'file:// URL must NOT produce clickable Markdown link')
  assert.equal(missionWrites[1].includes('file://'), false, 'file:// must be degraded to inert non-autolink text')

  assert.equal(
    missionWrites[2].includes('[Original](https://en.wikipedia.org/wiki/Bayes_%28theorem%29)'),
    true,
    'Valid https:// URL must percent-encode parentheses (%28 / %29) in Markdown link',
  )

  // 14C: UTF-16 surrogate-pair safe truncation across utf16Safe, saveToStudyMindMap, ReplyPreview hover card, and GlobalCommandPalette!
  const utf16Probe = await page.evaluate(async () => {
    const slice = window.__sliceUtf16Safe
    const directHighCut = slice('A'.repeat(74) + '🧪B', 0, 75)
    const directLowStart = slice('🧪Hello', 1, 7)
    const tinySingleUnit = slice('🚀', 0, 1)

    window.__studyCards = []
    await window.__saveSnippetToStudyMindMap({
      title: 'X'.repeat(178) + '🧬Z',
      text: ('Y'.repeat(74) + '🔬W\n' + 'S'.repeat(399) + '🧪QuoteTail').padEnd(19_499, 'q') + '🚀BodyTail',
      sourceTitle: 'G'.repeat(59) + '🛰️TagSource',
      authorName: 'Dr. Surrogate',
      tags: ['T'.repeat(59) + '🚀TagTail'],
      conversation: 'employee:aster',
      messageId: 'msg-emoji-1',
    })
    const saved = window.__studyCards[0]
    return {
      directHighCut,
      directLowStart,
      tinySingleUnit,
      savedTitle: saved.title,
      savedText: saved.text,
      savedNote: saved.note,
      savedTag: saved.tags[0],
      savedQuote: saved.trace.quote,
    }
  })

  for (const [key, val] of Object.entries(utf16Probe)) {
    assert.equal(
      LONE_SURROGATE_RE.test(String(val)),
      false,
      `Expected zero lone UTF-16 surrogates in ${key}, got lone surrogate`,
    )
  }
  assert.equal(utf16Probe.directLowStart, 'Hello', 'sliceUtf16Safe starting on low surrogate must advance cleanly past split pair')
  assert.equal(utf16Probe.tinySingleUnit, '', 'sliceUtf16Safe(emoji, 0, 1) must retreat to empty rather than emitting lone high surrogate')

  // Verify ReplyPreview hover card at 379-unit surrogate boundary (longReplyExcerpt has 🚀 at [378, 379])
  await page.evaluate(() => {
    window.__setConvMounted(true)
    window.dispatchEvent(
      new CustomEvent(window.__CHAT_TARGET_JUMP_EVENT, {
        detail: { conversation: 'employee:aster', messageId: 'msg-target-42' },
      }),
    )
  })
  const replyPreviewBtn14 = page.locator('[data-chat-item="msg-target-42"] .message-reply-preview')
  await expect(replyPreviewBtn14).toBeVisible()
  await replyPreviewBtn14.hover()
  const hoverBody14 = page.locator('.reply-hover-preview-card .reply-hover-preview-body')
  await expect(hoverBody14).toBeVisible({ timeout: 2000 })
  const hoverText14 = await hoverBody14.textContent()
  assert.equal(LONE_SURROGATE_RE.test(hoverText14 || ''), false, 'ReplyHoverCard clipped excerpt at 379 boundary must have zero lone surrogates')
  await page.mouse.move(5, 5)

  // Verify GlobalCommandPalette task snippet (140 boundary) & message hit title (90 boundary) have zero lone surrogates!
  await page.evaluate(() => {
    window.__mockPlanRows = [
      {
        id: 'sched-emoji-140',
        name: 'surrogateprobe schedule',
        status: 'scheduled',
        nextAt: Date.now() + 60000,
        action: { prompt: ('surrogateprobe ' + 'P'.repeat(124)) + '🧪After140' },
        rule: { kind: 'interval', everyMinutes: 60 },
      },
    ]
    window.__setPaletteOpen(true)
  })
  const spotlight14 = page.locator('.spotlight-dialog[role="dialog"]').first()
  await expect(spotlight14).toBeVisible()
  await spotlight14.locator('input[role="combobox"]').fill('surrogateprobe')
  await expect(spotlight14.locator('[role="option"]').first()).toBeVisible()
  await page.waitForTimeout(160)
  const paletteTexts = await spotlight14.evaluate((el) => el.textContent || '')
  assert.equal(LONE_SURROGATE_RE.test(paletteTexts), false, 'GlobalCommandPalette task snippet (140) & message preview (90) must have zero lone surrogates')
  assert.equal(paletteTexts.includes('\uFFFD'), false, 'GlobalCommandPalette must not contain replacement character U+FFFD')
  await page.keyboard.press('Escape')
  await expect(spotlight14).toHaveCount(0)

  console.log('PASS 14: Channel repeated-phrase non-zero quoteOffset loop, saveToMission https?:// whitelist & Markdown injection sanitization, and UTF-16 surrogate-safe truncation verified')

  assert.deepEqual(pageErrors, [], `Expected zero page errors, got: ${pageErrors.join('; ')}`)
  assert.deepEqual(await page.evaluate(() => window.__unhandledRejections), [], 'Expected zero unhandled rejections')
  console.log('\nALL 14 TELEGRAM OMNI-BRIDGE & PASS-17 LIFECYCLE SUITES PASSED!')
} finally {
  await page?.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
  await page?.close().catch(() => {})
  await browser?.close().catch(() => {})
  stopEsbuild()
  fs.rmSync(temp, { recursive: true, force: true })
}
