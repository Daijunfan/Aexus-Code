// Round 8 Seat 04 — Scoped Modals/Overlays, LibraryCategoryModal Portal & Embedded Ghost Positioning
// Findings: R8-EMBED-01, R8-EMBED-02
// Contracts: docs/upgrade-round8/INTERFACE_CONTRACTS.md §1, §5 & docs/upgrade-round8/seats/SEAT-04.md
// Verifies:
// 1. Static Source, LOC, Language Coverage & Architecture Boundary Audit across all 14 Seat 04 files:
//    - 0 bare `document.querySelector` / `document.querySelectorAll` / `document.body` fallbacks
//    - All 14 files <= 750 LOC
//    - `test/language-coverage-test.mjs` and `test/architecture-boundaries-test.mjs` (`cycles: []`) pass
// 2. Headless Chromium (`--web`) Embedded Sibling-View E2E:
//    - Mounts `<AexusBotRoot host={{ mode: 'embedded', ... }} />` alongside `#host-sibling-pane` containing
//      host `<div role="dialog" aria-modal="true">`, `.messenger-menu`, `.app-select-menu`, `.cmdk-backdrop`,
//      `.spotlight-dialog[aria-modal="true"]`, and `.library-view`.
//    - Verifies `LibraryCategoryModal` portals into `.aexus-bot-portal-host` (0 `document.body` nodes),
//      ignores `Escape` & `Tab` while focus is inside `#host-sibling-pane` or `data-host-visible="false"`,
//      and closes on `Escape` when focused inside the modal despite external sibling modals/menus.
//    - Verifies `activeDialog()`, `useDialogFocus` (0 `getBoundingClientRect` reflows on Tab), `SettingsPanel` `Escape`,
//      `EmployeeForm` (`OfficeForms`) `Escape`, `Dropdown` placement + `Escape`, `MessageSelectionBar` `Escape`,
//      `AgentLivePeekDrawer` `Escape`, `useReplyRead` (`useReadAtBottom`), and `libraryText`
//      (`isLibrarySurfaceActive`, `libraryPortalRoot`) ignore `#host-sibling-pane`'s external
//      `[aria-modal="true"]` / `.messenger-menu` and honor `data-host-visible="false"`.
// 3. Static Custom `portalContainer` Ghost Positioning:
//    - Verifies a custom `position: static` `portalContainer` inside an offset ancestor positions
//      `DraftFiles` `animateChipExit` and `MessageImageViewer` close exit clones via `position: fixed`
//      at exact viewport coordinates without `offsetParent` drift or `document.body` leaks.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r8-04-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const SEAT_04_FILES = [
  'src/renderer/src/library/LibraryCategoryModal.tsx',
  'src/renderer/src/office/useDialogFocus.ts',
  'src/renderer/src/library/libraryText.ts',
  'src/renderer/src/office/OfficeForms.tsx',
  'src/renderer/src/components/MessageSelectionBar.tsx',
  'src/renderer/src/components/Dropdown.tsx',
  'src/renderer/src/components/private/usePrivateSessionLifecycle.ts',
  'src/renderer/src/components/group/useGroupReadAndPresence.ts',
  'src/renderer/src/components/group/useGroupComposerDraft.ts',
  'src/renderer/src/chat/useReplyRead.ts',
  'src/renderer/src/chat/AgentLivePeekDrawer.tsx',
  'src/renderer/src/components/SettingsPanel.tsx',
  'src/renderer/src/chat/MessageAttachments.tsx',
  'src/renderer/src/chat/MessageImageViewer.tsx',
]

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const passed = []
function pass(label) {
  passed.push(label)
  console.log(`PASS [seat-r8-04] ${label}`)
}

let browser
try {
  // =========================================================================
  // 1. Static Source, LOC, Language Coverage & Architecture Boundary Audit
  // =========================================================================
  for (const rel of SEAT_04_FILES) {
    const abs = path.join(ROOT, rel)
    assert.ok(fs.existsSync(abs), `Expected Seat 04 file to exist: ${rel}`)
    const src = fs.readFileSync(abs, 'utf8')
    const lines = src.replace(/\n$/, '').split(/\r?\n/).length
    assert.ok(lines <= 750, `${rel} must remain <= 750 LOC (got ${lines})`)

    assert.doesNotMatch(
      src,
      /\bdocument\s*\.\s*querySelector(?:All)?\s*(?:<|\()/,
      `${rel} must not call bare document.querySelector or document.querySelectorAll`,
    )
    assert.doesNotMatch(
      src,
      /\bdocument\s*\.\s*body\b/,
      `${rel} must not reference bare document.body`,
    )
  }

  const categoryModalSrc = fs.readFileSync(
    path.join(ROOT, 'src/renderer/src/library/LibraryCategoryModal.tsx'),
    'utf8',
  )
  assert.match(categoryModalSrc, /\buseHostRuntime\s*\(/, 'LibraryCategoryModal must use useHostRuntime()')
  assert.match(categoryModalSrc, /\busePortalContainer\s*\(/, 'LibraryCategoryModal must use usePortalContainer()')
  assert.match(categoryModalSrc, /\bcreatePortal\s*\(/, 'LibraryCategoryModal must portal via createPortal(...)')

  const dialogFocusSrc = fs.readFileSync(
    path.join(ROOT, 'src/renderer/src/office/useDialogFocus.ts'),
    'utf8',
  )
  assert.match(
    dialogFocusSrc,
    /data-host-visible="false"/,
    'useDialogFocus must exclude [data-host-visible="false"] ancestors',
  )

  const libraryTextSrc = fs.readFileSync(
    path.join(ROOT, 'src/renderer/src/library/libraryText.ts'),
    'utf8',
  )
  assert.match(
    libraryTextSrc,
    /data-host-visible="false"/,
    'libraryText must exclude [data-host-visible="false"] surfaces',
  )
  assert.match(
    libraryTextSrc,
    /\bresolveScopedPortalContainer\b/,
    'libraryText.libraryPortalRoot must fall back to resolveScopedPortalContainer',
  )

  const langOut = execFileSync(process.execPath, [path.join(ROOT, 'test/language-coverage-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  assert.match(langOut, /^PASS interface copy:/m, 'language-coverage-test.mjs must pass cleanly')

  const archOut = execFileSync(process.execPath, [path.join(ROOT, 'test/architecture-boundaries-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report 0 cycles')

  pass(
    `Static audit: all ${SEAT_04_FILES.length} Seat 04 files free of bare document.querySelector*/document.body, <= 750 LOC, i18n & 0 cycles verified`,
  )

  // =========================================================================
  // 2. Build Headless Chromium Embedded Sibling-View Harness
  // =========================================================================
  const embedStylesPath = path.join(RENDERER, 'runtime/embedStyles.ts')
  const styleImports = fs.existsSync(embedStylesPath)
    ? `import './runtime/embedStyles'`
    : [...fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
        .map(([, , file]) => file)
        .filter(
          (file) =>
            !file.includes('standalone-reset.css') &&
            !file.includes('web/web.css') &&
            !file.includes('desktop-quit.css'),
        )
        .map((file) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER, file) : file))
        .join('\n')

  const harnessSource = `
    import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    ${styleImports}
    import './styles/library-modals.css'
    import './styles/settings-library-craft.css'
    import './styles/settings-studio.css'
    import './styles/view-preferences.css'
    import './styles/creation-forms.css'
    import './styles/bots-command-craft.css'
    import { DEFAULT_PREFERENCES } from '../../shared/preferences'
    import { setInterfaceLanguage } from './i18n'
    import { syncAppStore } from './state/appStore'
    import { sessionStore } from './state/sessionStore'
    import { AexusBotRoot } from './runtime/AexusBotRoot'
    import {
      HostRuntimeProvider,
      registerMountedRootElement,
    } from './runtime/hostContext'
    import { CollaborationProvider } from './components/ChatQuestions'
    import { MessengerProvider, useMessenger } from './components/useMessenger'
    import { LibraryCategoryModal } from './library/LibraryCategoryModal'
    import { isLibrarySurfaceActive, libraryPortalRoot } from './library/libraryText'
    import { activeDialog, useDialogFocus } from './office/useDialogFocus'
    import { EmployeeForm } from './office/OfficeForms'
    import { Dropdown } from './components/Dropdown'
    import { MessageSelectionBar } from './components/MessageSelectionBar'
    import { SettingsPanel } from './components/SettingsPanel'
    import { AgentLivePeekDrawer } from './chat/AgentLivePeekDrawer'
    import { useReadAtBottom } from './chat/useReplyRead'
    import { DraftFiles } from './chat/MessageAttachments'
    import { MessageImageViewer } from './chat/MessageImageViewer'

    setInterfaceLanguage('en')

    const EMP = {
      id: 'emp-r8-04',
      title: 'Scoped Guard Bot',
      role: 'Engineer',
      managementRole: 'secretary',
      engine: 'codex',
      status: 'idle',
      ready: true,
      avatar: 'robot',
      color: 'ocean',
      cwd: '/tmp/emp-r8-04',
      createdAt: 1700000000000,
    }

    const BASE_PREFS = {
      ...DEFAULT_PREFERENCES,
      language: 'en',
      theme: 'white',
      shellTheme: 'light',
      pageZoom: 1,
    }

    syncAppStore({
      revision: 1,
      preferences: BASE_PREFS,
      sessions: [EMP],
      lastEmployeeTemplate: EMP,
    })
    sessionStore.setSummaries([])

    const EMPLOYEES_BY_ID = new Map([[EMP.id, EMP]])
    const SAMPLE_CARDS = [
      {
        id: 'card-1',
        title: 'Core Workspace',
        subtitle: '/tmp/emp-r8-04',
        variety: 'employee',
        employeeId: EMP.id,
      },
    ]

    function ReadAtBottomProbe({ enabled, onAck }) {
      const boxRef = useRef(null)
      useReadAtBottom(boxRef, 'grp-r8-04:all', enabled, async () => {
        onAck()
      })
      return (
        <div
          ref={boxRef}
          id="read-at-bottom-area"
          tabIndex={0}
          style={{
            width: 280,
            height: 90,
            overflowY: 'auto',
            border: '1px solid #94a3b8',
            background: '#ffffff',
            padding: 4,
          }}
        >
          <div style={{ height: 220 }}>
            <p style={{ margin: 0 }}>Scrollable transcript top</p>
            <p style={{ marginTop: 150 }} id="read-tail-line">Transcript bottom line</p>
          </div>
        </div>
      )
    }

    function SelectionBarHarness() {
      const messenger = useMessenger()
      ;(window).__selectionCtl = {
        activate: () =>
          flushSync(() =>
            messenger.setSelection({
              conversation: 'group:grp-r8-04',
              ids: ['m-1'],
            }),
          ),
        isSelected: () => Boolean(messenger.selection),
      }
      return (
        <MessageSelectionBar
          conversation="group:grp-r8-04"
          messages={[{ id: 'm-1', text: 'Scoped message selection' }]}
        />
      )
    }

    function FocusTrapProbe({ open, scopeRef, onClose }) {
      useDialogFocus('.r804-focus-probe', open, undefined, '[data-probe-initial="true"]', scopeRef)
      if (!open) return null
      return (
        <div
          className="r804-focus-probe"
          role="dialog"
          aria-modal="true"
          aria-label="Scoped Focus Probe"
          style={{ padding: 12, background: '#fff', border: '1px solid #334155' }}
        >
          <button type="button" data-probe-first="true">First</button>
          <input type="text" data-probe-initial="true" defaultValue="Initial" />
          <button type="button" data-probe-last="true" onClick={onClose}>Close Probe</button>
        </div>
      )
    }

    function ScopedWorkbench({ visible, customStaticPortalEl }) {
      const rootRef = useRef(null)
      const defaultPortalRef = useRef(null)
      const libProbeRef = useRef(null)
      const imgOriginRef = useRef(null)

      const [nodes, setNodes] = useState({ rootEl: null, portalEl: null })
      const [categoryOpen, setCategoryOpen] = useState(false)
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [dropdownOpen, setDropdownOpen] = useState(false)
      const [formOpen, setFormOpen] = useState(false)
      const [peekOpen, setPeekOpen] = useState(false)
      const [focusProbeOpen, setFocusProbeOpen] = useState(false)
      const [imageViewerOpen, setImageViewerOpen] = useState(false)
      const [libViewHidden, setLibViewHidden] = useState(false)
      const [readEnabled, setReadEnabled] = useState(true)
      const [readAckCount, setReadAckCount] = useState(0)
      const [draftImages, setDraftImages] = useState(['chip.png'])
      const [cancelHits, setCancelHits] = useState({
        category: 0,
        settings: 0,
        dropdown: 0,
        form: 0,
        peek: 0,
      })

      const activePortal = customStaticPortalEl || nodes.portalEl

      useLayoutEffect(() => {
        const rootEl = rootRef.current
        const portalEl = customStaticPortalEl || defaultPortalRef.current
        setNodes({ rootEl, portalEl })
        if (!rootEl) return
        return registerMountedRootElement(rootEl, portalEl)
      }, [customStaticPortalEl])

      const hostConfig = useMemo(
        () => ({
          mode: 'embedded',
          visible,
          ...(customStaticPortalEl ? { portalContainer: customStaticPortalEl } : {}),
        }),
        [visible, customStaticPortalEl],
      )

      ;(window).__wb = {
        setCategoryOpen: (v) => flushSync(() => setCategoryOpen(v)),
        setSettingsOpen: (v) => flushSync(() => setSettingsOpen(v)),
        setDropdownOpen: (v) => flushSync(() => setDropdownOpen(v)),
        setFormOpen: (v) => flushSync(() => setFormOpen(v)),
        setPeekOpen: (v) => flushSync(() => setPeekOpen(v)),
        setFocusProbeOpen: (v) => flushSync(() => setFocusProbeOpen(v)),
        setImageViewerOpen: (v) => flushSync(() => setImageViewerOpen(v)),
        setLibViewHidden: (v) => flushSync(() => setLibViewHidden(v)),
        setReadEnabled: (v) => flushSync(() => setReadEnabled(v)),
        resetDraftImages: () => flushSync(() => setDraftImages(['chip.png'])),
        getState: () => ({
          categoryOpen,
          settingsOpen,
          dropdownOpen,
          formOpen,
          peekOpen,
          focusProbeOpen,
          imageViewerOpen,
          readAckCount,
          cancelHits,
          activeDialogNoArg: activeDialog()?.className ?? null,
          activeDialogScoped: activeDialog(rootRef.current)?.className ?? null,
          libSurfaceNoArg: isLibrarySurfaceActive(),
          libSurfaceScoped: isLibrarySurfaceActive(libProbeRef.current),
          libPortalInSettingsTag: (() => {
            if (!rootRef.current) return null
            const wrap = document.createElement('div')
            wrap.className = 'view-preferences-panel'
            const lv = document.createElement('div')
            lv.className = 'library-view'
            const sp = document.createElement('span')
            lv.appendChild(sp)
            wrap.appendChild(lv)
            rootRef.current.appendChild(wrap)
            try {
              const target = libraryPortalRoot(sp)
              return target?.className || target?.id || target?.tagName || null
            } finally {
              wrap.remove()
            }
          })(),
        }),
      }

      return (
        <div
          ref={rootRef}
          id="wb-bot-root"
          className="aexus-bot-root"
          data-host-mode="embedded"
          data-host-visible={visible ? 'true' : 'false'}
          data-presentation="messages"
          data-theme="white"
          data-shell-theme="light"
          style={{
            display: 'flex',
            flexDirection: 'column',
            width: '100%',
            height: '100%',
            minWidth: 0,
            minHeight: 0,
            position: 'relative',
            isolation: 'isolate',
            '--aexus-overlay-pos': 'absolute',
            '--aexus-vw': '760px',
            '--aexus-vh': '520px',
          }}
        >
          <HostRuntimeProvider
            host={hostConfig}
            rootElement={nodes.rootEl}
            portalContainer={activePortal}
          >
            <CollaborationProvider>
              <MessengerProvider enabled={true}>
                <div className="message-view" style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 12 }}>
                  <div style={{ display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'flex-end', marginBottom: 10 }}>
                    <button ref={imgOriginRef} id="wb-img-origin" type="button">
                      Photo Origin
                    </button>
                    <Dropdown
                      control="model"
                      open={dropdownOpen}
                      onToggle={() => setDropdownOpen((o) => !o)}
                      onClose={() => {
                        setDropdownOpen(false)
                        setCancelHits((c) => ({ ...c, dropdown: c.dropdown + 1 }))
                      }}
                      label="Model Picker"
                      width={260}
                    >
                      <button type="button" id="dropdown-opt-1">GPT-5 Codex</button>
                    </Dropdown>
                  </div>

                  <SelectionBarHarness />

                  <ReadAtBottomProbe
                    enabled={readEnabled}
                    onAck={() => setReadAckCount((n) => n + 1)}
                  />

                  <div style={{ marginTop: 10 }}>
                    <DraftFiles
                      conversation="group:grp-r8-04"
                      images={draftImages}
                      files={[]}
                      onRemove={(p) => setDraftImages((prev) => prev.filter((x) => x !== p))}
                    />
                  </div>

                  <div
                    className="library-view"
                    hidden={libViewHidden}
                    style={{ marginTop: 8, padding: 6, border: '1px dashed #cbd5e1' }}
                  >
                    <span ref={libProbeRef} id="wb-library-probe">Embedded Library Surface</span>
                  </div>

                  <FocusTrapProbe
                    open={focusProbeOpen}
                    scopeRef={rootRef}
                    onClose={() => setFocusProbeOpen(false)}
                  />

                  {formOpen && (
                    <div role="dialog" aria-modal="true" className="office-panel" style={{ padding: 10, background: '#fff' }}>
                      <EmployeeForm
                        employee={EMP}
                        onSave={async () => true}
                        onCancel={() => {
                          setFormOpen(false)
                          setCancelHits((c) => ({ ...c, form: c.form + 1 }))
                        }}
                      />
                    </div>
                  )}

                  {peekOpen && (
                    <AgentLivePeekDrawer
                      employeeId={EMP.id}
                      employees={[EMP]}
                      sessions={[]}
                      onClose={() => {
                        setPeekOpen(false)
                        setCancelHits((c) => ({ ...c, peek: c.peek + 1 }))
                      }}
                    />
                  )}

                  <LibraryCategoryModal
                    open={categoryOpen}
                    mode="create"
                    allCards={SAMPLE_CARDS}
                    employeesById={EMPLOYEES_BY_ID}
                    onSave={async () => {}}
                    onClose={() => {
                      setCategoryOpen(false)
                      setCancelHits((c) => ({ ...c, category: c.category + 1 }))
                    }}
                  />

                  {settingsOpen && (
                    <SettingsPanel
                      value={BASE_PREFS}
                      onSave={async () => true}
                      onClose={() => {
                        setSettingsOpen(false)
                        setCancelHits((c) => ({ ...c, settings: c.settings + 1 }))
                      }}
                    />
                  )}

                  {imageViewerOpen && (
                    <MessageImageViewer
                      items={[{ group: 'grp-r8-04', path: 'chip.png', name: 'chip.png' }]}
                      initialIndex={0}
                      initialSrc=${JSON.stringify(TINY_PNG)}
                      origin={() => imgOriginRef.current}
                      onClose={() => setImageViewerOpen(false)}
                    />
                  )}
                </div>
              </MessengerProvider>
            </CollaborationProvider>
            {!customStaticPortalEl && (
              <div
                ref={defaultPortalRef}
                className="aexus-bot-portal-host"
                style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 9000, overflow: 'hidden' }}
              />
            )}
          </HostRuntimeProvider>
        </div>
      )
    }

    function RootHarness() {
      const [visible, setVisible] = useState(true)
      const [useStaticPortal, setUseStaticPortal] = useState(false)
      const [staticPortalEl, setStaticPortalEl] = useState(null)
      const staticPortalRef = useRef(null)

      useLayoutEffect(() => {
        setStaticPortalEl(useStaticPortal ? staticPortalRef.current : null)
      }, [useStaticPortal])

      ;(window).__harness = {
        setVisible: (v) => flushSync(() => setVisible(v)),
        setUseStaticPortal: (v) => flushSync(() => setUseStaticPortal(v)),
        getRealRootActiveDialog: () => {
          const realRoot = document.querySelector('#real-aexus-pane .aexus-bot-root')
          return activeDialog(realRoot)?.className ?? null
        },
      }

      return (
        <div style={{ display: 'grid', gridTemplateColumns: '380px 760px', gap: 20, padding: 16, width: 1200, height: 780, boxSizing: 'border-box' }}>
          <aside
            id="host-sibling-pane"
            style={{
              border: '2px solid #334155',
              borderRadius: 12,
              padding: 12,
              background: '#0f172a',
              color: '#f8fafc',
              position: 'relative',
            }}
          >
            <h3 style={{ margin: '0 0 8px 0' }}>Host Sibling View</h3>
            <input
              id="host-sibling-input"
              type="text"
              placeholder="Sibling host editor input"
              style={{ width: '100%', marginBottom: 8 }}
            />
            <input
              id="host-sibling-input-2"
              type="text"
              placeholder="Second sibling host input"
              style={{ width: '100%', marginBottom: 8 }}
            />
            <div
              id="host-sibling-dialog"
              role="dialog"
              aria-modal="true"
              aria-label="Host Sibling Modal"
              style={{ width: 260, height: 72, padding: 8, background: '#1e293b', marginBottom: 8 }}
            >
              External Host aria-modal Dialog
            </div>
            <div
              id="host-sibling-spotlight"
              className="spotlight-dialog"
              role="dialog"
              aria-modal="true"
              style={{ width: 240, height: 36, padding: 4, background: '#1e293b', marginBottom: 6 }}
            >
              External Host Spotlight
            </div>
            <div
              id="host-sibling-menu"
              className="messenger-menu"
              style={{ width: 200, height: 36, background: '#334155', marginBottom: 6 }}
            >
              External Host Messenger Menu
            </div>
            <div
              id="host-sibling-select-menu"
              className="app-select-menu"
              style={{ width: 200, height: 36, background: '#334155', marginBottom: 6 }}
            >
              External Host Select Menu
            </div>
            <div
              id="host-sibling-cmdk"
              className="cmdk-backdrop"
              style={{ width: 200, height: 28, background: '#334155', marginBottom: 6 }}
            >
              External Host CmdK Backdrop
            </div>
            <div
              id="host-sibling-library"
              className="library-view"
              style={{ width: 200, height: 28, background: '#334155' }}
            >
              External Host Library View
            </div>
          </aside>

          <div style={{ display: 'grid', gridTemplateRows: '200px 520px', gap: 16 }}>
            <section
              id="real-aexus-pane"
              style={{ width: 760, height: 200, border: '1px solid #94a3b8', borderRadius: 10, overflow: 'hidden', display: 'flex', position: 'relative' }}
            >
              <AexusBotRoot
                host={{
                  mode: 'embedded',
                  visible,
                  transport: (window).__embeddedTransport,
                }}
              />
            </section>

            <section
              id="wb-pane"
              style={{ width: 760, height: 520, border: '2px solid #2563eb', borderRadius: 10, overflow: 'hidden', display: 'flex', position: 'relative' }}
            >
              <ScopedWorkbench visible={visible} customStaticPortalEl={staticPortalEl} />
            </section>
          </div>

          <div
            id="offset-ancestor"
            style={{ position: 'relative', top: 110, left: 190, marginTop: 24, width: 10, height: 10 }}
          >
            <div
              ref={staticPortalRef}
              id="custom-static-portal"
              style={{ position: 'static' }}
            />
          </div>
        </div>
      )
    }

    createRoot(document.getElementById('root')).render(<RootHarness />)
  `

  const outfile = path.join(tempRoot, 'harness-r8-04.js')
  const rawQueryPlugin = {
    name: 'vite-queries',
    setup(b) {
      b.onResolve({ filter: /\?raw(&|$)/ }, (args) => ({
        path: path.resolve(args.resolveDir, args.path.replace(/\?.*$/, '')),
        namespace: 'vite-raw',
      }))
      b.onLoad({ filter: /.*/, namespace: 'vite-raw' }, (args) => ({
        contents: fs.readFileSync(args.path, 'utf8'),
        loader: 'text',
      }))
      b.onResolve({ filter: /\?url(&.*)?$/ }, (args) => ({
        path: args.path,
        namespace: 'vite-url',
      }))
      b.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({
        contents: 'export default "data:application/javascript,"',
        loader: 'js',
      }))
    },
  }

  await build({
    stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile,
    jsx: 'automatic',
    plugins: [rawQueryPlugin],
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      '.svg': 'dataurl',
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.jpeg': 'dataurl',
      '.webp': 'dataurl',
    },
    logLevel: 'silent',
  })

  const cssOutfile = path.join(tempRoot, 'harness-r8-04.css')

  browser = await chromium.launch({
    headless: true,
    ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.stack || err.message))

  await page.addInitScript((tinyPng) => {
    window.__bodyDirectAdditions = []
    const baseTransport = {
      mode: 'web',
      platform: 'macos',
      filePath: (f) => f?.name ?? '',
      rendererReady: () => {},
      openExternal: async () => {},
      onUiRequest: () => () => {},
      answerUi: () => {},
      onEvent: () => () => {},
      snapshot: async (cmd, args) => ({ value: await window.agents.call(cmd, args), revision: 1 }),
      call: async (cmd, args = {}) => {
        if (cmd === 'view.get') {
          return { presentation: 'messages', current: { kind: 'home' }, stack: [] }
        }
        if (cmd === 'session.list' || cmd === 'store.get') {
          return {
            revision: 1,
            preferences: { language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
            sessions: [
              {
                id: 'emp-r8-04',
                title: 'Scoped Guard Bot',
                role: 'Engineer',
                managementRole: 'secretary',
                engine: 'codex',
                status: 'idle',
                ready: true,
                avatar: 'robot',
                color: 'ocean',
                cwd: '/tmp/emp-r8-04',
                createdAt: 1700000000000,
              },
            ],
          }
        }
        if (cmd === 'session.summaries') return []
        if (cmd === 'session.transcript') return { items: [] }
        if (cmd === 'host.list' || cmd === 'cloud-host.list') return []
        if (cmd === 'messenger.conversations' || cmd === 'messenger.bootstrap') {
          return { conversations: [], folders: [], unreadTotal: 0 }
        }
        if (cmd === 'messenger.messages') return { updated: true }
        if (cmd === 'question.list') return { pendingCounts: {}, questions: [], hasMore: false }
        if (cmd === 'chat.file' || cmd === 'workspace.image') {
          if (args.operation === 'info') return { exists: true, regular: true, bytes: 68 }
          return {
            mimeType: 'image/png',
            data: tinyPng.replace(/^data:image\/png;base64,/, ''),
          }
        }
        if (cmd === 'transfer.file-thumbnail') return { supported: false }
        if (cmd === 'transfer.download-info') return { exists: true, regular: true, bytes: 68 }
        return {}
      },
    }
    window.__embeddedTransport = baseTransport
    window.agents = baseTransport
  }, TINY_PNG)

  await page.route('http://127.0.0.1:19804/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/harness.js') {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        body: fs.readFileSync(outfile),
      })
      return
    }
    if (url.pathname === '/harness.css') {
      await route.fulfill({
        status: 200,
        contentType: 'text/css; charset=utf-8',
        body: fs.existsSync(cssOutfile) ? fs.readFileSync(cssOutfile) : '',
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/harness.css"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`,
    })
  })

  await page.goto('http://127.0.0.1:19804/')
  await page.waitForSelector('#wb-bot-root')
  await page.waitForSelector('#real-aexus-pane .aexus-bot-root')

  // Track any direct children appended to document.body after initial mount
  await page.evaluate(() => {
    const obs = new MutationObserver((records) => {
      for (const rec of records) {
        for (const added of rec.addedNodes) {
          if (added instanceof HTMLElement && added.id !== 'root' && added.tagName !== 'SCRIPT') {
            window.__bodyDirectAdditions.push(added.tagName + '.' + added.className)
          }
        }
      }
    })
    obs.observe(document.body, { childList: true })
  })

  const wbPortal = page.locator('#wb-bot-root > .aexus-bot-portal-host')

  // =========================================================================
  // CHECK 2A: LibraryCategoryModal Portal & Scoped Escape / Tab Isolation
  // =========================================================================
  // Before opening any embedded modal, activeDialog() must ignore #host-sibling-dialog!
  const baselineState = await page.evaluate(() => ({
    wb: window.__wb.getState(),
    realRootDialog: window.__harness.getRealRootActiveDialog(),
  }))
  assert.equal(baselineState.realRootDialog, null, 'Real <AexusBotRoot> activeDialog must ignore #host-sibling-dialog')
  assert.equal(baselineState.wb.activeDialogNoArg, null, '0-arg activeDialog() when embedded must ignore #host-sibling-dialog')
  assert.equal(baselineState.wb.activeDialogScoped, null, 'Scoped activeDialog(wbRoot) must ignore #host-sibling-dialog')
  assert.equal(
    baselineState.wb.libPortalInSettingsTag,
    'aexus-bot-portal-host',
    'libraryPortalRoot inside .view-preferences-panel must fall back to .aexus-bot-portal-host instead of document.body',
  )

  // Open LibraryCategoryModal -> must render strictly inside .aexus-bot-portal-host
  await page.evaluate(() => window.__wb.setCategoryOpen(true))
  await expect(wbPortal.locator('.library-category-modal-backdrop > .library-category-modal[aria-modal="true"]')).toHaveCount(1)
  await expect(page.locator('body > .library-category-modal-backdrop')).toHaveCount(0)

  // Focus #host-sibling-input and press Escape & Tab -> LibraryCategoryModal must stay open and focus must NOT leave sibling input!
  await page.locator('#host-sibling-input').focus()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Tab')
  const afterSiblingKeys = await page.evaluate(() => ({
    categoryOpen: window.__wb.getState().categoryOpen,
    activeId: document.activeElement?.id ?? null,
    inSibling: document.getElementById('host-sibling-pane')?.contains(document.activeElement),
  }))
  assert.equal(afterSiblingKeys.categoryOpen, true, 'Escape inside #host-sibling-pane must NOT close LibraryCategoryModal')
  assert.equal(afterSiblingKeys.activeId, 'host-sibling-input-2', 'Tab inside #host-sibling-pane must move natively to #host-sibling-input-2')
  assert.equal(afterSiblingKeys.inSibling, true, 'Tab inside #host-sibling-pane must NOT be hijacked into embedded modal')

  // Hide embedded host (visible: false -> data-host-visible="false") -> activeDialog & isLibrarySurfaceActive become false, Escape ignored
  await page.evaluate(() => window.__harness.setVisible(false))
  await page.keyboard.press('Escape')
  const hiddenModalState = await page.evaluate(() => window.__wb.getState())
  assert.equal(hiddenModalState.categoryOpen, true, 'Hidden embedded host must ignore Escape on LibraryCategoryModal')
  assert.equal(hiddenModalState.activeDialogScoped, null, 'activeDialog must return undefined when data-host-visible="false"')
  assert.equal(hiddenModalState.libSurfaceNoArg, false, 'isLibrarySurfaceActive() must return false when data-host-visible="false" despite #host-sibling-library')
  assert.equal(hiddenModalState.libSurfaceScoped, false, 'isLibrarySurfaceActive(el) must return false when data-host-visible="false"')

  // Restore visible: true, focus inside LibraryCategoryModal, press Escape -> closes cleanly despite sibling modals & menus!
  await page.evaluate(() => window.__harness.setVisible(true))
  await wbPortal.locator('[data-library-category-name="true"]').focus()
  await page.keyboard.press('Escape')
  await expect(wbPortal.locator('.library-category-modal')).toHaveCount(0)

  pass('LibraryCategoryModal portals into .aexus-bot-portal-host, honors data-host-visible="false", and scopes Escape/Tab away from #host-sibling-pane')

  // =========================================================================
  // CHECK 2B: activeDialog, useDialogFocus (0-reflow Tab), libraryText, SettingsPanel,
  //           EmployeeForm, Dropdown, MessageSelectionBar, AgentLivePeekDrawer & useReadAtBottom
  // =========================================================================
  // 1. libraryText surface scoping when embedded .library-view is [hidden] while #host-sibling-library is visible
  await page.evaluate(() => window.__wb.setLibViewHidden(true))
  const hiddenLibSurface = await page.evaluate(() => window.__wb.getState())
  assert.equal(
    hiddenLibSurface.libSurfaceNoArg,
    false,
    'isLibrarySurfaceActive() must ignore external #host-sibling-library when embedded .library-view is hidden',
  )
  await page.evaluate(() => window.__wb.setLibViewHidden(false))
  assert.equal(
    await page.evaluate(() => window.__wb.getState().libSurfaceNoArg),
    true,
    'isLibrarySurfaceActive() must return true when embedded .library-view is visible',
  )

  // 2. useDialogFocus scoped Tab cycling with 0 getBoundingClientRect reflows despite #host-sibling-dialog
  await page.evaluate(() => window.__wb.setFocusProbeOpen(true))
  await expect(page.locator('[data-probe-initial="true"]')).toBeFocused()
  const tabMetrics = await page.evaluate(() => {
    let rectCalls = 0
    const orig = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function (...args) {
      rectCalls += 1
      return orig.apply(this, args)
    }
    try {
      const lastBtn = document.querySelector('[data-probe-last="true"]')
      lastBtn.focus()
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
      const wrappedToFirst = document.activeElement?.getAttribute('data-probe-first') === 'true'
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
      const wrappedToLast = document.activeElement?.getAttribute('data-probe-last') === 'true'
      return { rectCalls, wrappedToFirst, wrappedToLast }
    } finally {
      Element.prototype.getBoundingClientRect = orig
    }
  })
  assert.equal(tabMetrics.rectCalls, 0, 'useDialogFocus Tab wrap must trigger 0 getBoundingClientRect calls')
  assert.equal(tabMetrics.wrappedToFirst, true, 'useDialogFocus must wrap forward despite #host-sibling-dialog')
  assert.equal(tabMetrics.wrappedToLast, true, 'useDialogFocus must wrap backward despite #host-sibling-dialog')
  await page.evaluate(() => window.__wb.setFocusProbeOpen(false))

  // 3. SettingsPanel Escape ignores #host-sibling-pane overlays & focus, closes when focused inside SettingsPanel
  await page.evaluate(() => window.__wb.setSettingsOpen(true))
  await expect(page.locator('#wb-bot-root .view-preferences-panel')).toHaveCount(1)
  await page.locator('#host-sibling-input').focus()
  await page.keyboard.press('Escape')
  assert.equal(
    await page.evaluate(() => window.__wb.getState().settingsOpen),
    true,
    'Escape inside #host-sibling-pane must NOT close SettingsPanel',
  )
  await page.locator('#wb-bot-root .view-preferences-panel button').first().focus()
  await page.keyboard.press('Escape')
  await expect(page.locator('#wb-bot-root .view-preferences-panel')).toHaveCount(0)

  // 4. Dropdown placement clamping within embedded .aexus-bot-root + scoped Escape
  await page.evaluate(() => window.__wb.setDropdownOpen(true))
  const dropdownBoundsOk = await page.evaluate(() => {
    const rootRect = document.getElementById('wb-bot-root').getBoundingClientRect()
    const menuRect = document.querySelector('#wb-bot-root .picker .menu').getBoundingClientRect()
    return menuRect.left >= rootRect.left && menuRect.right <= rootRect.right + 1
  })
  assert.equal(dropdownBoundsOk, true, 'Dropdown menu must clamp within embedded .aexus-bot-root bounds')
  await page.locator('#host-sibling-input').focus()
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.__wb.getState().dropdownOpen), true, 'Sibling Escape must not close Dropdown')
  await page.locator('#dropdown-opt-1').focus()
  await page.keyboard.press('Escape')
  assert.equal(
    await page.evaluate(() => window.__wb.getState().dropdownOpen),
    false,
    'In-scope Escape must close Dropdown despite external sibling .cmdk-backdrop/.spotlight-dialog/.messenger-menu',
  )

  // 5. EmployeeForm (OfficeForms), MessageSelectionBar & AgentLivePeekDrawer Escape isolation
  await page.evaluate(() => window.__wb.setFormOpen(true))
  await page.locator('#host-sibling-input').focus()
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.__wb.getState().formOpen), true, 'Sibling Escape must not cancel EmployeeForm')
  await page.locator('#wb-bot-root .employee-form input[name="title"]').focus()
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.__wb.getState().formOpen), false, 'In-scope Escape must cancel EmployeeForm despite sibling menus')

  await page.evaluate(() => window.__selectionCtl.activate())
  assert.equal(await page.evaluate(() => window.__selectionCtl.isSelected()), true)
  await page.locator('#host-sibling-input').focus()
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.__selectionCtl.isSelected()), true, 'Sibling Escape must not clear MessageSelectionBar')
  await page.locator('#wb-bot-root .message-selection-bar button').first().focus()
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.__selectionCtl.isSelected()), false, 'In-scope Escape must clear MessageSelectionBar despite sibling modal/menu')

  await page.evaluate(() => window.__wb.setPeekOpen(true))
  await expect(page.locator('#wb-bot-root [data-agent-peek-drawer]')).toHaveCount(1)
  await page.locator('#host-sibling-input').focus()
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.__wb.getState().peekOpen), true, 'Sibling Escape must not close AgentLivePeekDrawer')
  await page.locator('#wb-bot-root [data-peek-steer-input="true"]').focus()
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.__wb.getState().peekOpen), false, 'In-scope Escape must close AgentLivePeekDrawer despite sibling modal/menu')

  // 6. useReadAtBottom honors data-host-visible="false" and ignores sibling [aria-modal="true"] / .messenger-menu
  await page.bringToFront()
  await page.evaluate(() => {
    const area = document.getElementById('read-at-bottom-area')
    area.scrollTop = area.scrollHeight
  })
  // While hidden (data-host-visible="false"), wheel downward at bottom must NOT ack
  await page.evaluate(() => window.__harness.setVisible(false))
  await page.evaluate(() => {
    const area = document.getElementById('read-at-bottom-area')
    area.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }))
  })
  await page.waitForTimeout(240)
  assert.equal(
    await page.evaluate(() => window.__wb.getState().readAckCount),
    0,
    'useReadAtBottom must NOT acknowledge while data-host-visible="false"',
  )

  // While visible (data-host-visible="true"), wheel downward at bottom MUST ack despite #host-sibling-dialog & #host-sibling-menu!
  await page.evaluate(() => window.__harness.setVisible(true))
  await page.locator('#read-at-bottom-area').focus()
  await page.evaluate(() => {
    const area = document.getElementById('read-at-bottom-area')
    area.scrollTop = area.scrollHeight
    area.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }))
  })
  await expect.poll(() => page.evaluate(() => window.__wb.getState().readAckCount), { timeout: 2000 }).toBe(1)

  pass('Scoped activeDialog, useDialogFocus, libraryText, SettingsPanel, EmployeeForm, Dropdown, MessageSelectionBar, AgentLivePeekDrawer & useReadAtBottom verified')

  // =========================================================================
  // CHECK 3: Custom `position: static` `portalContainer` Ghost Positioning
  // =========================================================================
  await page.evaluate(() => {
    window.__harness.setUseStaticPortal(true)
    window.__wb.resetDraftImages()
  })

  await page.evaluate(() => {
    window.__staticPortalGhosts = {}
    const staticPortal = document.getElementById('custom-static-portal')
    window.__staticPortalObserver = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (!(node instanceof HTMLElement)) continue
          if (node.dataset.attachmentExit === 'true') {
            const r = node.getBoundingClientRect()
            window.__staticPortalGhosts.chip = {
              position: getComputedStyle(node).position,
              left: r.left,
              top: r.top,
              width: r.width,
              height: r.height,
            }
          }
          if (node.dataset.messageImageExit === 'true') {
            const r = node.getBoundingClientRect()
            window.__staticPortalGhosts.viewer = {
              position: getComputedStyle(node).position,
              left: r.left,
              top: r.top,
              width: r.width,
              height: r.height,
            }
          }
        }
      }
    })
    window.__staticPortalObserver.observe(staticPortal, { childList: true })
  })

  // 3A: DraftFiles animateChipExit into position: static custom portalContainer
  await page.evaluate(() => {
    window.__chipRectAtClick = null
    document.getElementById('wb-bot-root').addEventListener(
      'click',
      () => {
        const chip = document.querySelector('#wb-bot-root .message-draft-attachment')
        if (chip) {
          const r = chip.getBoundingClientRect()
          window.__chipRectAtClick = { left: r.left, top: r.top, width: r.width, height: r.height }
        }
      },
      { capture: true, once: true },
    )
  })
  await page.getByRole('button', { name: 'Remove attachment chip.png' }).click()
  await expect.poll(() => page.evaluate(() => Boolean(window.__staticPortalGhosts.chip))).toBe(true)
  const chipBefore = await page.evaluate(() => window.__chipRectAtClick)
  const chipGhost = await page.evaluate(() => window.__staticPortalGhosts.chip)
  assert.equal(chipGhost.position, 'fixed', 'Static portalContainer animateChipExit ghost must use position: fixed')
  assert.ok(
    Math.abs(chipGhost.left - chipBefore.left) <= 1 && Math.abs(chipGhost.top - chipBefore.top) <= 1,
    `animateChipExit ghost drifted from (${chipBefore.left}, ${chipBefore.top}) to (${chipGhost.left}, ${chipGhost.top})`,
  )
  await expect(page.locator('#custom-static-portal [data-attachment-exit="true"]')).toHaveCount(0)

  // 3B: MessageImageViewer close exit clone into position: static custom portalContainer
  await page.evaluate(() => window.__wb.setImageViewerOpen(true))
  await expect(page.locator('#custom-static-portal .message-image-overlay')).toHaveCount(1)
  const viewerBefore = await page.evaluate(() => {
    const ov = document.querySelector('#custom-static-portal .message-image-overlay')
    const r = ov.getBoundingClientRect()
    return { left: r.left, top: r.top, width: r.width, height: r.height }
  })
  await page.getByRole('button', { name: 'Close image preview' }).click()
  await expect.poll(() => page.evaluate(() => Boolean(window.__staticPortalGhosts.viewer))).toBe(true)
  const viewerGhost = await page.evaluate(() => window.__staticPortalGhosts.viewer)
  assert.equal(viewerGhost.position, 'fixed', 'Static portalContainer MessageImageViewer exit clone must use position: fixed')
  assert.ok(
    Math.abs(viewerGhost.left - viewerBefore.left) <= 1 && Math.abs(viewerGhost.top - viewerBefore.top) <= 1,
    `MessageImageViewer exit clone drifted from (${viewerBefore.left}, ${viewerBefore.top}) to (${viewerGhost.left}, ${viewerGhost.top})`,
  )
  await expect(page.locator('#custom-static-portal [data-message-image-exit="true"]')).toHaveCount(0, { timeout: 3000 })

  const bodyLeaks = await page.evaluate(() => window.__bodyDirectAdditions)
  assert.deepEqual(
    bodyLeaks,
    [],
    `Expected 0 overlay/ghost elements appended directly to document.body, got: ${JSON.stringify(bodyLeaks)}`,
  )
  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)

  pass('Static custom portalContainer positions DraftFiles & MessageImageViewer exit ghosts via position: fixed with zero offsetParent drift and zero body leaks')

  console.log(`ALL ${passed.length} SEAT-R8-04 CHECKS PASSED`)
} finally {
  await browser?.close()
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
