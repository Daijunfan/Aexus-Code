// Deterministic verification suite for XMind × MarginNote × Notion Studio Fusion:
//   1. mindmapLayout.ts 4-domain provenance helpers (cardTraceConversation, cardTraceMission, URL round-trip) & FSRS mastery
//   2. Spotlight Tour DFS step builder, branch spotlighting active sets, bounding-box camera interpolation & easeOutQuint
//   3. Mission Notebook Live MindMap Lens block-to-tree parser (H1/H2/H3 + nested lists/checklists/callouts/toggles + rollup)
//   4. Bi-directional checklist toggle & 1-click materializePageToStudyMindMap parentId/trace/color preservation
//   5. Cross-module jump contracts ({ studySetId, cardId } -> Reader, Conversation -> Messages, Mission -> Plan)
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  MIN_ZOOM,
  MAX_ZOOM,
  NODE_WIDTH,
  buildConversationTraceUrl,
  buildMissionTraceUrl,
  buildSpotlightTourSteps,
  cardFsrsMastery,
  cardPage,
  cardTraceChannel,
  cardTraceConversation,
  cardTraceMission,
  computeMindMapLayout,
  computeSpotlightActiveSet,
  computeSpotlightCamera,
  easeOutQuint,
} from '../src/renderer/src/library/mindmapLayout.ts';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = path.resolve(import.meta.dirname, '..');

globalThis.__viteGlobStub = () => ({});
const localMap = new Map();
const storageMap = new Map();
const dispatchedEvents = [];

globalThis.localStorage = {
  getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
  setItem: (k, v) => localMap.set(k, String(v)),
  removeItem: (k) => localMap.delete(k),
};
globalThis.sessionStorage = {
  getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
  setItem: (k, v) => storageMap.set(k, String(v)),
  removeItem: (k) => storageMap.delete(k),
};
globalThis.document = {
  documentElement: {
    lang: 'en',
    dataset: {},
    getAttribute: () => null,
    setAttribute: () => {},
  },
  head: { appendChild: () => {} },
  body: { appendChild: () => {} },
  createElement: () => ({
    style: {},
    dataset: {},
    classList: { add: () => {}, remove: () => {} },
    setAttribute: () => {},
    appendChild: () => {},
    getContext: () => null,
  }),
  createTextNode: () => ({}),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};
if (!globalThis.CustomEvent) {
  globalThis.CustomEvent = class CustomEvent extends Event {
    constructor(name, opts) {
      super(name);
      this.detail = opts?.detail;
    }
  };
}
globalThis.window = {
  localStorage: globalThis.localStorage,
  sessionStorage: globalThis.sessionStorage,
  document: globalThis.document,
  navigator: globalThis.navigator ?? { language: 'en-US' },
  location: { href: 'http://localhost/' },
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: (ev) => {
    dispatchedEvents.push({ type: ev.type, detail: ev.detail });
    return true;
  },
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
};

let bundleImportSeq = 0;
async function importBundledTsModule(entryRelPath) {
  const entry = path.join(rootDir, entryRelPath);
  const built = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
    define: {
      'import.meta.glob': 'globalThis.__viteGlobStub',
      'import.meta.env': '{}',
    },
    plugins: [
      {
        name: 'stub-non-js-and-ui',
        setup(build) {
          build.onResolve({ filter: /\.(css|svg|png|webp|jpg|jpeg|gif|woff2?)$/i }, (args) => ({
            path: args.path,
            namespace: 'asset-stub',
          }));
          build.onResolve({ filter: /^lucide-react(\/.*)?$|^pdfjs-dist(\/.*)?$|^@blocknote\// }, (args) => ({
            path: args.path,
            namespace: 'icon-stub',
          }));
          build.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({
            path: args.path,
            namespace: 'react-stub',
          }));
          build.onResolve({ filter: /\.\/(components\/)?(Editor|loadContent|LazyPickers)$/ }, (args) => ({
            path: args.path,
            namespace: 'editor-stub',
          }));
          build.onLoad({ filter: /.*/, namespace: 'asset-stub' }, () => ({
            contents: 'export default "";',
            loader: 'js',
          }));
          build.onLoad({ filter: /.*/, namespace: 'editor-stub' }, () => ({
            contents:
              'const noop = () => null; export default noop; export const schema = {}; export const editorDictionary = () => ({}); export const saveAsset = async () => ""; export const createExportEditor = () => ({ blocksToMarkdownLossy: async (blocks) => Array.isArray(blocks) ? blocks.map((b) => (typeof b?.content === "string" ? b.content : JSON.stringify(b?.content ?? ""))).join("\\n") : "" }); export const loadEditor = async () => ({ default: noop }); export const loadDatabase = async () => ({ default: noop }); export const loadedContent = {}; export const CoverPicker = noop; export const EmojiPicker = noop;',
            loader: 'js',
          }));
          build.onLoad({ filter: /.*/, namespace: 'icon-stub' }, () => ({
            contents: 'module.exports = new Proxy({}, { get: () => () => null });',
            loader: 'js',
          }));
          build.onLoad({ filter: /.*/, namespace: 'react-stub' }, () => ({
            contents:
              'const noop = () => null; export default new Proxy({}, { get: () => noop }); export const version = "19.0.0"; export const Component = class {}; export const PureComponent = class {}; export const Fragment = Symbol.for("react.fragment"); export const StrictMode = Symbol.for("react.strict_mode"); export const jsx = noop; export const jsxs = noop; export const jsxDEV = noop; export const createElement = noop; export const cloneElement = noop; export const createRef = () => ({ current: null }); export const isValidElement = () => false; export const Children = { map: () => [], toArray: () => [], count: () => 0, forEach: noop, only: (x) => x }; export const flushSync = (fn) => fn(); export const createRoot = () => ({ render: noop, unmount: noop }); export const hydrateRoot = () => ({ render: noop, unmount: noop }); export const unmountComponentAtNode = noop; export const findDOMNode = noop; export const memo = (fn) => fn; export const forwardRef = (fn) => fn; export const createContext = () => ({ Provider: noop, Consumer: noop }); export const createPortal = noop; export const Suspense = noop; export const lazy = () => noop; export const startTransition = (fn) => fn(); export const useTransition = () => [false, (fn) => fn()]; export const useSyncExternalStore = (_sub, get) => get(); export const useState = (v) => [typeof v === "function" ? v() : v, noop]; export const useReducer = (_r, v) => [v, noop]; export const useRef = (v) => ({ current: v }); export const useEffect = noop; export const useLayoutEffect = noop; export const useInsertionEffect = noop; export const useImperativeHandle = noop; export const useDebugValue = noop; export const useMemo = (fn) => fn(); export const useCallback = (fn) => fn; export const useContext = () => ({}); export const useId = () => "id"; export const useDeferredValue = (v) => v;',
            loader: 'js',
          }));
        },
      },
    ],
  });
  const code = `// seq:${++bundleImportSeq}\n` + built.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

// ---------------------------------------------------------------------------
// 1. 4-Domain Provenance Helpers & FSRS Mastery State
// ---------------------------------------------------------------------------
{
  const pdfCard = { id: 'c-pdf', source: { locator: { page: 14 } } };
  assert.equal(cardPage(pdfCard), 14);

  const channelCard = {
    id: 'c-chan',
    trace: { channelId: 'ch-arxiv', channelPostId: 'post-42', channelName: 'arXiv CS', author: 'LeCun' },
  };
  assert.deepEqual(cardTraceChannel(channelCard), {
    channelId: 'ch-arxiv',
    channelPostId: 'post-42',
    channelName: 'arXiv CS',
    author: 'LeCun',
  });

  const directConvCard = {
    id: 'c-conv-1',
    trace: {
      conversation: 'employee:emp-alpha',
      conversationTitle: 'Dr. Alpha',
      messageId: 'msg-99',
      author: 'Dr. Alpha',
      quote: 'Scaling law derivation',
    },
  };
  assert.deepEqual(cardTraceConversation(directConvCard), {
    conversation: 'employee:emp-alpha',
    conversationTitle: 'Dr. Alpha',
    messageId: 'msg-99',
    author: 'Dr. Alpha',
    quote: 'Scaling law derivation',
  });

  // Verify lossless fallback via trace.url when backend strips custom keys
  const convUrl = buildConversationTraceUrl({
    conversation: 'group:seminar-7',
    conversationTitle: 'AI Lab Seminar',
    messageId: 'm-777',
  });
  assert.deepEqual(cardTraceConversation({ id: 'c-conv-url', trace: { url: convUrl } }), {
    conversation: 'group:seminar-7',
    conversationTitle: 'AI Lab Seminar',
    messageId: 'm-777',
  });

  const directMissionCard = {
    id: 'c-mis-1',
    trace: {
      missionPageId: 'page-roadmap',
      missionBlockId: 'blk-h2-hyp',
      missionPageTitle: 'Q4 Research Roadmap',
      quote: 'Falsifiable benchmark target',
    },
  };
  assert.deepEqual(cardTraceMission(directMissionCard), {
    missionPageId: 'page-roadmap',
    missionBlockId: 'blk-h2-hyp',
    missionPageTitle: 'Q4 Research Roadmap',
    quote: 'Falsifiable benchmark target',
  });

  const missionUrl = buildMissionTraceUrl({
    missionPageId: 'page-roadmap',
    missionBlockId: 'blk-todo-3',
    missionPageTitle: 'Q4 Research Roadmap',
  });
  assert.deepEqual(cardTraceMission({ id: 'c-mis-url', trace: { url: missionUrl } }), {
    missionPageId: 'page-roadmap',
    missionBlockId: 'blk-todo-3',
    missionPageTitle: 'Q4 Research Roadmap',
  });

  assert.equal(cardTraceConversation({ id: 'empty' }), null);
  assert.equal(cardTraceMission({ id: 'empty' }), null);

  // FSRS Mastery states (none / due / learning / mastered)
  const now = Date.parse('2026-11-26T00:00:00Z');
  assert.equal(cardFsrsMastery({ id: 'n0' }, now), 'none');
  assert.equal(cardFsrsMastery({ id: 'n1', review: { enabled: false } }, now), 'none');
  assert.equal(
    cardFsrsMastery(
      { id: 'n2', review: { enabled: true, schedule: { due: '2026-11-25T12:00:00Z', stability: 2 } } },
      now,
    ),
    'due',
  );
  assert.equal(
    cardFsrsMastery(
      {
        id: 'n3',
        review: {
          enabled: true,
          schedule: { due: '2026-11-27T00:00:00Z', stability: 1.8, scheduled_days: 1, state: 1, reps: 1 },
        },
      },
      now,
    ),
    'learning',
  );
  assert.equal(
    cardFsrsMastery(
      {
        id: 'n4',
        review: {
          enabled: true,
          schedule: { due: '2026-12-15T00:00:00Z', stability: 14.5, scheduled_days: 19, state: 2, reps: 4 },
        },
      },
      now,
    ),
    'mastered',
  );
  console.log('PASS 1: 4-domain provenance helpers & FSRS mastery classification');
}

// ---------------------------------------------------------------------------
// 2. Spotlight Tour Bounding-Box Camera Math & Branch Spotlighting
// ---------------------------------------------------------------------------
{
  assert.equal(easeOutQuint(0), 0);
  assert.equal(easeOutQuint(1), 1);
  assert.ok(easeOutQuint(0.5) > 0.9, 'easeOutQuint decelerates smoothly');

  const tourCards = [
    { id: 'root', title: 'Central Thesis' },
    { id: 'b1', parentId: 'root', title: 'Branch 1' },
    { id: 'b1-1', parentId: 'b1', title: 'Leaf 1.1' },
    { id: 'b1-2', parentId: 'b1', title: 'Leaf 1.2' },
    { id: 'b2', parentId: 'root', title: 'Branch 2', collapsed: true },
    { id: 'b2-hidden', parentId: 'b2', title: 'Hidden Child' },
    { id: 'b3', parentId: 'root', title: 'Branch 3' },
  ];

  const layout = computeMindMapLayout({
    cards: tourCards,
    draggedPositions: {},
    layoutStructure: 'balanced',
    measuredHeights: {},
  });

  const steps = buildSpotlightTourSteps(tourCards, layout);
  assert.deepEqual(
    steps.map((s) => s.id),
    ['root', 'b1', 'b1-1', 'b1-2', 'b2', 'b3'],
    'DFS Spotlight Tour visits visible branches in pre-order and skips collapsed descendants',
  );

  const subSteps = buildSpotlightTourSteps(tourCards, layout, 'b1');
  assert.deepEqual(subSteps.map((s) => s.id), ['b1', 'b1-1', 'b1-2']);

  const activeSet = computeSpotlightActiveSet('b1', tourCards);
  assert.equal(activeSet.focusId, 'b1');
  assert.deepEqual([...activeSet.ancestorIds], ['root']);
  assert.deepEqual([...activeSet.directChildIds].sort(), ['b1-1', 'b1-2']);
  assert.equal(activeSet.activeNodeIds.has('b3'), false, 'Unrelated cousin branch is dimmed');
  assert.equal(activeSet.activeEdgeIds.has('tree-b1'), true);
  assert.equal(activeSet.activeEdgeIds.has('tree-b1-1'), true);
  assert.equal(activeSet.activeEdgeIds.has('tree-b3'), false);

  const cam = computeSpotlightCamera({
    focusCardId: 'b1',
    cards: tourCards,
    layout,
    viewportWidth: 960,
    viewportHeight: 680,
  });
  assert.ok(cam !== null);
  assert.ok(cam.zoom >= MIN_ZOOM && cam.zoom <= MAX_ZOOM);
  assert.ok(cam.bounds.width > NODE_WIDTH, 'Bounding box spans focus node + direct children');
  // Verify the bounding box center lands cleanly inside the padded viewport center
  const worldCenterX = cam.bounds.minX + cam.bounds.width / 2;
  const screenCenterX = worldCenterX * cam.zoom + cam.pan.x;
  assert.ok(Math.abs(screenCenterX - 480) <= 2, `Expected horizontal center ~480, got ${screenCenterX}`);
  console.log('PASS 2: Spotlight Tour DFS steps, branch spotlighting & camera bounding-box framing');
}

// ---------------------------------------------------------------------------
// 3. PageMindMapLens Block-Tree Builder, Checklist Rollup & 1-Click Materialize
// ---------------------------------------------------------------------------
{
  const sendMod = await importBundledTsModule('src/renderer/src/mission-notebook/sendToStudyLibrary.ts');
  const innovMod = await importBundledTsModule('src/renderer/src/mission-notebook/missionInnovations.ts');
  const { buildMissionPageMindMapTree, materializePageToStudyMindMap, jumpToStudyMindMap } = sendMod;
  const { toggleChecklistBlockInTree } = innovMod;

  const samplePage = {
    id: 'page-alpha-1',
    title: 'Autonomous Research Architecture',
    icon: 'icon:Rocket:blue',
    color: 'blue',
    blocks: [
      {
        id: 'h1-core',
        type: 'heading',
        props: { level: 1 },
        content: [{ type: 'text', text: 'Core Engine', styles: {} }],
      },
      {
        id: 'p-intro',
        type: 'paragraph',
        content: 'Lead-in overview of the core engine.',
        children: [
          {
            id: 'chk-nested-1',
            type: 'checkListItem',
            props: { checked: true },
            content: 'Implement zero-copy IPC transport',
          },
          {
            id: 'bul-nested-1',
            type: 'bulletListItem',
            content: 'Support reconnection backoff',
          },
        ],
      },
      {
        id: 'h2-eval',
        type: 'heading',
        props: { level: 2 },
        content: 'Evaluation Pipeline',
      },
      {
        id: 'chk-eval-1',
        type: 'checkListItem',
        props: { checked: false },
        content: 'Run 4-GPU ablation suite',
      },
      {
        id: 'tog-eval-2',
        type: 'toggle',
        content: 'Edge Cases',
        children: [
          {
            id: 'chk-eval-deep',
            type: 'checkListItem',
            props: { checked: true },
            content: 'Verify OOM recovery',
          },
        ],
      },
      {
        id: 'h3-metrics',
        type: 'heading',
        props: { level: 3 },
        content: 'Latency Metrics',
      },
      {
        id: 'call-1',
        type: 'callout',
        props: { emoji: '⚡', backgroundColor: 'orange' },
        content: 'Sub-16ms frame budget strictly enforced',
      },
      {
        id: 'h1-deploy',
        type: 'heading',
        props: { level: 1 },
        content: 'Deployment',
      },
      {
        id: 'num-1',
        type: 'numberedListItem',
        content: 'Sign release bundle',
      },
    ],
  };

  const tree = buildMissionPageMindMapTree(samplePage);
  assert.equal(tree.root.title, 'Autonomous Research Architecture');
  assert.equal(tree.root.children.length, 2, 'Root has 2 H1 branches');
  const [h1Core, h1Deploy] = tree.root.children;
  assert.equal(h1Core.title, 'Core Engine');
  assert.equal(h1Core.excerpt, 'Lead-in overview of the core engine.');
  assert.equal(h1Deploy.title, 'Deployment');

  // Under H1 Core Engine: nested paragraph children (chk-nested-1, bul-nested-1) + H2 Evaluation Pipeline
  assert.deepEqual(
    h1Core.children.map((c) => c.blockId),
    ['chk-nested-1', 'bul-nested-1', 'h2-eval'],
  );
  const h2Eval = h1Core.children[2];
  assert.deepEqual(
    h2Eval.children.map((c) => c.blockId),
    ['chk-eval-1', 'tog-eval-2', 'h3-metrics'],
  );
  const h3Metrics = h2Eval.children[2];
  assert.equal(h3Metrics.children[0].blockId, 'call-1');
  assert.equal(h3Metrics.children[0].color, 'orange');

  // Verify Checklist Progress Ring Rollup across multi-level branches
  assert.equal(tree.root.todoTotal, 3);
  assert.equal(tree.root.todoDone, 2);
  assert.equal(tree.root.todoPct, 67);
  assert.equal(h2Eval.todoTotal, 2);
  assert.equal(h2Eval.todoDone, 1);
  assert.equal(h2Eval.todoPct, 50);

  // Verify live reverse toggle updates checklist rollup to 100%
  const toggled = toggleChecklistBlockInTree(samplePage.blocks, 'chk-eval-1');
  assert.equal(toggled.changed, true);
  assert.equal(toggled.nextChecked, true);
  const updatedTree = buildMissionPageMindMapTree({ ...samplePage, blocks: toggled.blocks });
  assert.equal(updatedTree.root.todoDone, 3);
  assert.equal(updatedTree.root.todoPct, 100);

  // Verify 1-click materializePageToStudyMindMap via mocked window.native.hostCall
  const lensMod = await importBundledTsModule('src/renderer/src/mission-notebook/components/PageMindMapLens.tsx');
  assert.equal(typeof lensMod.PageMindMapLens, 'function');

  const rpcLog = [];
  const storedCards = [];
  let rev = 1;
  storageMap.clear();
  dispatchedEvents.length = 0;

  globalThis.window.native = {
    hostCall: async (command, args) => {
      rpcLog.push({ command, args });
      if (command === 'reader.call' && args.method === 'study.create') {
        return { id: 'set-materialized-1', revision: rev, cards: [] };
      }
      if (command === 'reader.call' && args.method === 'study.note.create') {
        assert.equal(args.params.expectedRevision, rev);
        rev += 1;
        const newCard = {
          id: `card-${storedCards.length + 1}`,
          title: args.params.title,
          text: args.params.text,
          color: args.params.color,
          parentId: args.params.parentId ?? null,
          trace: { url: args.params.trace.url }, // simulate strict study.cjs keeping only trace.url!
        };
        storedCards.push(newCard);
        return { id: 'set-materialized-1', revision: rev, cards: [...storedCards] };
      }
      return {};
    },
  };

  const materialized = await materializePageToStudyMindMap(samplePage);
  assert.equal(materialized.studySetId, 'set-materialized-1');
  assert.equal(materialized.rootCardId, 'card-1');
  assert.equal(materialized.cardCount, tree.flatNodes.length);

  // Verify parentId hierarchy & lossless trace round-trip even when backend only persists trace.url
  const rootCard = storedCards[0];
  assert.equal(rootCard.parentId, null);
  const h1CoreCard = storedCards.find((c) => c.title === 'Core Engine');
  assert.equal(h1CoreCard.parentId, rootCard.id);
  const h2EvalCard = storedCards.find((c) => c.title === 'Evaluation Pipeline');
  assert.equal(h2EvalCard.parentId, h1CoreCard.id);
  const h3MetricsCard = storedCards.find((c) => c.title === 'Latency Metrics');
  assert.equal(h3MetricsCard.parentId, h2EvalCard.id);
  assert.deepEqual(cardTraceMission(h3MetricsCard), {
    missionPageId: 'page-alpha-1',
    missionBlockId: 'h3-metrics',
    missionPageTitle: 'Autonomous Research Architecture',
  });

  // Verify jumpToStudyMindMap contract ({ studySetId, cardId })
  await jumpToStudyMindMap(materialized.studySetId, materialized.rootCardId);
  assert.deepEqual(JSON.parse(storageMap.get('aexus.readerTargetJump')), {
    studySetId: 'set-materialized-1',
    cardId: 'card-1',
  });
  assert.ok(
    rpcLog.some(
      (entry) => entry.command === 'view.open' && entry.args?.kind === 'library' && entry.args?.librarySection === 'reader',
    ),
  );
  assert.deepEqual(dispatchedEvents.at(-1), {
    type: 'aexus:jump-reader-document',
    detail: { studySetId: 'set-materialized-1', cardId: 'card-1' },
  });
  console.log('PASS 3: PageMindMapLens block-tree, checklist rollup, materialize & jumpToStudyMindMap');
}

// ---------------------------------------------------------------------------
// 4. Reverse Cross-Module Jump Contracts (NativeStudyStudio -> Messages & Plan)
// ---------------------------------------------------------------------------
{
  const studioMod = await importBundledTsModule('src/renderer/src/library/NativeStudyStudio.tsx');
  const { buildCrossModuleJumpDispatch } = studioMod;

  const empJump = buildCrossModuleJumpDispatch({
    id: 'c1',
    trace: { conversation: 'employee:bot-sec', messageId: 'msg-12' },
  });
  assert.deepEqual(empJump, {
    kind: 'chat',
    storageKey: 'aexus.chatTargetJump',
    storageValue: JSON.stringify({ conversation: 'employee:bot-sec', messageId: 'msg-12' }),
    viewOpenArgs: { kind: 'messages', employee: 'bot-sec' },
    eventName: 'aexus:jump-chat-message',
    eventDetail: { conversation: 'employee:bot-sec', messageId: 'msg-12' },
  });

  const grpJump = buildCrossModuleJumpDispatch({
    id: 'c2',
    trace: { conversation: 'group:tribunal-1', messageId: 'msg-88' },
  });
  assert.deepEqual(grpJump.viewOpenArgs, { kind: 'messages', chatId: 'tribunal-1' });

  const chJump = buildCrossModuleJumpDispatch({
    id: 'c3',
    trace: { conversation: 'channel:arxiv-feed' },
  });
  assert.deepEqual(chJump.viewOpenArgs, { kind: 'messages', channelId: 'arxiv-feed' });

  const missionJump = buildCrossModuleJumpDispatch({
    id: 'c4',
    trace: { missionPageId: 'page-spec-9', missionBlockId: 'blk-42', missionPageTitle: 'Spec 9' },
  });
  assert.deepEqual(missionJump, {
    kind: 'mission',
    pageId: 'page-spec-9',
    blockId: 'blk-42',
    viewOpenArgs: { kind: 'plan' },
    eventName: 'aexus:jump-mission-page',
    eventDetail: { pageId: 'page-spec-9', blockId: 'blk-42' },
  });

  assert.equal(buildCrossModuleJumpDispatch({ id: 'c5', source: { locator: { page: 3 } } }), null);
  console.log('PASS 4: Reverse cross-module jump contracts (employee/group/channel chat & Mission page/block)');
}

// ---------------------------------------------------------------------------
// 5. Cold-Start StudioTarget (parseReaderJumpTarget) & Chat Quote Jump Contract
// ---------------------------------------------------------------------------
{
  const libMod = await importBundledTsModule('src/renderer/src/components/LibraryView.tsx');
  const studioMod = await importBundledTsModule('src/renderer/src/library/NativeStudyStudio.tsx');
  const { parseReaderJumpTarget } = libMod;
  const { buildCrossModuleJumpDispatch } = studioMod;

  const coldJump = parseReaderJumpTarget(
    {
      documentId: ' doc-pdf-7 ',
      studySetId: ' set-neuro-1 ',
      cardId: ' card-focus-9 ',
      page: 18,
      quote: ' Cortical column predictive coding ',
    },
    1,
  );
  assert.deepEqual(coldJump, {
    documentId: 'doc-pdf-7',
    studySetId: 'set-neuro-1',
    cardId: 'card-focus-9',
    page: 18,
    quote: 'Cortical column predictive coding',
    jumpSeq: 1,
  });

  const cardOnlyJump = parseReaderJumpTarget({ studySetId: 'set-neuro-1', cardId: 'card-42' }, 2);
  assert.deepEqual(cardOnlyJump, {
    studySetId: 'set-neuro-1',
    cardId: 'card-42',
    jumpSeq: 2,
  });
  assert.equal(parseReaderJumpTarget({}, 3), null);
  assert.equal(parseReaderJumpTarget(null, 4), null);

  // Verify buildCrossModuleJumpDispatch preserves quote: { text, offset: 0 } for Chat jumps
  const quotedChatJump = buildCrossModuleJumpDispatch({
    id: 'c-quote-1',
    trace: {
      conversation: 'employee:bot-research',
      messageId: 'msg-501',
      quote: 'Theorem 4 establishes bounded regret',
    },
  });
  assert.deepEqual(quotedChatJump.eventDetail, {
    conversation: 'employee:bot-research',
    messageId: 'msg-501',
    quote: { text: 'Theorem 4 establishes bounded regret', offset: 0 },
  });
  assert.deepEqual(JSON.parse(quotedChatJump.storageValue), {
    conversation: 'employee:bot-research',
    messageId: 'msg-501',
    quote: { text: 'Theorem 4 establishes bounded regret', offset: 0 },
  });

  // Verify PageView full-height MindMap Lens auto-reveals editor ('full' -> 'split-side') & block:<id>
  const pageViewMod = await importBundledTsModule(
    'src/renderer/src/mission-notebook/components/PageView.tsx',
  );
  const { resolveLensModeForBlockTarget } = pageViewMod;
  assert.deepEqual(
    resolveLensModeForBlockTarget({
      lensOpen: true,
      lensMode: 'full',
      pageId: 'page-1',
      blockTarget: { pageId: 'page-1', blockId: 'blk-target-7', request: 1 },
    }),
    {
      nextLensMode: 'split-side',
      switchedFromFull: true,
      highlightNodeId: 'block:blk-target-7',
    },
  );
  assert.deepEqual(
    resolveLensModeForBlockTarget({
      lensOpen: true,
      lensMode: 'full',
      pageId: 'page-1',
      blockTarget: { pageId: 'other-page', blockId: 'blk-target-7', request: 2 },
    }),
    {
      nextLensMode: 'full',
      switchedFromFull: false,
      highlightNodeId: null,
    },
  );
  console.log('PASS 5: Cold-start StudioTarget (cardId/page/quote/jumpSeq), Chat quote jump & full-lens block reveal');
}

// ---------------------------------------------------------------------------
// 6. Spotlight Tour Adaptive Guards (Empty Steps / Missing Root / Clamp / Inactive Pause)
// ---------------------------------------------------------------------------
{
  const layoutMod = await import('../src/renderer/src/library/mindmapLayout.ts');
  const { reconcileSpotlightTourState } = layoutMod;

  // Empty steps (all nodes deleted or hidden) -> auto-exit Spotlight Tour immediately
  assert.deepEqual(
    reconcileSpotlightTourState({
      spotlightOpen: true,
      spotlightAutoPlay: true,
      spotlightIndex: 2,
      spotlightRootId: null,
      stepsCount: 0,
      hasRootCard: false,
      active: true,
    }),
    { shouldStop: true, nextIndex: 0, nextAutoPlay: false },
  );

  // Subtree root deleted from cards -> auto-exit Spotlight Tour immediately
  assert.deepEqual(
    reconcileSpotlightTourState({
      spotlightOpen: true,
      spotlightAutoPlay: false,
      spotlightIndex: 0,
      spotlightRootId: 'deleted-branch-id',
      stepsCount: 3,
      hasRootCard: false,
      active: true,
    }),
    { shouldStop: true, nextIndex: 0, nextAutoPlay: false },
  );

  // Node deletion shrinks steps from 6 to 3 while index was 5 -> clamp to 2
  assert.deepEqual(
    reconcileSpotlightTourState({
      spotlightOpen: true,
      spotlightAutoPlay: true,
      spotlightIndex: 5,
      spotlightRootId: 'b1',
      stepsCount: 3,
      hasRootCard: true,
      active: true,
    }),
    { shouldStop: false, nextIndex: 2, nextAutoPlay: true },
  );

  // Pane becomes inactive -> auto-pause autoplay timer without losing step position
  assert.deepEqual(
    reconcileSpotlightTourState({
      spotlightOpen: true,
      spotlightAutoPlay: true,
      spotlightIndex: 1,
      spotlightRootId: null,
      stepsCount: 4,
      hasRootCard: true,
      active: false,
    }),
    { shouldStop: false, nextIndex: 1, nextAutoPlay: false },
  );
  console.log('PASS 6: Spotlight Tour empty-node auto-exit, deleted-root guard, index clamping & inactive pause');
}

// ---------------------------------------------------------------------------
// 7. Cyclic & Over-Deep (>64) Block Tree Guards Across All Traversal Paths
// ---------------------------------------------------------------------------
{
  const sendMod = await importBundledTsModule('src/renderer/src/mission-notebook/sendToStudyLibrary.ts');
  const innovMod = await importBundledTsModule('src/renderer/src/mission-notebook/missionInnovations.ts');
  const railMod = await importBundledTsModule(
    'src/renderer/src/mission-notebook/components/DocumentOutlineRail.tsx',
  );

  // 2-node mutual cycle + self-cycle
  const cycA = {
    id: 'cyc-a',
    type: 'heading',
    props: { level: 1 },
    content: 'Cyclic Heading A',
    children: [],
  };
  const cycB = {
    id: 'cyc-b',
    type: 'checkListItem',
    props: { checked: false },
    content: 'Cyclic Task B',
    children: [],
  };
  cycA.children.push(cycB, cycA);
  cycB.children.push(cycA);

  // 85-level deep chain exceeding MAX_BLOCK_DEPTH = 64
  let deepRoot = {
    id: 'deep-0',
    type: 'toggle',
    content: 'Level 0',
    children: [],
  };
  let cursor = deepRoot;
  for (let d = 1; d <= 85; d++) {
    const next = {
      id: `deep-${d}`,
      type: d % 2 === 0 ? 'checkListItem' : 'heading',
      props: d % 2 === 0 ? { checked: true } : { level: 2 },
      content: `Level ${d} content`,
      children: [],
    };
    cursor.children.push(next);
    cursor = next;
  }

  const pathologicalBlocks = [cycA, deepRoot];
  const pathologicalPage = {
    id: 'page-cyclic',
    title: 'Cyclic Stress Test',
    icon: '',
    color: 'purple',
    blocks: pathologicalBlocks,
  };

  const cyclicTree = sendMod.buildMissionPageMindMapTree(pathologicalPage);
  assert.ok(cyclicTree.flatNodes.length > 2 && cyclicTree.flatNodes.length < 80);
  assert.ok(
    cyclicTree.flatNodes.every((n) => n.depth <= sendMod.MAX_BLOCK_DEPTH + 1),
    'MindMap tree depth strictly bounded by MAX_BLOCK_DEPTH',
  );
  assert.ok(
    cyclicTree.nodeById.has('block:cyc-a'),
    'Block nodes use canonical block:<blockId> IDs for synchronous Lens highlighting',
  );

  const todos = innovMod.extractWorkspaceTodos([pathologicalPage]);
  assert.ok(todos.length >= 1 && todos.length <= 40);

  const progress = innovMod.countPageChecklistProgress(pathologicalBlocks);
  assert.ok(progress.total >= 1 && progress.done >= 0);

  const toggledCyclic = innovMod.toggleChecklistBlockInTree(pathologicalBlocks, 'cyc-b');
  assert.equal(toggledCyclic.changed, true);
  assert.equal(toggledCyclic.nextChecked, true);

  const headings = railMod.extractHeadings(pathologicalBlocks);
  assert.ok(headings.length >= 1 && headings.length <= 40);

  const stats = railMod.computePageStats(pathologicalBlocks);
  assert.ok(stats.words > 0 && stats.blockCount > 0);
  console.log('PASS 7: Cyclic block.children & >64-depth protection across MindMap, Todos, Checklist & OutlineRail');
}

// ---------------------------------------------------------------------------
// 8. Batch Fast-Path (study.notes.batchCreate), METHOD_NOT_FOUND Fallback & Web api.call Bridge
// ---------------------------------------------------------------------------
{
  const sendMod = await importBundledTsModule('src/renderer/src/mission-notebook/sendToStudyLibrary.ts');
  const { materializePageToStudyMindMap, sendMissionPageToStudyLibrary, jumpToStudyMindMap } = sendMod;

  const ALLOWED_BATCH_KEYS = new Set([
    'clientId',
    'parentClientId',
    'parentId',
    'title',
    'text',
    'note',
    'color',
    'tags',
    'trace',
    'submap',
    'x',
    'y',
    'zoneId',
  ]);

  const multiLevelPage = {
    id: 'page-batch-1',
    title: 'Batch Materialization Spec',
    icon: '',
    color: 'teal',
    blocks: [
      { id: 'b-h1', type: 'heading', props: { level: 1 }, content: 'Architecture' },
      {
        id: 'b-tog',
        type: 'toggle',
        content: 'Subsystems',
        children: [
          { id: 'b-chk-1', type: 'checkListItem', props: { checked: true }, content: 'Batch RPC' },
          { id: 'b-chk-2', type: 'checkListItem', props: { checked: false }, content: 'Web Bridge' },
        ],
      },
      { id: 'b-h2', type: 'heading', props: { level: 2 }, content: 'Verification' },
    ],
  };

  // 8A: Web Browser Mode (window.native is completely undefined!) + study.notes.batchCreate 1-RPC fast path
  delete globalThis.window.native;
  const webCalls = [];
  const prevAgents = globalThis.window.agents;
  globalThis.window.agents = {
    mode: 'web',
    filePath: () => '',
    rendererReady: () => {},
    onEvent: () => () => {},
    onUiRequest: () => () => {},
    answerUi: () => {},
    openExternal: async () => {},
    call: async (command, args) => {
      webCalls.push({ command, args });
      if (command === 'reader.call' && args?.method === 'study.create') {
        return { setId: 'web-set-1', revision: 1, cards: [] };
      }
      if (command === 'reader.call' && args?.method === 'study.notes.batchCreate') {
        const items = args.params.items;
        const seenClientIds = new Set();
        const created = items.map((item, idx) => {
          for (const k of Object.keys(item)) {
            assert.ok(ALLOWED_BATCH_KEYS.has(k), `Disallowed batchCreate key: ${k}`);
          }
          if (item.parentClientId) {
            assert.ok(
              seenClientIds.has(item.parentClientId),
              'parentClientId must reference an earlier item in topological order',
            );
          }
          seenClientIds.add(item.clientId);
          return {
            id: `batch-card-${idx + 1}`,
            title: item.title,
            parentId: item.parentClientId ? `resolved:${item.parentClientId}` : null,
            trace: item.trace,
          };
        });
        return {
          id: 'web-set-1',
          revision: 2,
          lastInsertedCard: created[0].id,
          cards: created,
        };
      }
      if (command === 'assets.children') {
        return { entries: [{ name: 'Batch Materialization Spec.md' }] };
      }
      if (command === 'reader.call' && args?.method === 'import.begin') {
        return { uploadId: 'up-web-1' };
      }
      if (command === 'reader.call' && args?.method === 'import.chunk') {
        return { ok: true };
      }
      if (command === 'reader.call' && args?.method === 'import.finish') {
        return { document: { id: 'doc-web-99' } };
      }
      return {};
    },
  };
  const webSendMod = await importBundledTsModule('src/renderer/src/mission-notebook/sendToStudyLibrary.ts');

  try {
    const {
      materializePageToStudyMindMap,
      sendMissionPageToStudyLibrary,
      jumpToStudyMindMap,
    } = webSendMod;
    const fastRes = await materializePageToStudyMindMap(multiLevelPage);
    assert.equal(fastRes.studySetId, 'web-set-1');
    assert.equal(fastRes.rootCardId, 'batch-card-1');
    assert.equal(fastRes.cardCount, 6);
    const noteCreateRpcs = webCalls.filter(
      (c) => c.command === 'reader.call' && c.args?.method === 'study.note.create',
    );
    const batchCreateRpcs = webCalls.filter(
      (c) => c.command === 'reader.call' && c.args?.method === 'study.notes.batchCreate',
    );
    assert.equal(batchCreateRpcs.length, 1, 'Entire tree materialized in 1 single batchCreate RPC');
    assert.equal(noteCreateRpcs.length, 0, 'Zero per-node RPCs when batchCreate is supported');

    // Verify sendMissionPageToStudyLibrary & jumpToStudyMindMap also succeed in Web mode via api.call
    const importedDoc = await sendMissionPageToStudyLibrary(
      { ...multiLevelPage, createdAt: 1, updatedAt: 1 },
      { pages: [multiLevelPage], settings: {} },
    );
    assert.equal(importedDoc.documentId, 'doc-web-99');
    assert.equal(importedDoc.fileName, 'Batch Materialization Spec (2).md');

    await jumpToStudyMindMap('web-set-1', 'batch-card-1');
    assert.ok(
      webCalls.some((c) => c.command === 'view.open' && c.args?.kind === 'library'),
      'jumpToStudyMindMap routes view.open over Web api.call when window.native is absent',
    );
  } finally {
    globalThis.window.agents = prevAgents;
  }

  // 8B: Explicit METHOD_NOT_FOUND fallback -> level-ordered (depth 0, then 1, then 2, then 3) study.note.create
  const fallbackCreated = [];
  let fbRev = 1;
  globalThis.window.native = {
    hostCall: async (command, args) => {
      if (command === 'reader.call' && args.method === 'study.create') {
        return { setId: 'fb-set-1', revision: fbRev, cards: [] };
      }
      if (command === 'reader.call' && args.method === 'study.notes.batchCreate') {
        const err = new Error('Method is not declared in schema.json: study.notes.batchCreate');
        err.code = 'METHOD_NOT_FOUND';
        throw err;
      }
      if (command === 'reader.call' && args.method === 'study.note.create') {
        assert.equal(args.params.expectedRevision, fbRev);
        fbRev += 1;
        const card = {
          id: `fb-card-${fallbackCreated.length + 1}`,
          title: args.params.title,
          parentId: args.params.parentId ?? null,
        };
        fallbackCreated.push(card);
        return { id: 'fb-set-1', revision: fbRev, card };
      }
      return {};
    },
  };

  const fbRes = await materializePageToStudyMindMap(multiLevelPage);
  assert.equal(fbRes.studySetId, 'fb-set-1');
  assert.equal(fbRes.rootCardId, 'fb-card-1');
  assert.equal(fbRes.cardCount, 6);
  // Level 0: root ('Batch Materialization Spec')
  // Level 1: 'Architecture' (H1)
  // Level 2: 'Subsystems' (toggle under H1) AND 'Verification' (H2 under H1) — both depth 2 before depth 3!
  // Level 3: '☑ Batch RPC', '☐ Web Bridge'
  assert.equal(fallbackCreated[0].title, 'Batch Materialization Spec');
  assert.equal(fallbackCreated[1].title, 'Architecture');
  assert.deepEqual(
    fallbackCreated.slice(2, 4).map((c) => c.title),
    ['Subsystems', 'Verification'],
    'Fallback groups creations cleanly by tree depth level',
  );
  console.log('PASS 8: Web api.call compatibility, 1-RPC study.notes.batchCreate fast path & METHOD_NOT_FOUND level-order fallback');
}

// ---------------------------------------------------------------------------
// 9. Viewport Bounding-Box Culling & Source-Level Audit Invariants (Locked Page, Pointer Capture, CSS)
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');
  const viewportMod = await importBundledTsModule('src/renderer/src/library/mindmapViewport.ts');
  const { computeVisibleWorldRect, isRectInViewport, isEdgeInViewport } = viewportMod;

  // Unmeasured viewport (0x0) returns null -> keeps all nodes safe
  assert.equal(computeVisibleWorldRect({ x: 0, y: 0 }, 1, 0, 0, 240), null);
  assert.equal(isRectInViewport(99999, 99999, 240, 60, null), true);

  // 800x600 viewport at pan=(0,0), zoom=1, overscan=200 -> world rect [-200..1000, -200..800]
  const rect = computeVisibleWorldRect({ x: 0, y: 0 }, 1, 800, 600, 200);
  assert.equal(isRectInViewport(120, 140, 240, 60, rect), true);
  assert.equal(isRectInViewport(3200, 2400, 240, 60, rect), false);
  assert.equal(isEdgeInViewport(100, 100, 400, 300, rect), true);
  assert.equal(isEdgeInViewport(2800, 2200, 3400, 2600, rect), false);

  // Verify locked-page guards in PageView.tsx
  const pageViewSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/mission-notebook/components/PageView.tsx'),
    'utf8',
  );
  assert.match(
    pageViewSrc,
    /const applyEmptyStarter = \([^)]*\) => \{\s*if \(page\.locked\) return;/,
    'applyEmptyStarter blocks mutations when page.locked is true',
  );
  assert.match(
    pageViewSrc,
    /className="page-title"[\s\S]*?onKeyDown=\{\(e\) => \{\s*if \(page\.locked\) return;/,
    '.page-title Enter handler blocks showDescription mutation when page.locked is true',
  );
  assert.match(
    pageViewSrc,
    /parent\?\.database &&\s*!page\.locked &&[\s\S]*?className="record-template-options"/,
    '.record-template-options is hidden when page.locked is true',
  );
  assert.match(
    pageViewSrc,
    /!blocksDeferred &&\s*!page\.locked &&[\s\S]*?className="empty-page-actions"/,
    '.empty-page-actions is hidden when page.locked is true',
  );

  // Verify pointer-loss / blur / visibilitychange drag safety across all 5 splitters & canvases
  for (const rel of [
    'src/renderer/src/library/NativeStudyStudio.tsx',
    'src/renderer/src/library/NativeMindMapPane.tsx',
    'src/renderer/src/library/NativeStudyDocumentPane.tsx',
    'src/renderer/src/mission-notebook/components/PageMindMapLens.tsx',
    'src/renderer/src/mission-notebook/App.tsx',
  ]) {
    const src = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    assert.ok(src.includes('onLostPointerCapture'), `${rel} implements onLostPointerCapture`);
    assert.ok(src.includes('visibilitychange'), `${rel} cleans up drags on visibilitychange`);
    assert.ok(src.includes("'blur'"), `${rel} cleans up drags on window blur`);
  }

  // Verify CSS non-overlap & search-dimmed inline-edit exemption
  const studioCss = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/styles/library-studio.css'),
    'utf8',
  );
  assert.ok(
    studioCss.includes('.mn-node.is-search-dimmed.is-editing') &&
      studioCss.includes('.mn-node.is-search-dimmed:focus-within'),
    'library-studio.css exempts editing/focused nodes from search dimming',
  );
  assert.ok(
    studioCss.includes('.mn-facet-bar ~ .mn-focus-bar ~ .mn-node-quickbar') &&
      studioCss.includes('top: 134px'),
    'library-studio.css offsets quickbar & map-search to top: 134px when facet-bar and focus-bar stack',
  );
  console.log('PASS 9: Viewport culling math, locked-page guards, pointer-capture cleanup & CSS stacking invariants');
}

// ---------------------------------------------------------------------------
// 10. Round 3 Final Polish Gates (Flow Jump Mark, Web CSS Zoom Scale, activeDocRef, Dialogs/Home Guards, Quickbar Offset & Deferred Block Reveal)
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');
  const layoutMod = await import('../src/renderer/src/library/mindmapLayout.ts');
  const { getRootZoomScale } = layoutMod;

  // 10A: getRootZoomScale() behavioral test across Desktop (1) and Web --page-zoom (1.5 / invalid)
  const prevGetComputedStyle = globalThis.getComputedStyle;
  let mockedZoom = '';
  globalThis.getComputedStyle = () => ({ zoom: mockedZoom });
  try {
    assert.equal(getRootZoomScale(), 1, 'Empty zoom defaults cleanly to 1');
    mockedZoom = '1.5';
    assert.equal(getRootZoomScale(), 1.5, 'Web --page-zoom 1.5 resolves to 1.5');
    mockedZoom = '0';
    assert.equal(getRootZoomScale(), 1, 'Non-positive zoom falls back safely to 1');
    mockedZoom = 'normal';
    assert.equal(getRootZoomScale(), 1, 'Keyword zoom falls back safely to 1');
  } finally {
    if (prevGetComputedStyle) globalThis.getComputedStyle = prevGetComputedStyle;
    else delete globalThis.getComputedStyle;
  }

  // 10B: Flow-document highlight jump attribute alignment & cross-section pendingFlowJumpCardRef
  const docPaneSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeStudyDocumentPane.tsx'),
    'utf8',
  );
  assert.ok(
    !docPaneSrc.includes('mark.nsp-flow-mark[data-card-id='),
    'Legacy mismatched data-card-id selector is completely removed from flow jump',
  );
  const flowMarkQueryMatches = docPaneSrc.match(/mark\.nsp-flow-mark\[data-flow-hl-card=/g) || [];
  assert.ok(
    flowMarkQueryMatches.length >= 2 && docPaneSrc.includes('pendingFlowJumpCardRef'),
    'Both immediate flow jump and post-render async section <mark> effect scroll data-flow-hl-card via pendingFlowJumpCardRef',
  );
  assert.match(
    docPaneSrc,
    /const scale = getRootZoomScale\(\)\s+const r = event\.currentTarget\.getBoundingClientRect\(\)\s+const vw = window\.innerWidth \/ scale\s+const vh = window\.innerHeight \/ scale/,
    'marginPopover divides window.innerWidth/innerHeight and rect left/top by getRootZoomScale()',
  );

  // 10C: Web CSS zoom coordinate scaling in NativeMindMapPane & PageMindMapLens + inspectorOpen Esc dep
  const mmPaneSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeMindMapPane.tsx'),
    'utf8',
  );
  const mmScaleCount = (mmPaneSrc.match(/getRootZoomScale\(\)/g) || []).length;
  assert.ok(
    mmScaleCount >= 14,
    `NativeMindMapPane normalizes camera, marquee, pan, wheel, double-click, drag, contextMenu & minimap via getRootZoomScale() (found ${mmScaleCount})`,
  );
  assert.match(
    mmPaneSrc,
    /linkingFromId,\s*inspectorOpen,\s*stylePopoverOpen,\s*mapSearchOpen,/,
    'Main MindMap keydown useEffect includes inspectorOpen in its dependency array',
  );

  const lensSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/mission-notebook/components/PageMindMapLens.tsx'),
    'utf8',
  );
  const lensScaleCount = (lensSrc.match(/getRootZoomScale\(\)/g) || []).length;
  assert.ok(
    lensScaleCount >= 3,
    'PageMindMapLens normalizes wheel/pinch anchor, canvas pan dx/dy, and height resizer delta by getRootZoomScale()',
  );

  // 10D: NativeStudyStudio async callbacks read activeDocRef.current?.id instead of stale activeDoc?.id
  const studioSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeStudyStudio.tsx'),
    'utf8',
  );
  assert.ok(
    studioSrc.includes('if (task.source.page && activeDocRef.current?.id === task.source.documentId)') &&
      studioSrc.includes('if (sourceDocId && sourceDocId !== activeDocRef.current?.id)') &&
      studioSrc.includes('if (activeDocRef.current?.id === docId && remaining[0]?.id)'),
    'handleLocateBotTask, jumpToSource, and detachDocumentFromSet all read live activeDocRef.current?.id',
  );

  // 10E: Dialogs.tsx (HistoryDialog + Templates) & Home.tsx locked-page + _blocksDeferred hydration guards
  const dialogsMod = await importBundledTsModule('src/renderer/src/mission-notebook/components/Dialogs.tsx');
  assert.equal(typeof dialogsMod.HistoryDialog, 'function');
  assert.equal(typeof dialogsMod.Templates, 'function');
  const dialogsSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/mission-notebook/components/Dialogs.tsx'),
    'utf8',
  );
  assert.match(
    dialogsSrc,
    /if \(modal\?\.pageId && targetPage\?\.locked\)[\s\S]*?return;/,
    'Templates blocks overwriting locked targetPage',
  );
  assert.match(
    dialogsSrc,
    /const restore = async \(\) => \{\s*if \(!selected\) return;\s*if \(page\.locked\)/,
    'HistoryDialog restore blocks locked page',
  );
  assert.match(
    dialogsSrc,
    /data-history-restore="true"\s+disabled=\{Boolean\(page\.locked\)\}/,
    'HistoryDialog restore button is disabled when page.locked is true',
  );

  const homeSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/mission-notebook/components/Home.tsx'),
    'utf8',
  );
  assert.match(
    homeSrc,
    /if \(existing\) \{\s*if \(existing\.locked\)[\s\S]*?return;\s*\}[\s\S]*?_blocksDeferred[\s\S]*?loadPageBlocks[\s\S]*?await loader\(\[existing\.id\]\)/,
    'Home quick capture blocks locked Daily Brief and hydrates _blocksDeferred via loadPageBlocks before appending',
  );

  // 10F: CSS quickbar ~ map-search vertical offsets (90px / 130px / 172px) & PageView blocksDeferred reveal guard
  const studioCss = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/styles/library-studio.css'),
    'utf8',
  );
  assert.ok(
    studioCss.includes('.library-view .mn-node-quickbar ~ .mn-map-search') &&
      studioCss.includes('top: 130px;') &&
      studioCss.includes('top: 172px;'),
    'library-studio.css offsets .mn-map-search below .mn-node-quickbar (90px / 130px / 172px)',
  );

  const pageViewSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/mission-notebook/components/PageView.tsx'),
    'utf8',
  );
  assert.match(
    pageViewSrc,
    /if \(blocksDeferred \|\| peek \|\| !blockTarget/,
    'PageView waits for blocksDeferred hydration before consuming lastRevealedBlockReqRef',
  );
  assert.match(
    pageViewSrc,
    /\}, \[blocksDeferred, peek, blockTarget, page\.id, mindmapLensOpen, mindmapLensMode\]\);/,
    'PageView blockTarget reveal effect re-runs automatically once blocksDeferred flips to false',
  );
  console.log('PASS 10: Flow jump mark, Web CSS zoom scaling, activeDocRef, Dialogs/Home guards, quickbar offset & deferred block reveal');
}

// ---------------------------------------------------------------------------
// 11. Round 4 Deep-Dive Closures (_blocksDeferred Export Hydration, preferredDomain Jump Isolation & MindMapNode Memo Stability)
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');

  // 11A: _blocksDeferred: true hydration in materializePageToStudyMindMap & sendMissionPageToStudyLibrary
  // Case 1: Desktop loadPageBlocks hydration
  const deferredBlocks = [
    { id: 'def-h1', type: 'heading', props: { level: 1 }, content: 'Hydrated Architecture Section' },
    { id: 'def-chk', type: 'checkListItem', props: { checked: true }, content: 'Hydrated Deferred Checklist' },
  ];
  const deferredPage = {
    id: 'page-deferred-42',
    title: 'Deferred Sidebar Note',
    icon: '',
    color: 'blue',
    blocks: [],
    _blocksDeferred: true,
    createdAt: 1,
    updatedAt: 1,
  };

  let desktopLoadCalls = 0;
  let uploadedBase64 = '';
  globalThis.window.native = {
    loadPageBlocks: async (ids) => {
      desktopLoadCalls += 1;
      assert.deepEqual(ids, ['page-deferred-42']);
      return { pages: { 'page-deferred-42': deferredBlocks } };
    },
    hostCall: async (command, args) => {
      if (command === 'reader.call' && args?.method === 'study.create') {
        return { setId: 'def-set-desktop', revision: 1, cards: [] };
      }
      if (command === 'reader.call' && args?.method === 'study.notes.batchCreate') {
        const created = args.params.items.map((it, i) => ({
          id: `def-card-${i + 1}`,
          title: it.title,
        }));
        return { id: 'def-set-desktop', revision: 2, lastInsertedCard: created[0].id, cards: created };
      }
      if (command === 'assets.children') return { entries: [] };
      if (command === 'reader.call' && args?.method === 'import.begin') return { uploadId: 'up-def-1' };
      if (command === 'reader.call' && args?.method === 'import.chunk') {
        uploadedBase64 = args.params.contentBase64;
        return { ok: true };
      }
      if (command === 'reader.call' && args?.method === 'import.finish') {
        return { document: { id: 'doc-def-desktop' } };
      }
      return {};
    },
  };

  const defSendModDesktop = await importBundledTsModule(
    'src/renderer/src/mission-notebook/sendToStudyLibrary.ts',
  );
  const desktopMat = await defSendModDesktop.materializePageToStudyMindMap(deferredPage);
  assert.equal(desktopLoadCalls, 1, 'materializePageToStudyMindMap hydrates via window.native.loadPageBlocks');
  assert.equal(desktopMat.cardCount, 3, 'Root + hydrated H1 + hydrated checklist materialized (not empty 1-node tree)');

  const desktopDoc = await defSendModDesktop.sendMissionPageToStudyLibrary(deferredPage, {
    pages: [deferredPage],
    settings: {},
  });
  assert.equal(desktopLoadCalls, 2, 'sendMissionPageToStudyLibrary hydrates via window.native.loadPageBlocks');
  assert.equal(desktopDoc.documentId, 'doc-def-desktop');
  const decodedMdDesktop = Buffer.from(uploadedBase64, 'base64').toString('utf8');
  assert.ok(
    decodedMdDesktop.includes('Hydrated Architecture Section') &&
      decodedMdDesktop.includes('Hydrated Deferred Checklist'),
    'Exported Markdown includes hydrated block contents rather than blank body',
  );

  // Case 2: Web fallback via hostCall('notebook.call', { method: 'page.get', params: { pageId } })
  delete globalThis.window.native;
  const prevAgents = globalThis.window.agents;
  let webPageGetCalls = 0;
  let webUploadedBase64 = '';
  globalThis.window.agents = {
    mode: 'web',
    filePath: () => '',
    rendererReady: () => {},
    onEvent: () => () => {},
    onUiRequest: () => () => {},
    answerUi: () => {},
    openExternal: async () => {},
    call: async (command, args) => {
      if (command === 'notebook.call' && args?.method === 'page.get') {
        webPageGetCalls += 1;
        assert.equal(args.params?.pageId, 'page-deferred-42');
        return { page: { id: 'page-deferred-42', locked: true, blocks: deferredBlocks } };
      }
      if (command === 'reader.call' && args?.method === 'study.create') {
        return { setId: 'def-set-web', revision: 1, cards: [] };
      }
      if (command === 'reader.call' && args?.method === 'study.notes.batchCreate') {
        const created = args.params.items.map((it, i) => ({
          id: `web-def-card-${i + 1}`,
          title: it.title,
        }));
        return { id: 'def-set-web', revision: 2, lastInsertedCard: created[0].id, cards: created };
      }
      if (command === 'assets.children') return { entries: [] };
      if (command === 'reader.call' && args?.method === 'import.begin') return { uploadId: 'up-def-web' };
      if (command === 'reader.call' && args?.method === 'import.chunk') {
        webUploadedBase64 = args.params.contentBase64;
        return { ok: true };
      }
      if (command === 'reader.call' && args?.method === 'import.finish') {
        return { document: { id: 'doc-def-web' } };
      }
      return {};
    },
  };

  try {
    const defSendModWeb = await importBundledTsModule(
      'src/renderer/src/mission-notebook/sendToStudyLibrary.ts',
    );
    const webMat = await defSendModWeb.materializePageToStudyMindMap(deferredPage);
    assert.equal(webPageGetCalls, 1, 'Web mode hydrates _blocksDeferred via notebook.call page.get');
    assert.equal(webMat.cardCount, 3, 'Web mode materializes full 3-node hydrated hierarchy');

    const webDoc = await defSendModWeb.sendMissionPageToStudyLibrary(deferredPage, {
      pages: [deferredPage],
      settings: {},
    });
    assert.equal(webPageGetCalls, 2);
    assert.equal(webDoc.documentId, 'doc-def-web');
    const decodedMdWeb = Buffer.from(webUploadedBase64, 'base64').toString('utf8');
    assert.ok(decodedMdWeb.includes('Hydrated Architecture Section'));
  } finally {
    globalThis.window.agents = prevAgents;
  }

  // 11B: Multi-domain provenance preferredDomain isolation & pure source.locator auto-split
  const studioMod = await importBundledTsModule('src/renderer/src/library/NativeStudyStudio.tsx');
  const { resolveCardJumpRoute, cardHasDocumentLocator } = studioMod;

  const hybridCard = {
    id: 'hybrid-card-1',
    source: { documentId: 'doc-paper-1', locator: { page: 27 } },
    trace: {
      channelId: 'ch-intel',
      channelPostId: 'post-77',
      conversation: 'employee:emp-beta',
      messageId: 'msg-303',
      missionPageId: 'page-plan-8',
      missionBlockId: 'blk-9',
    },
  };

  // Explicit 'document' (clicking P.27, single-clicking node, or Spotlight Tour sync) NEVER triggers channel/chat/mission!
  const docRoute = resolveCardJumpRoute(hybridCard, 'document', { layoutMode: 'map', hasActiveDoc: true });
  assert.equal(docRoute.kind, 'document');
  assert.equal(docRoute.sourceDocId, 'doc-paper-1');
  assert.equal(docRoute.shouldAutoSplit, true);

  // Explicit 'document' on a card WITHOUT any document locator returns 'none' (stays inside Studio!)
  const pureChatCard = {
    id: 'pure-chat-card',
    trace: { conversation: 'employee:emp-beta', messageId: 'msg-303' },
  };
  assert.deepEqual(
    resolveCardJumpRoute(pureChatCard, 'document', { layoutMode: 'split', hasActiveDoc: true }),
    { kind: 'none' },
  );

  // Explicit 'channel' / 'chat' / 'mission' each target ONLY their requested domain even on a 4-domain hybrid card
  assert.equal(resolveCardJumpRoute(hybridCard, 'channel').kind, 'channel');
  const chatRoute = resolveCardJumpRoute(hybridCard, 'chat');
  assert.equal(chatRoute.kind, 'chat');
  assert.equal(chatRoute.crossJump.eventDetail.conversation, 'employee:emp-beta');
  const missionRoute = resolveCardJumpRoute(hybridCard, 'mission');
  assert.equal(missionRoute.kind, 'mission');
  assert.equal(missionRoute.crossJump.pageId, 'page-plan-8');

  // Unspecified preferredDomain preserves legacy channel -> chat -> mission -> document fallback
  assert.equal(resolveCardJumpRoute(hybridCard).kind, 'channel');

  // Pure source.locator.page (no documentId) in 'map' mode with an active doc auto-switches to 'split'
  const locatorOnlyCard = { id: 'loc-only', source: { locator: { page: 9 } } };
  assert.equal(cardHasDocumentLocator(locatorOnlyCard), true);
  const locatorRoute = resolveCardJumpRoute(locatorOnlyCard, 'document', {
    layoutMode: 'map',
    hasActiveDoc: true,
  });
  assert.equal(locatorRoute.kind, 'document');
  assert.equal(locatorRoute.shouldAutoSplit, true);

  // Flow document section-only locator also triggers auto-split
  const sectionOnlyCard = { id: 'sec-only', source: { locator: { section: 4 } } };
  assert.equal(cardHasDocumentLocator(sectionOnlyCard), true);
  assert.equal(
    resolveCardJumpRoute(sectionOnlyCard, 'document', { layoutMode: 'map', hasActiveDoc: true })
      .shouldAutoSplit,
    true,
  );

  // 11C: MindMapNode preferredDomain pills, fsrsMastery prop & NativeMindMapPane constant callback deps
  const nodeSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/MindMapNode.tsx'),
    'utf8',
  );
  assert.ok(
    nodeSrc.includes("onJumpToSource(card, 'document')") &&
      nodeSrc.includes("onJumpToSource(card, 'channel')") &&
      nodeSrc.includes("onJumpToSource(card, 'chat')") &&
      nodeSrc.includes("onJumpToSource(card, 'mission')"),
    'MindMapNode passes exact preferredDomain on all 4 provenance pills',
  );
  assert.ok(
    nodeSrc.includes('const fsrsMastery = fsrsMasteryProp ?? cardFsrsMastery(card);'),
    'MindMapNode consumes precomputed fsrsMastery prop before falling back to cardFsrsMastery(card)',
  );

  const mmPaneSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeMindMapPane.tsx'),
    'utf8',
  );
  assert.ok(
    mmPaneSrc.includes("onJumpToSourceRef.current?.(card, 'document')") &&
      mmPaneSrc.includes("onJumpToSourceRef.current?.(currentSpotlightCard, 'document')"),
    'Single-click node sync & Spotlight Tour cruise explicitly pass preferredDomain = "document"',
  );
  assert.ok(
    mmPaneSrc.includes("fsrsMastery={facetSummary.fsrsByCard.get(cid) ?? 'none'}"),
    'NativeMindMapPane passes precomputed fsrsMastery from facetSummary to MindMapNode',
  );
  assert.ok(
    mmPaneSrc.includes('nodeInteractionRef.current = {') &&
      mmPaneSrc.includes('const onQuickAddChild = useCallback((parentId: string) => {') &&
      mmPaneSrc.includes('const onNodeToggleTodo = useCallback((card: any, lineIndex: number) => {') &&
      mmPaneSrc.includes('const onNodeCyclePriority = useCallback((card: any) => {') &&
      mmPaneSrc.includes('const onNodeCycleStatus = useCallback((card: any) => {'),
    'MindMapNode callbacks are stabilized via selectedIdRef, linkingFromIdRef & nodeInteractionRef',
  );
  console.log('PASS 11: _blocksDeferred export hydration, multi-domain preferredDomain isolation & MindMapNode memo stability');
}

// ---------------------------------------------------------------------------
// 12. Round 5 Track B Closure: NativeStudyStudio preferredDomain forwarding,
//     hostAdapter ALLOWED_HOST_COMMANDS, CardInspectorDrawer sub-part & 4-domain
//     provenance jumps, channelTraceDrawer lifecycle + quoteOffset + flyBurst zoom,
//     GPU ::after spotlight halo, resolveOpenTarget blockId cleanup & Lens timer cleanup
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');
  globalThis.location = globalThis.window.location;

  // 12A: NativeStudyStudio forwards preferredDomain on NativeMindMapPane onJumpToSource
  const studioSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeStudyStudio.tsx'),
    'utf8',
  );
  assert.ok(
    studioSrc.includes('onJumpToSource={(card, preferredDomain) => void jumpToSource(card, preferredDomain)}'),
    'NativeStudyStudio forwards preferredDomain from NativeMindMapPane to jumpToSource',
  );
  assert.ok(
    !studioSrc.includes('onJumpToSource={(card) => void jumpToSource(card)}'),
    'NativeStudyStudio never truncates preferredDomain in NativeMindMapPane binding',
  );

  // 12B: hostAdapter.ts ALLOWED_HOST_COMMANDS includes 'notebook.call' & 'channel.sources'
  const hostAdapterSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/mission-notebook/hostAdapter.ts'),
    'utf8',
  );
  assert.ok(
    hostAdapterSrc.includes("'notebook.call'") && hostAdapterSrc.includes("'channel.sources'"),
    'hostAdapter ALLOWED_HOST_COMMANDS contains notebook.call and channel.sources',
  );
  const prevAgents = globalThis.window.agents;
  globalThis.window.agents = {
    call: async (cmd, args) => ({ ok: true, cmd, args }),
    onEvent: () => () => {},
    onUiRequest: () => () => {},
    answerUi: () => {},
    rendererReady: () => {},
    filePath: () => '',
    openExternal: async () => {},
  };
  try {
    const { ensureNativeMissionAdapter } = await importBundledTsModule(
      'src/renderer/src/mission-notebook/hostAdapter.ts',
    );
    ensureNativeMissionAdapter();
    const resNb = await globalThis.window.native.hostCall('notebook.call', {
      method: 'page.get',
      params: { pageId: 'pg-1' },
    });
    assert.equal(resNb.cmd, 'notebook.call');
    const resCh = await globalThis.window.native.hostCall('channel.sources', { channelId: 'ch-1' });
    assert.equal(resCh.cmd, 'channel.sources');
    await assert.rejects(
      () => globalThis.window.native.hostCall('evil.forbidden.cmd', {}),
      /Blocked host command/,
    );
  } finally {
    globalThis.window.agents = prevAgents;
  }

  // 12C: CardInspectorDrawer sub-excerpt part jump synthesis & 4-domain provenance jump buttons
  const { buildInspectorExcerptPartCard } = await importBundledTsModule(
    'src/renderer/src/library/CardInspectorDrawer.tsx',
  );
  const mergedCard = {
    id: 'merged-card-1',
    title: 'Merged synthesis',
    text: 'Combined body',
    source: { documentId: 'doc-main', locator: { page: 2 } },
    trace: { channelId: 'ch-9', channelPostId: 'post-9', conversation: 'employee:bot1', missionPageId: 'mp-1' },
    excerptParts: [
      {
        id: 'part-a',
        text: 'First excerpt on page 2',
        source: { documentId: 'doc-main', locator: { page: 2 } },
      },
      {
        id: 'part-b',
        text: 'Second excerpt on page 17',
        source: { documentId: 'doc-other', locator: { page: 17, section: 3 } },
      },
    ],
  };
  const partBCard = buildInspectorExcerptPartCard(mergedCard, 'part-b');
  assert.ok(partBCard, 'buildInspectorExcerptPartCard locates merged excerpt part by id');
  assert.equal(partBCard.source.documentId, 'doc-other');
  assert.equal(partBCard.source.locator.page, 17);
  assert.equal(partBCard.source.locator.section, 3);
  assert.equal(partBCard.text, 'Second excerpt on page 17');
  assert.equal(partBCard.trace.quote, 'Second excerpt on page 17');
  assert.equal(partBCard.trace.page, 17);
  assert.equal(buildInspectorExcerptPartCard(mergedCard, 'missing-part'), null);

  const inspectorSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/CardInspectorDrawer.tsx'),
    'utf8',
  );
  assert.ok(
    inspectorSrc.includes("onClick={() => onJumpToSource?.(card, 'document', String(part.id))}") &&
      inspectorSrc.includes('data-inspector-jump="document"') &&
      inspectorSrc.includes('data-inspector-jump="channel"') &&
      inspectorSrc.includes('data-inspector-jump="chat"') &&
      inspectorSrc.includes('data-inspector-jump="mission"'),
    'CardInspectorDrawer wires sub-part jump and all 4 provenance domain jump buttons',
  );
  const mmPaneSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeMindMapPane.tsx'),
    'utf8',
  );
  assert.ok(
    mmPaneSrc.includes('const partCard = buildInspectorExcerptPartCard(c, partId);') &&
      mmPaneSrc.includes("onJumpToSource?.(partCard ?? c, 'document');") &&
      mmPaneSrc.includes("onJumpToSource?.(c, preferredDomain ?? 'document');"),
    'NativeMindMapPane routes CardInspectorDrawer partId to document and preserves preferredDomain',
  );

  // 12D: quoteOffset round-trip + buildCrossModuleJumpDispatch quote normalization + channelTraceDrawer lifecycle & flyBurst zoom
  const convUrlWithOff = buildConversationTraceUrl({
    conversation: 'channel:chan-77',
    conversationTitle: 'Alpha Feed',
    messageId: 'msg-88',
    quoteOffset: 42,
  });
  const parsedUrlConv = cardTraceConversation({
    trace: { url: convUrlWithOff, quote: '  Hello   world  \n  from   stream  ' },
  });
  assert.deepEqual(parsedUrlConv, {
    conversation: 'channel:chan-77',
    conversationTitle: 'Alpha Feed',
    messageId: 'msg-88',
    quote: 'Hello   world  \n  from   stream',
    quoteOffset: 42,
  });
  const { buildCrossModuleJumpDispatch } = await importBundledTsModule(
    'src/renderer/src/library/NativeStudyStudio.tsx',
  );
  const chatJumpWithOff = buildCrossModuleJumpDispatch(
    {
      id: 'card-off-1',
      trace: {
        conversation: 'employee:scholar',
        messageId: 'm-123',
        quote: '   Multi   line \n   excerpt   quote  ',
        quoteOffset: 19,
      },
    },
    'chat',
  );
  assert.deepEqual(chatJumpWithOff?.eventDetail, {
    conversation: 'employee:scholar',
    messageId: 'm-123',
    quote: { text: 'Multi line excerpt quote', offset: 19 },
  });

  assert.ok(
    studioSrc.includes("markPendingTraceFlash('channel:' + chanId, postId)") &&
      studioSrc.includes('onLocateInStream={() => {') &&
      studioSrc.includes("conversation: 'channel:' + snap.channelId") &&
      studioSrc.includes("window.addEventListener('aexus:open-library-folder', dismissDrawer)") &&
      studioSrc.includes('const startX = draft.sourceAnchor.x / scale') &&
      studioSrc.includes('const targetX = (mapRect.left + mapRect.width * 0.42) / scale'),
    'NativeStudyStudio wires markPendingTraceFlash, onLocateInStream, onAuthor, drawer dismissal & flyBurst zoom scale',
  );

  // 12E: GPU ::after spotlight halo (zero box-shadow/stroke-width keyframes), resolveOpenTarget blockId cleanup & Lens timer ref
  const studioCss = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/styles/library-studio.css'),
    'utf8',
  );
  const breatheMatch = studioCss.match(/@keyframes\s+mn-spotlight-breathe\s*\{[\s\S]*?\n\}/);
  assert.ok(breatheMatch, 'mn-spotlight-breathe keyframes exist');
  assert.ok(
    !breatheMatch[0].includes('box-shadow') &&
      breatheMatch[0].includes('transform: scale(') &&
      breatheMatch[0].includes('opacity:'),
    'mn-spotlight-breathe animates only GPU transform + opacity (no box-shadow)',
  );
  const mergePulseMatch = studioCss.match(/@keyframes\s+mn-merge-halo-pulse\s*\{[\s\S]*?\n\}/);
  assert.ok(
    mergePulseMatch && !mergePulseMatch[0].includes('stroke-width'),
    'mn-merge-halo-pulse does not animate stroke-width',
  );
  assert.ok(
    studioCss.includes('.library-view .mn-node.is-spotlight-focus:not(.is-drop-after)::after') &&
      studioCss.includes("html[data-window-hidden='true'] .library-view .mn-node.is-spotlight-focus::after"),
    'Spotlight halo lives on ::after and pauses under html[data-window-hidden="true"]',
  );

  const { openSearchHitTarget } = await importBundledTsModule(
    'src/renderer/src/library/resolveOpenTarget.ts',
  );
  storageMap.set('aexus.missionTargetBlockId', 'stale-block-999');
  const actCalls = [];
  await openSearchHitTarget(
    { domain: 'notebook', pageId: 'fresh-page-1', title: 'Page 1', snippet: '' },
    {
      act: async (cmd, args) => {
        actCalls.push({ cmd, args });
      },
      clearSearch: () => {},
      setStudioTarget: () => {},
      openReader: async () => {},
      navigateFolder: () => {},
    },
  );
  assert.equal(storageMap.get('aexus.missionTargetPageId'), 'fresh-page-1');
  assert.equal(storageMap.has('aexus.missionTargetBlockId'), false);
  assert.deepEqual(actCalls, [{ cmd: 'view.open', args: { kind: 'plan' } }]);

  const lensSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/mission-notebook/components/PageMindMapLens.tsx'),
    'utf8',
  );
  assert.ok(
    lensSrc.includes('const lensFlashTimerRef = useRef<number | null>(null);') &&
      lensSrc.includes('window.clearTimeout(lensFlashTimerRef.current);'),
    'PageMindMapLens tracks and clears the 1600ms lensFlash timer on re-trigger and unmount',
  );

  console.log('PASS 12: Round 5 Track B closure (preferredDomain forwarding, hostAdapter whitelist, Inspector 4-domain & part jump, channelTraceDrawer/quoteOffset/flyBurst, GPU ::after halo & timer cleanup)');
}

// ---------------------------------------------------------------------------
// 13. Round 6 Track 3 Async Race & Lifecycle Closure:
//     - NativeMindMapPane Spotlight stepKey dedup, autoPlay pause & cancelCameraAnim
//     - NativeStudyDocumentPane cross-section flow jump DOM identity & deterministic cleanup
//     - PageMindMapLens materializingRef sync lock, cross-page isolation & nested rAF cleanup
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');

  // 13A: NativeMindMapPane Spotlight stepKey deduplication, autoPlay pause & cancelCameraAnim()
  const mmPaneSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeMindMapPane.tsx'),
    'utf8',
  );
  assert.ok(
    mmPaneSrc.includes('const spotlightAppliedStepKeyRef = useRef<string | null>(null);') &&
      mmPaneSrc.includes("const stepKey = setId + ':' + cid + ':' + safeSpotlightIndex;") &&
      mmPaneSrc.includes('if (spotlightAppliedStepKeyRef.current === stepKey) return;'),
    'NativeMindMapPane deduplicates Spotlight step camera/source sync by setId:cid:safeSpotlightIndex',
  );
  assert.ok(
    mmPaneSrc.includes('const pauseSpotlightAutoPlay = useCallback(') &&
      mmPaneSrc.includes('if (spotlightAutoPlay && (inlineEditId !== null || editingFrameId !== null || inspectorOpen))'),
    'NativeMindMapPane pauses spotlightAutoPlay on wheel/pan/minimap interaction and inlineEdit/editingFrame/inspectorOpen',
  );
  assert.match(
    mmPaneSrc,
    /const stopSpotlightTour = useCallback\(\(\) => \{\s*cancelCameraAnim\(\);\s*spotlightAppliedStepKeyRef\.current = null;/,
    'stopSpotlightTour cancels active camera flight rAF and resets spotlightAppliedStepKeyRef',
  );
  assert.match(
    mmPaneSrc,
    /const changeSubMode = useCallback\(\(next: SubMode\) => \{\s*cancelCameraAnim\(\);\s*abortInteractiveDrags\(\);\s*spotlightAppliedStepKeyRef\.current = null;/,
    'changeSubMode cancels active camera flight rAF and resets spotlightAppliedStepKeyRef',
  );
  assert.match(
    mmPaneSrc,
    /useEffect\(\(\) => \{\s*cancelCameraAnim\(\);\s*abortInteractiveDrags\(\);\s*spotlightAppliedStepKeyRef\.current = null;/,
    'setId switch effect cancels active camera flight rAF and resets spotlightAppliedStepKeyRef',
  );

  // 13B: NativeStudyDocumentPane flow cross-section jump DOM identity & deterministic ref cleanup
  const { shouldConsumePendingFlowJump } = await importBundledTsModule(
    'src/renderer/src/library/NativeStudyDocumentPane.tsx',
  );
  // Stale DOM from section 0 while jumping to section 3 MUST NOT consume pendingFlowJumpCardRef
  assert.equal(
    shouldConsumePendingFlowJump(
      { cardId: 'card-sec3', section: 3 },
      { docId: 'doc-1', section: 0 },
      'doc-1',
      3,
      false,
    ),
    false,
    'Stale section 0 flowContent does not prematurely consume section 3 jump',
  );
  // While flowLoading is true, MUST NOT consume
  assert.equal(
    shouldConsumePendingFlowJump(
      { cardId: 'card-sec3', section: 3 },
      { docId: 'doc-1', section: 3 },
      'doc-1',
      3,
      true,
    ),
    false,
    'In-flight flowLoading blocks premature consumption',
  );
  // Stale docId MUST NOT consume
  assert.equal(
    shouldConsumePendingFlowJump(
      { cardId: 'card-sec3', section: 3 },
      { docId: 'doc-old', section: 3 },
      'doc-new',
      3,
      false,
    ),
    false,
    'Mismatched docId blocks premature consumption',
  );
  // Once section 3 for doc-1 finishes loading (!flowLoading), consumption succeeds deterministically
  assert.equal(
    shouldConsumePendingFlowJump(
      { cardId: 'card-sec3', section: 3 },
      { docId: 'doc-1', section: 3 },
      'doc-1',
      3,
      false,
    ),
    true,
    'Matching docId + currentSection + !flowLoading consumes pendingFlowJumpCardRef',
  );

  const docPaneSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeStudyDocumentPane.tsx'),
    'utf8',
  );
  assert.ok(
    docPaneSrc.includes('flowContent.docId !== documentId ||') &&
      docPaneSrc.includes('flowContent.section !== currentSection') &&
      !docPaneSrc.includes('if (flowSectionHighlights.length === 0) return'),
    'Flow highlight effect verifies flowContent docId/section and clears pendingFlowJumpCardRef even with 0 highlights',
  );
  assert.ok(
    docPaneSrc.includes('const pending = pendingFlowJumpCardRef.current!') &&
      docPaneSrc.includes('pendingFlowJumpCardRef.current = null\n      const targetMark = container.querySelector'),
    'pendingFlowJumpCardRef is deterministically cleared once target section finishes rendering even if 0 marks match',
  );

  // 13C: PageMindMapLens materializingRef sync lock, cross-page guard & nested rAF cleanup
  const lensSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/mission-notebook/components/PageMindMapLens.tsx'),
    'utf8',
  );
  assert.ok(
    lensSrc.includes('if (materializingRef.current) return;') &&
      lensSrc.includes('materializingRef.current = true;') &&
      lensSrc.includes('if (mountedRef.current && activePageIdRef.current === sourcePageId) {') &&
      lensSrc.includes('materializingRef.current = false;'),
    'handleMaterialize uses synchronous materializingRef lock and mountedRef + activePageIdRef cross-page guard',
  );
  assert.ok(
    lensSrc.includes('const revealOuterRafRef = useRef(0);') &&
      lensSrc.includes('const revealInnerRafRef = useRef(0);') &&
      lensSrc.includes('const refitAfterHeightRafRef = useRef(0);') &&
      lensSrc.includes('cancelPendingLensRafs();'),
    'PageMindMapLens tracks and cancels nested reveal rAFs and height refit rAF across re-trigger, page switch & unmount',
  );

  console.log('PASS 13: Round 6 Track 3 async race & lifecycle closure (Spotlight stepKey/autoPlay/camera rAF, Flow cross-section jump guard & Lens sync lock/rAF cleanup)');
}

// ---------------------------------------------------------------------------
// 14. Round 7 Final Edge Closure:
//     - NativeStudyDocumentPane flow highlight drawer same-section immediate scroll & zero dangling ref
//     - PageView full-height MindMap Lens deferred reqKey commit & non-self-canceling 2-rAF reveal
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');

  // 14A: Flow highlight drawer click handles undefined item.section, scrolls immediately when ready,
  //      and clears pendingFlowJumpCardRef = null without leaving a dangling ref
  const docPaneSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeStudyDocumentPane.tsx'),
    'utf8',
  );
  assert.match(
    docPaneSrc,
    /else if \(isFlow\) \{[\s\S]*?const targetSection =[\s\S]*?typeof item\.section === 'number'[\s\S]*?: currentSectionRef\.current[\s\S]*?targetSection === currentSectionRef\.current &&[\s\S]*?!flowLoading &&[\s\S]*?flowContent\?\.docId === documentId &&[\s\S]*?flowContent\?\.section === targetSection[\s\S]*?pendingFlowJumpCardRef\.current = null[\s\S]*?markEl\.scrollIntoView/,
    'Flow highlight drawer scrolls immediately on ready same-section click (including undefined item.section) and clears pendingFlowJumpCardRef',
  );

  // 14B: PageView full-height MindMap Lens switches to split-side BEFORE committing lastRevealedBlockReqRef,
  //      and tracks revealBlockRaf1Ref / revealBlockRaf2Ref without self-canceling on lensMode transition
  const pageViewSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/mission-notebook/components/PageView.tsx'),
    'utf8',
  );
  assert.ok(
    pageViewSrc.includes('const revealBlockRaf1Ref = useRef(0);') &&
      pageViewSrc.includes('const revealBlockRaf2Ref = useRef(0);') &&
      pageViewSrc.includes('clearRevealBlockRafs();'),
    'PageView manages revealBlockRaf1Ref and revealBlockRaf2Ref at component scope with page.id/unmount cleanup',
  );
  assert.match(
    pageViewSrc,
    /if \(lastRevealedBlockReqRef\.current === reqKey\) return;\s+const decision = resolveLensModeForBlockTarget\(\{[\s\S]*?\}\);\s+if \(decision\.switchedFromFull\) \{\s+setMindmapLensMode\(decision\.nextLensMode\);\s+return;\s+\}\s+lastRevealedBlockReqRef\.current = reqKey;/,
    'PageView returns after setMindmapLensMode("split-side") before setting lastRevealedBlockReqRef.current = reqKey',
  );

  console.log('PASS 14: Flow highlight drawer same-section click & PageView full-lens non-self-canceling block reveal');
}

// ---------------------------------------------------------------------------
// 15. Round 8 Cross-StudySet & Cross-Document In-Flight RPC Isolation:
//     - NativeMindMapPane isMatchingStudySetResponse, setIdRef & per-set busy counter
//     - NativeStudyStudio reconcileIncomingStudySet & commitStudySetIfActive
//     - NativeStudyDocumentPane documentIdRef guard on loadToc, callDocMutation & penStrokes
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');

  // 15A: Behavioral test of isMatchingStudySetResponse & reconcileIncomingStudySet
  const { isMatchingStudySetResponse } = await importBundledTsModule(
    'src/renderer/src/library/NativeMindMapPane.tsx',
  );
  const { reconcileIncomingStudySet } = await importBundledTsModule(
    'src/renderer/src/library/NativeStudyStudio.tsx',
  );

  // Late response for Set A while Set B is active MUST NOT match active set
  assert.equal(isMatchingStudySetResponse({ id: 'set-a', revision: 9 }, 'set-a', 'set-b'), false);
  assert.equal(isMatchingStudySetResponse({ studySet: { id: 'set-a' } }, 'set-a', 'set-b'), false);
  assert.equal(isMatchingStudySetResponse({ revision: 9 }, 'set-a', 'set-b'), false);
  assert.equal(isMatchingStudySetResponse({ id: 'set-b', revision: 3 }, 'set-b', 'set-b'), true);

  const initialSets = [
    { id: 'set-a', title: 'Old Title A', revision: 1, cardCount: 2 },
    { id: 'set-b', title: 'Active Title B', revision: 4, cardCount: 5 },
  ];
  // Late save response from Set A updates ONLY studySets metadata for Set A, matchedActive === false!
  const staleOutcome = reconcileIncomingStudySet({
    incomingSet: { id: 'set-a', title: 'Saved Title A', revision: 2, cards: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] },
    expectedSetId: 'set-a',
    activeStudySetId: 'set-b',
    studySets: initialSets,
  });
  assert.equal(staleOutcome.matchedActive, false);
  assert.equal(staleOutcome.nextStudySets[0].title, 'Saved Title A');
  assert.equal(staleOutcome.nextStudySets[0].revision, 2);
  assert.equal(staleOutcome.nextStudySets[0].cardCount, 3);
  assert.equal(staleOutcome.nextStudySets[1].title, 'Active Title B');

  // Active response for Set B matches active set and updates metadata
  const activeOutcome = reconcileIncomingStudySet({
    incomingSet: { id: 'set-b', title: 'Updated B', revision: 5, cards: [{ id: 'b1' }] },
    expectedSetId: 'set-b',
    activeStudySetId: 'set-b',
    studySets: staleOutcome.nextStudySets,
  });
  assert.equal(activeOutcome.matchedActive, true);
  assert.equal(activeOutcome.resolvedSet.revision, 5);

  // Verify NativeMindMapPane & NativeStudyStudio source invariants
  const mmPaneSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeMindMapPane.tsx'),
    'utf8',
  );
  assert.ok(
    mmPaneSrc.includes('setIdRef.current = setId;') &&
      mmPaneSrc.includes('busyCountBySetRef.current') &&
      mmPaneSrc.includes('const matched = isMatchingStudySetResponse(res, expectedSetId, setIdRef.current);'),
    'NativeMindMapPane tracks setIdRef, per-set busy counts, and guards applyStudyResponse',
  );

  const studioSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeStudyStudio.tsx'),
    'utf8',
  );
  assert.ok(
    studioSrc.includes('commitStudySetIfActive(updatedSet)') &&
      studioSrc.includes('commitStudySetIfActive(full, setId)') &&
      !studioSrc.includes('if (updatedSet?.id) activeStudySetIdRef.current = String(updatedSet.id)'),
    'NativeStudyStudio guards onStudySetChanged and syncStudyFromServer via commitStudySetIfActive without reverting activeStudySetIdRef',
  );

  // 15B: NativeStudyDocumentPane documentIdRef guard on loadToc, callDocMutation & penStrokes
  const docPaneSrc = fs.readFileSync(
    path.join(rootDir, 'src/renderer/src/library/NativeStudyDocumentPane.tsx'),
    'utf8',
  );
  assert.ok(
    docPaneSrc.includes('documentIdRef.current = documentId') &&
      !docPaneSrc.includes('if (targetDocId === documentId)'),
    'NativeStudyDocumentPane eliminates tautological targetDocId === documentId check in favor of documentIdRef.current',
  );
  const docIdGuardCount = (docPaneSrc.match(/documentIdRef\.current === targetDocId/g) || []).length;
  assert.ok(
    docIdGuardCount >= 14,
    'NativeStudyDocumentPane guards loadToc, callDocMutation docRevisionRef, bookmarks & penStrokes via documentIdRef.current === targetDocId (found ' + docIdGuardCount + ')',
  );

  console.log('PASS 15: Cross-study-set & cross-document in-flight RPC out-of-order overwrite prevention');
}

// ---------------------------------------------------------------------------
// 16. Cross-View Keep-Alive DOM Overlay & Global Hotkey / Escape Isolation:
//     - Filtered visible overlay queries (ignoring [hidden], [inert], [data-view-frozen="true"],
//       [aria-hidden="true"], display:none / visibility:hidden, and off-presentation views)
//     - Active-surface guards & auto-close of transient menus/popovers when Mission/Library freeze
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');
  const missionPres = await importBundledTsModule(
    'src/renderer/src/mission-notebook/presentation.ts',
  );
  const libHelpers = await importBundledTsModule(
    'src/renderer/src/library/studyHelpers.ts',
  );

  const prevQsa = globalThis.document.querySelectorAll;
  const prevQs = globalThis.document.querySelector;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevPres = globalThis.document.documentElement.dataset.presentation;
  try {
    const makeMockOverlay = (opts = {}) => ({
      isConnected: opts.isConnected ?? true,
      parentElement: opts.parentElement ?? null,
      display: opts.display ?? "block",
      visibility: opts.visibility ?? "visible",
      contains: (other) => other === opts.self,
      closest: (sel) => {
        if (opts.hiddenAncestor && sel.includes("[hidden]")) return {};
        if (opts.frozenAncestor && sel.includes("data-view-frozen")) return {};
        if (opts.inertAncestor && sel.includes("[inert]")) return {};
        if (opts.ariaHidden && sel.includes("aria-hidden")) return {};
        if (opts.inMessageView && sel === ".message-view") return {};
        if (opts.inMissionView && sel === ".mission-workspace") return {};
        if (opts.inLibraryView && sel === ".library-view") return {};
        return null;
      },
    });

    globalThis.getComputedStyle = (el) => ({
      display: el?.display ?? "block",
      visibility: el?.visibility ?? "visible",
    });

    const frozenMsgModal = makeMockOverlay({ frozenAncestor: true, inMessageView: true });
    const hiddenMissionPopover = makeMockOverlay({ hiddenAncestor: true, inMissionView: true });
    const cssNoneDialog = makeMockOverlay({ display: "none" });
    let mockNodes = [frozenMsgModal, hiddenMissionPopover, cssNoneDialog];
    globalThis.document.querySelectorAll = () => mockNodes;
    globalThis.document.documentElement.dataset.presentation = "library";

    // Hidden / frozen / display:none overlays MUST NOT block MindMap or Mission shortcuts!
    assert.equal(libHelpers.hasVisibleOverlay('[aria-modal="true"]'), false);
    assert.equal(missionPres.hasVisibleOverlay('.popover-layer, .modal-overlay'), false);

    // When a genuinely visible foreground modal is added after hidden nodes, querySelectorAll finds it!
    const liveModal = makeMockOverlay({ inLibraryView: true });
    mockNodes = [frozenMsgModal, hiddenMissionPopover, liveModal];
    assert.equal(libHelpers.hasVisibleOverlay('[aria-modal="true"]'), true);
    assert.equal(libHelpers.queryVisibleOverlays('[aria-modal="true"]').length, 1);

    // Cross-presentation surface guards: Mission inactive when presentation="messages" or host frozen
    const activeMissionEl = makeMockOverlay({ inMissionView: true });
    const frozenMissionEl = makeMockOverlay({ inMissionView: true, frozenAncestor: true });
    globalThis.document.documentElement.dataset.presentation = "messages";
    assert.equal(missionPres.isMissionSurfaceActive(activeMissionEl, true), false);
    assert.equal(libHelpers.isLibrarySurfaceActive(liveModal, true), false);

    globalThis.document.documentElement.dataset.presentation = "plan";
    assert.equal(missionPres.isMissionSurfaceActive(activeMissionEl, true), true);
    assert.equal(missionPres.isMissionSurfaceActive(frozenMissionEl, true), false);
    assert.equal(missionPres.isMissionSurfaceActive(activeMissionEl, false), false);

    globalThis.document.documentElement.dataset.presentation = "mission";
    assert.equal(missionPres.isMissionSurfaceActive(activeMissionEl, true), true);

    globalThis.document.documentElement.dataset.presentation = "library";
    assert.equal(libHelpers.isLibrarySurfaceActive(liveModal, true), true);
    assert.equal(libHelpers.isLibrarySurfaceActive(liveModal, false), false);
  } finally {
    globalThis.document.querySelectorAll = prevQsa;
    globalThis.document.querySelector = prevQs;
    globalThis.getComputedStyle = prevGetComputedStyle;
    if (prevPres === undefined) delete globalThis.document.documentElement.dataset.presentation;
    else globalThis.document.documentElement.dataset.presentation = prevPres;
  }

  // Source audit: zero raw document.querySelector overlay checks remain in NativeMindMapPane, NativeStudyDocumentPane, App.tsx, ui.tsx, Comments.tsx
  const mmSrc = fs.readFileSync(path.join(rootDir, "src/renderer/src/library/NativeMindMapPane.tsx"), "utf8");
  const docSrc = fs.readFileSync(path.join(rootDir, "src/renderer/src/library/NativeStudyDocumentPane.tsx"), "utf8");
  const mnAppSrc = fs.readFileSync(path.join(rootDir, "src/renderer/src/mission-notebook/App.tsx"), "utf8");
  const mnUiSrc = fs.readFileSync(path.join(rootDir, "src/renderer/src/mission-notebook/ui.tsx"), "utf8");
  const mnBridgeSrc = fs.readFileSync(path.join(rootDir, "src/renderer/src/mission-notebook/components/MissionBotBridge.tsx"), "utf8");

  assert.ok(!mmSrc.includes("document.querySelector("), "NativeMindMapPane has zero raw document.querySelector overlay checks");
  assert.ok(!docSrc.includes("document.querySelector('[aria-modal"), "NativeStudyDocumentPane uses hasVisibleOverlay for aria-modal");
  assert.ok(!mnAppSrc.includes("document.querySelector("), "mission-notebook/App.tsx has zero raw document.querySelector overlay checks");
  assert.ok(!mnUiSrc.includes("document.querySelector(") && !mnUiSrc.includes("document.querySelectorAll("), "mission-notebook/ui.tsx uses queryVisibleOverlays / hasVisibleOverlay");
  assert.ok(
    mnUiSrc.includes("if (!isMissionSurfaceActive(ref.current)) return;") &&
      mnUiSrc.includes("mini:surface-inactive") &&
      mnBridgeSrc.includes("if (!isMissionSurfaceActive(panelRef.current)) return"),
    "Mission Popover/Modal & MissionBotBridge guard capture Escape and auto-dismiss on background keep-alive",
  );

  console.log('PASS 16: Cross-view keep-alive DOM overlay filtering & background Escape/hotkey isolation');
}

// ---------------------------------------------------------------------------
// 17. Pass 12 — OS Window Visibility vs In-App Keep-Alive & Zero document.body Portal Residue:
//     - document.visibilityState === 'hidden' (OS window switch / AEXUS_BOT_HIDDEN=1) MUST NOT
//       deactivate isLibrarySurfaceActive or isMissionSurfaceActive (preserving hotkeys & Popover state)
//     - In-app keep-alive (!active, [hidden], [inert], [data-view-frozen="true"], off-presentation)
//       MUST still deactivate surface guards & unmount/scope all portals inside view roots
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');
  const missionPres = await importBundledTsModule(
    'src/renderer/src/mission-notebook/presentation.ts',
  );
  const libHelpers = await importBundledTsModule(
    'src/renderer/src/library/studyHelpers.ts',
  );

  const prevVisDesc = Object.getOwnPropertyDescriptor(globalThis.document, 'visibilityState');
  const prevHiddenDesc = Object.getOwnPropertyDescriptor(globalThis.document, 'hidden');
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevPres = globalThis.document.documentElement.dataset.presentation;
  const prevGetById = globalThis.document.getElementById;
  const prevQs = globalThis.document.querySelector;

  try {
    const makeHost = (opts = {}) => ({
      isConnected: opts.isConnected ?? true,
      display: opts.display ?? 'block',
      visibility: opts.visibility ?? 'visible',
      closest: (sel) => {
        if (opts.hidden && sel.includes('[hidden]')) return {};
        if (opts.inert && sel.includes('[inert]')) return {};
        if (opts.frozen && sel.includes('data-view-frozen')) return {};
        if (opts.libraryRoot && sel === '.library-view') return opts.libraryRoot;
        if (opts.missionRoot && sel === '.mission-workspace') return opts.missionRoot;
        return null;
      },
    });

    globalThis.getComputedStyle = (el) => ({
      display: el?.display ?? 'block',
      visibility: el?.visibility ?? 'visible',
    });

    // Simulate OS window hidden / AEXUS_BOT_HIDDEN=1 background window
    Object.defineProperty(globalThis.document, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    });
    Object.defineProperty(globalThis.document, 'hidden', {
      value: true,
      configurable: true,
    });

    const liveLibEl = makeHost();
    const liveMissionEl = makeHost();

    // 17A: OS visibilityState === 'hidden' does NOT make active foreground views return false
    globalThis.document.documentElement.dataset.presentation = 'library';
    assert.equal(
      libHelpers.isLibrarySurfaceActive(liveLibEl, true),
      true,
      'isLibrarySurfaceActive stays true when OS window is hidden (AEXUS_BOT_HIDDEN=1)',
    );
    assert.equal(
      missionPres.isMissionSurfaceActive(liveMissionEl, true),
      false,
      'isMissionSurfaceActive still false when presentation is library',
    );

    globalThis.document.documentElement.dataset.presentation = 'plan';
    assert.equal(
      missionPres.isMissionSurfaceActive(liveMissionEl, true),
      true,
      'isMissionSurfaceActive stays true under presentation="plan" when OS window is hidden',
    );

    globalThis.document.documentElement.dataset.presentation = 'mission';
    assert.equal(
      missionPres.isMissionSurfaceActive(liveMissionEl, true),
      true,
      'isMissionSurfaceActive stays true under presentation="mission" when OS window is hidden',
    );

    // 17B: In-app keep-alive ([hidden], [inert], [data-view-frozen="true"], activeProp=false) still returns false
    assert.equal(missionPres.isMissionSurfaceActive(liveMissionEl, false), false);
    assert.equal(missionPres.isMissionSurfaceActive(makeHost({ hidden: true }), true), false);
    assert.equal(missionPres.isMissionSurfaceActive(makeHost({ inert: true }), true), false);
    assert.equal(missionPres.isMissionSurfaceActive(makeHost({ frozen: true }), true), false);

    globalThis.document.documentElement.dataset.presentation = 'library';
    assert.equal(libHelpers.isLibrarySurfaceActive(liveLibEl, false), false);
    assert.equal(libHelpers.isLibrarySurfaceActive(makeHost({ hidden: true }), true), false);
    assert.equal(libHelpers.isLibrarySurfaceActive(makeHost({ inert: true }), true), false);
    assert.equal(libHelpers.isLibrarySurfaceActive(makeHost({ frozen: true }), true), false);

    // 17C: Scoped portal root helpers prefer view containers over document.body
    const mockLibRoot = { id: 'mock-library-view' };
    const mockMissionPortal = { id: 'aexus-mission-portal' };
    const mockMissionWorkspace = { id: 'mock-mission-workspace' };
    assert.equal(
      libHelpers.libraryPortalRoot(makeHost({ libraryRoot: mockLibRoot })),
      mockLibRoot,
      'libraryPortalRoot resolves closest .library-view from anchor',
    );
    globalThis.document.querySelector = (sel) =>
      sel === '.library-view' ? mockLibRoot : sel === '.mission-workspace' ? mockMissionWorkspace : null;
    assert.equal(
      libHelpers.libraryPortalRoot(null),
      mockLibRoot,
      'libraryPortalRoot falls back to document.querySelector(.library-view) before document.body',
    );
    globalThis.document.getElementById = (id) => (id === 'aexus-mission-portal' ? mockMissionPortal : null);
    assert.equal(
      missionPres.resolveMissionPortalRoot(null),
      mockMissionPortal,
      'resolveMissionPortalRoot prefers #aexus-mission-portal',
    );
    globalThis.document.getElementById = () => null;
    assert.equal(
      missionPres.resolveMissionPortalRoot(makeHost({ missionRoot: mockMissionWorkspace })),
      mockMissionWorkspace,
      'resolveMissionPortalRoot falls back to .mission-workspace before document.body',
    );
  } finally {
    if (prevVisDesc) Object.defineProperty(globalThis.document, 'visibilityState', prevVisDesc);
    else delete globalThis.document.visibilityState;
    if (prevHiddenDesc) Object.defineProperty(globalThis.document, 'hidden', prevHiddenDesc);
    else delete globalThis.document.hidden;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.document.getElementById = prevGetById;
    globalThis.document.querySelector = prevQs;
    if (prevPres === undefined) delete globalThis.document.documentElement.dataset.presentation;
    else globalThis.document.documentElement.dataset.presentation = prevPres;
  }

  // 17D: Full directory audit across library/** and mission-notebook/**
  const collectTsFiles = (dir) => {
    const res = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) res.push(...collectTsFiles(full));
      else if (/\.(ts|tsx)$/.test(entry.name)) res.push(full);
    }
    return res;
  };

  const libFiles = collectTsFiles(path.join(rootDir, 'src/renderer/src/library'));
  const missionFiles = collectTsFiles(path.join(rootDir, 'src/renderer/src/mission-notebook'));
  const allAuditedFiles = [...libFiles, ...missionFiles];

  const allowedVisibilityFiles = new Set([
    'src/renderer/src/library/CoReadingCompanionPane.tsx',
    'src/renderer/src/library/NativeMindMapPane.tsx',
    'src/renderer/src/library/NativeStudyDocumentPane.tsx',
    'src/renderer/src/library/NativeStudyStudio.tsx',
    'src/renderer/src/mission-notebook/App.tsx',
    'src/renderer/src/mission-notebook/components/Editor.tsx',
    'src/renderer/src/mission-notebook/components/PageMindMapLens.tsx',
    'src/renderer/src/mission-notebook/planning/TaskRecordControlBar.tsx',
  ]);

  for (const absPath of allAuditedFiles) {
    const relPath = path.relative(rootDir, absPath).replace(/\\/g, '/');
    const src = fs.readFileSync(absPath, 'utf8');
    assert.ok(
      !src.includes('visibilityState'),
      relPath + ' must not gate surface activation on document.visibilityState',
    );
    if (src.includes('visibilitychange') || src.includes('document.hidden')) {
      assert.ok(
        allowedVisibilityFiles.has(relPath),
        'Unexpected visibilitychange/document.hidden usage in ' + relPath,
      );
    }
    if (src.includes('createPortal(')) {
      // Ensure no createPortal(..., document.body) remains anywhere in library/** or mission-notebook/**
      assert.ok(
        !/createPortal\([\s\S]*?,\s*document\.body\s*,?\s*\)/.test(src),
        relPath + ' must not portal directly to raw document.body (must use libraryPortalRoot or missionPortalRoot)',
      );
    }
  }

  // Verify NativeMindMapPane resets pitchOpen + pitchRootId and gates both portals with active &&
  const mmSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/library/NativeMindMapPane.tsx'), 'utf8');
  assert.ok(
    mmSrc.includes('setPitchOpen(false);') &&
      mmSrc.includes('setPitchRootId(null);') &&
      /\{active &&\s*contextMenu &&/.test(mmSrc) &&
      /\{active &&\s*pitchOpen &&/.test(mmSrc),
    'NativeMindMapPane resets pitchOpen/pitchRootId on !active and gates contextMenu & pitchOpen portals with active &&',
  );

  // Verify NativeStudyStudio resets flyBurst & passes active to NativeStudyDocumentPane
  const studioSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/library/NativeStudyStudio.tsx'), 'utf8');
  assert.ok(
    studioSrc.includes('setFlyBurst(null)') &&
      /\{active &&\s*flyBurst &&/.test(studioSrc) &&
      studioSrc.includes("<NativeStudyDocumentPane\n                active={active && effectiveLayoutMode !== 'map'}"),
    'NativeStudyStudio resets flyBurst on !active and propagates active prop to NativeStudyDocumentPane',
  );

  // 17E: Ancestor Stacking-Context & position:fixed Viewport Containment Invariant
  //      Ensure .library-view, .mission-view, .mission-workspace (notebook mode), #aexus-mission-portal,
  //      and all ancestors up to html/body/#root/.app/.office-home/.office-layout NEVER create an
  //      accidental stacking context or fixed-position containing block that traps modals under .company-header (z-index: 70).
  const collectCssFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectCssFiles(full));
      else if (entry.name.endsWith('.css')) out.push(full);
    }
    return out;
  };
  const parseCssRules = (css, parentSel = '') => {
    const out = [];
    let i = 0;
    const n = css.length;
    while (i < n) {
      while (i < n && /\s/.test(css[i])) i++;
      if (i >= n) break;
      let start = i, depth = 0;
      while (i < n) {
        const ch = css[i];
        if (ch === '"' || ch === "'") {
          const q = ch; i++;
          while (i < n && css[i] !== q) { if (css[i] === '\\') i++; i++; }
        } else if (ch === '(' || ch === '[') depth++;
        else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
        else if (depth === 0 && (ch === '{' || ch === ';' || ch === '}')) break;
        i++;
      }
      if (i >= n) break;
      if (css[i] === ';' || css[i] === '}') { i++; continue; }
      const prelude = css.slice(start, i).trim();
      i++;
      const bodyStart = i;
      let bDepth = 1;
      while (i < n && bDepth > 0) {
        const ch = css[i];
        if (ch === '"' || ch === "'") {
          const q = ch; i++;
          while (i < n && css[i] !== q) { if (css[i] === '\\') i++; i++; }
        } else if (ch === '{') bDepth++;
        else if (ch === '}') bDepth--;
        i++;
      }
      const inner = css.slice(bodyStart, i - 1);
      if (prelude.startsWith('@keyframes') || prelude.startsWith('@font-face')) continue;
      if (prelude.startsWith('@')) {
        out.push(...parseCssRules(inner, parentSel));
        continue;
      }
      const resolvedSel = parentSel
        ? prelude
            .split(',')
            .flatMap((p) =>
              parentSel
                .split(',')
                .map((ps) => (p.includes('&') ? p.replace(/&/g, ps.trim()) : ps.trim() + ' ' + p.trim())),
            )
            .join(', ')
        : prelude;
      let decls = '', d = 0;
      for (let j = 0; j < inner.length; j++) {
        if (inner[j] === '{') d++;
        else if (inner[j] === '}') d = Math.max(0, d - 1);
        else if (d === 0) decls += inner[j];
      }
      const cleanDecls = decls
        .split(';')
        .filter((part) => part.includes(':'))
        .map((s) => s.trim());
      if (cleanDecls.length) out.push({ selector: resolvedSel, decls: cleanDecls });
      if (inner.includes('{')) out.push(...parseCssRules(inner, resolvedSel));
    }
    return out;
  };
  const rightmostCompound = (sel) => {
    let depth = 0, last = -1;
    for (let i = 0; i < sel.length; i++) {
      const c = sel[i];
      if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
      else if (depth === 0 && /[\s>+~]/.test(c)) last = i;
    }
    return sel.slice(last + 1).trim();
  };

  const ancestorTargetRe =
    /(?:^|[^a-zA-Z0-9_-])(html|body|#root|\.app|\.in-office|\.home|\.office-home|\.office-layout|\.library-view|\.mission-view|\.mission-workspace|\.mission-notebook-mode|#aexus-mission-portal)(?![a-zA-Z0-9_-])/;

  const isStackingOrFixedTrapDecl = (decl) => {
    const colon = decl.indexOf(':');
    if (colon < 0) return false;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).replace(/!important/gi, '').trim().toLowerCase();
    if (prop === 'isolation') return val === 'isolate';
    if (prop === 'z-index') return val !== 'auto' && val !== 'initial' && val !== 'unset';
    if (['transform', 'translate', 'scale', 'rotate', 'filter', 'backdrop-filter', '-webkit-backdrop-filter', 'perspective'].includes(prop)) {
      return val !== 'none' && val !== 'initial' && val !== 'unset';
    }
    if (prop === 'contain') {
      return /\b(layout|paint|content|strict)\b/.test(val);
    }
    if (prop === 'container-type' || prop === 'container') {
      return val !== 'normal' && val !== 'none';
    }
    if (prop === 'will-change') {
      return /\b(transform|opacity|filter|backdrop-filter|perspective|contain|z-index|isolation)\b/.test(val);
    }
    return false;
  };

  for (const cssFile of collectCssFiles(path.join(rootDir, 'src/renderer'))) {
    const relCss = path.relative(rootDir, cssFile).replace(/\\/g, '/');
    const rawCss = fs.readFileSync(cssFile, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const rule of parseCssRules(rawCss)) {
      const matchingBranches = rule.selector
        .split(',')
        .map((s) => s.trim())
        .filter((branch) => {
          const right = rightmostCompound(branch);
          if (right.includes('::before') || right.includes('::after')) return false;
          // Exclude legacy PlanView-only selector (.mission-workspace:not(.mission-notebook-mode))
          if (right.includes(':not(.mission-notebook-mode)')) return false;
          return ancestorTargetRe.test(right);
        });
      if (!matchingBranches.length) continue;
      for (const decl of rule.decls) {
        assert.equal(
          isStackingOrFixedTrapDecl(decl),
          false,
          relCss + ' selector [' + matchingBranches.join(', ') + '] must not trap fixed portals or create root stacking context via "' + decl + '"',
        );
      }
    }
  }

  // Verify .company-header z-index (70) is strictly below portaled fullscreen modals in .library-view & #aexus-mission-portal
  const companyViewsCss = fs.readFileSync(path.join(rootDir, 'src/renderer/src/styles/company-views.css'), 'utf8');
  const headerZMatch = companyViewsCss.match(/\.company-header\s*\{[^}]*z-index\s*:\s*(\d+)/);
  const companyHeaderZ = Number(headerZMatch?.[1] ?? 70);
  assert.equal(companyHeaderZ, 70, '.company-header z-index baseline is 70');

  const libStudioCss = fs.readFileSync(path.join(rootDir, 'src/renderer/src/styles/library-studio.css'), 'utf8');
  const libModalsCss = fs.readFileSync(path.join(rootDir, 'src/renderer/src/styles/library-modals.css'), 'utf8');
  const ambientCss = fs.readFileSync(path.join(rootDir, 'src/renderer/src/styles/ambient-motion.css'), 'utf8');
  const missionNativeCss = fs.readFileSync(path.join(rootDir, 'src/renderer/src/mission-notebook/mission-native.css'), 'utf8');

  const extractZ = (css, selRe) => {
    const m = css.match(selRe);
    return m ? Number(m[1]) : NaN;
  };
  assert.ok(extractZ(libStudioCss, /\.mn-pitch-overlay\s*\{[^}]*z-index\s*:\s*(\d+)/) > companyHeaderZ, '.mn-pitch-overlay z-index > .company-header');
  assert.ok(extractZ(libModalsCss, /\.library-modal-backdrop\s*\{[^}]*z-index\s*:\s*(\d+)/) > companyHeaderZ, '.library-modal-backdrop z-index > .company-header');
  assert.ok(extractZ(ambientCss, /\.spotlight-backdrop\s*\{[^}]*z-index\s*:\s*(\d+)/) > companyHeaderZ, '.quicklook-backdrop/.spotlight-backdrop z-index > .company-header');
  assert.ok(extractZ(missionNativeCss, /\.modal-overlay\s*\{[^}]*z-index\s*:\s*(\d+)/) > companyHeaderZ, '.modal-overlay z-index > .company-header');
  assert.ok(extractZ(missionNativeCss, /\.popover-layer\s*\{[^}]*z-index\s*:\s*(\d+)/) > companyHeaderZ, '.popover-layer z-index > .company-header');

  console.log('PASS 17: OS window visibility vs in-app keep-alive semantics & zero document.body portal residue');
}

// ---------------------------------------------------------------------------
// 18. Pass 14 — Cross-Study-Set Dirty Unmount / Blur Write Isolation &
//     Per-Set Revision Tracking with Non-Abandoning Background CONFLICT Retry
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');
  const libHelpers = await importBundledTsModule(
    'src/renderer/src/library/studyHelpers.ts',
  );
  const { reconcileIncomingStudySet } = await importBundledTsModule(
    'src/renderer/src/library/NativeStudyStudio.tsx',
  );

  const serverSets = new Map([
    [
      'set-a',
      {
        id: 'set-a',
        title: 'Quantum Mechanics',
        revision: 8,
        cards: [
          { id: 'shared-card-1', title: 'Old Wavefunction', note: '', color: 'yellow', review: {} },
          { id: 'node-a2', title: 'Old Operator', note: '', color: 'blue', review: {} },
        ],
        map: {
          mindmap: {
            items: [{ id: 'frame-a1', kind: 'boundary', cardIds: ['node-a2'], style: { title: 'Group' } }],
          },
        },
      },
    ],
    [
      'set-b',
      {
        id: 'set-b',
        title: 'Linear Algebra',
        revision: 20,
        cards: [
          { id: 'shared-card-1', title: 'Eigenvalues (Set B)', note: 'Untouched B note', color: 'green', review: {} },
        ],
        map: { mindmap: { items: [] } },
      },
    ],
  ]);

  const rpcLog = [];
  let activeStudySetId = 'set-a';
  let activeStudySet = {
    id: 'set-a',
    title: 'Quantum Mechanics',
    revision: 3,
    cards: structuredClone(serverSets.get('set-a').cards),
  };
  let studySetsCatalog = [
    { id: 'set-a', title: 'Quantum Mechanics', revision: 3, cardCount: 2 },
    { id: 'set-b', title: 'Linear Algebra', revision: 20, cardCount: 1 },
  ];
  let activeBusy = false;
  const activeErrors = [];

  const callStudyMock = async (method, params) => {
    rpcLog.push({ method, params: structuredClone(params) });
    await new Promise((r) => setTimeout(r, 4));
    const targetId = String(params.setId || '');
    const current = serverSets.get(targetId);
    assert.ok(current, 'Unknown setId in RPC: ' + targetId);

    if (method === 'study.get') {
      return structuredClone(current);
    }

    if (params.expectedRevision !== current.revision) {
      const err = new Error(
        'CONFLICT: Study set ' + targetId + ' changed in another client (expected ' + params.expectedRevision + ', actual ' + current.revision + ')',
      );
      err.code = 'CONFLICT';
      throw err;
    }

    const next = structuredClone(current);
    next.revision += 1;
    if (method === 'study.card.update') {
      const c = next.cards.find((item) => item.id === params.cardId);
      assert.ok(c, 'Card ' + params.cardId + ' must exist in ' + targetId);
      if (typeof params.title === 'string') c.title = params.title;
      if (typeof params.note === 'string') c.note = params.note;
      if (typeof params.color === 'string') c.color = params.color;
    } else if (method === 'study.review.configure') {
      const c = next.cards.find((item) => item.id === params.cardId);
      assert.ok(c, 'Card ' + params.cardId + ' must exist in ' + targetId);
      c.review = { ...c.review, enabled: params.enabled, cloze: params.cloze };
    } else if (method === 'study.mindmap.decoration.set') {
      const item = next.map.mindmap.items.find((it) => it.id === params.decorationId);
      assert.ok(item, 'Decoration ' + params.decorationId + ' must exist in ' + targetId);
      item.style = { ...item.style, ...params.style };
    }
    serverSets.set(targetId, next);
    return structuredClone(next);
  };

  const onStudySetChangedMock = (incoming) => {
    const outcome = reconcileIncomingStudySet({
      incomingSet: incoming,
      expectedSetId: incoming?.id,
      activeStudySetId,
      studySets: studySetsCatalog,
    });
    studySetsCatalog = outcome.nextStudySets;
    if (outcome.matchedActive && outcome.resolvedSet) {
      activeStudySet = outcome.resolvedSet;
    }
  };

  const coord = libHelpers.createStudySetMutationCoordinator({
    getActiveSetId: () => activeStudySetId,
    callStudy: callStudyMock,
    onStudySetChanged: onStudySetChangedMock,
    onActiveBusyChange: (b) => {
      activeBusy = b;
    },
    onActiveError: (label, msg, sid) => {
      activeErrors.push({ label, msg, sid });
    },
  });

  coord.syncPropRevision('set-a', 3);
  assert.equal(coord.getExpectedRevision('set-a'), 3);

  const inspectorOriginSetId = activeStudySetId;
  const inlineNodeOriginSetId = activeStudySetId;
  const frameOriginSetId = activeStudySetId;

  activeStudySetId = 'set-b';
  activeStudySet = structuredClone(serverSets.get('set-b'));
  coord.syncPropRevision('set-b', 20);
  assert.equal(coord.getExpectedRevision('set-b'), 20);
  assert.equal(coord.getExpectedRevision('set-a'), 3, 'Switching to Set B must NOT clobber Set A revision');

  const blurNodePromise = coord.mutateStudy(
    'Rename card',
    'study.card.update',
    { cardId: 'node-a2', title: 'Hermitian Operator' },
    inlineNodeOriginSetId,
  );
  const blurFramePromise = coord.mutateStudy(
    'Rename frame',
    'study.mindmap.decoration.set',
    { decorationId: 'frame-a1', style: { title: 'Observables' } },
    frameOriginSetId,
  );
  const inspectorUnmountPromise = (async () => {
    await coord.mutateStudy(
      'Save card',
      'study.card.update',
      { cardId: 'shared-card-1', title: 'Schrodinger Equation', note: 'Set A dirty note' },
      inspectorOriginSetId,
    );
    await coord.mutateStudy(
      'Save Cloze flashcard',
      'study.review.configure',
      { cardId: 'shared-card-1', enabled: true, cloze: '{{c1::Psi}} evolution' },
      inspectorOriginSetId,
    );
  })();

  const setBEditPromise = coord.mutateStudy(
    'Save Set B note',
    'study.card.update',
    { cardId: 'shared-card-1', note: 'Updated in Set B cleanly' },
    'set-b',
  );

  const [blurNodeRes, blurFrameRes, , setBRes] = await Promise.all([
    blurNodePromise,
    blurFramePromise,
    inspectorUnmountPromise,
    setBEditPromise,
  ]);

  assert.equal(blurNodeRes, null, 'Background Set A mutation returns null so Set B UI state is untouched');
  assert.equal(blurFrameRes, null, 'Background Set A frame mutation returns null for UI state');
  assert.ok(setBRes && setBRes.revision === 21, 'Active Set B mutation succeeds cleanly at revision 21');
  assert.equal(activeErrors.length, 0, 'Zero errors surfaced on active Set B');
  assert.equal(activeBusy, false, 'Active busy cleared cleanly');

  const setARpcs = rpcLog.filter((entry) => entry.params.setId === 'set-a');
  assert.equal(setARpcs[0].method, 'study.card.update');
  assert.equal(setARpcs[0].params.expectedRevision, 3, 'First Set A attempt used initial revision 3');
  assert.equal(setARpcs[1].method, 'study.get', 'CONFLICT on Set A refreshed Set A via study.get');
  assert.equal(setARpcs[2].method, 'study.card.update');
  assert.equal(setARpcs[2].params.expectedRevision, 8, 'Retried Set A write used refreshed revision 8');

  const finalSetA = serverSets.get('set-a');
  assert.equal(finalSetA.revision, 12, 'All 4 Set A background mutations persisted sequentially after conflict recovery');
  assert.equal(
    finalSetA.cards.find((c) => c.id === 'shared-card-1').title,
    'Schrodinger Equation',
    'CardInspectorDrawer dirty title saved to Set A',
  );
  assert.equal(
    finalSetA.cards.find((c) => c.id === 'shared-card-1').note,
    'Set A dirty note',
    'CardInspectorDrawer dirty note saved to Set A',
  );
  assert.equal(
    finalSetA.cards.find((c) => c.id === 'shared-card-1').review.cloze,
    '{{c1::Psi}} evolution',
    'CardInspectorDrawer follow-up Cloze configure saved to Set A',
  );
  assert.equal(
    finalSetA.cards.find((c) => c.id === 'node-a2').title,
    'Hermitian Operator',
    'MindMapNode blur inline rename saved to Set A',
  );
  assert.equal(
    finalSetA.map.mindmap.items[0].style.title,
    'Observables',
    'Frame blur rename saved to Set A',
  );

  const finalSetB = serverSets.get('set-b');
  assert.equal(finalSetB.revision, 21);
  assert.equal(
    finalSetB.cards.find((c) => c.id === 'shared-card-1').title,
    'Eigenvalues (Set B)',
    'Set B card with same ID was never overwritten by Set A unmount autosave',
  );
  assert.equal(
    finalSetB.cards.find((c) => c.id === 'shared-card-1').note,
    'Updated in Set B cleanly',
  );
  assert.equal(
    finalSetB.cards.find((c) => c.id === 'shared-card-1').review.cloze,
    undefined,
    'Set B card never received Set A Cloze configuration',
  );

  assert.equal(activeStudySet.id, 'set-b', 'Active study set never jumped back to Set A');
  assert.equal(activeStudySet.revision, 21);
  assert.equal(
    studySetsCatalog.find((s) => s.id === 'set-a').revision,
    12,
    'Catalog summary for Set A updated to latest revision 12 in background',
  );

  const mmSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/library/NativeMindMapPane.tsx'), 'utf8');
  const inspectorSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/library/CardInspectorDrawer.tsx'), 'utf8');
  const nodeSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/library/MindMapNode.tsx'), 'utf8');
  const outlineSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/library/StudyOutlineView.tsx'), 'utf8');
  const studioSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/library/NativeStudyStudio.tsx'), 'utf8');
  const docPaneSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/library/NativeStudyDocumentPane.tsx'), 'utf8');
  const missionEditorSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/mission-notebook/components/Editor.tsx'), 'utf8');

  assert.ok(
    /useLayoutEffect\(\(\) => \{\s*setIdRef\.current = setId;/.test(mmSrc) &&
      !mmSrc.includes('revisionRef.current') &&
      !mmSrc.includes('if (setIdRef.current !== reqSetId) return null;') &&
      mmSrc.includes('revisionBySetRef') &&
      mmSrc.includes('mutationQueueBySetRef') &&
      mmSrc.includes('editingFrameOriginRef') &&
      mmSrc.includes('inspectorSetId'),
    'NativeMindMapPane syncs setIdRef in useLayoutEffect, tracks revisions & queues per set, and binds inspectorSetId',
  );
  assert.ok(
    inspectorSrc.includes('const originSetId =') &&
      inspectorSrc.includes('cardSessionKey') &&
      inspectorSrc.includes('useLayoutEffect(') &&
      inspectorSrc.includes('targetSetId'),
    'CardInspectorDrawer captures originSetId and flushes dirty state via useLayoutEffect to targetSetId',
  );
  assert.ok(
    nodeSrc.includes('editOriginSetIdRef') &&
      nodeSrc.includes('committedOrCancelledRef') &&
      outlineSrc.includes('editingOriginRef'),
    'MindMapNode and StudyOutlineView lock originSetId when starting inline edit and guard Escape/Enter/blur commits',
  );
  assert.ok(
    studioSrc.includes('revisionBySetRef') &&
      studioSrc.includes('getSetRevision(') &&
      /useLayoutEffect\(\(\) => \{\s*documentIdRef\.current = documentId/.test(docPaneSrc) &&
      docPaneSrc.includes('docRevisionByDocRef'),
    'NativeStudyStudio & NativeStudyDocumentPane isolate per-set / per-doc revisions and sync documentIdRef in useLayoutEffect',
  );
  assert.ok(
    missionEditorSrc.includes('committedPageIdRef') &&
      missionEditorSrc.includes('flushPendingRef.current(page.id)'),
    'Mission Editor.tsx binds committedPageIdRef in useLayoutEffect and passes explicit page.id on blurCapture',
  );

  console.log('PASS 18: Cross-study-set dirty unmount/blur isolation & per-set revision CONFLICT retry');
}

// ---------------------------------------------------------------------------
// 19. Pass 17 — UTF-16 Surrogate-Pair-Safe Truncation (sliceUtf16Safe) Across
//     NativeStudyStudio:238, studyHelpers, mindmapLayout, MindMap & sendToStudyLibrary
// ---------------------------------------------------------------------------
{
  const fs = require('node:fs');
  const libHelpers = await importBundledTsModule(
    'src/renderer/src/library/studyHelpers.ts',
  );
  const mmLayout = await importBundledTsModule(
    'src/renderer/src/library/mindmapLayout.ts',
  );
  const { buildCrossModuleJumpDispatch } = await importBundledTsModule(
    'src/renderer/src/library/NativeStudyStudio.tsx',
  );
  const { buildMissionPageMindMapTree, materializePageToStudyMindMap } = await importBundledTsModule(
    'src/renderer/src/mission-notebook/sendToStudyLibrary.ts',
  );

  const hasLoneSurrogate = (str) => {
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
        if (next < 0xdc00 || next > 0xdfff) return true;
        i += 1;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        return true;
      }
    }
    return false;
  };

  // 19A: Exhaustive cut-point sweep over dense Emoji + Astral Math Symbols (𝕏, 𝐀, 🧪, 👨‍👩‍👧‍👦, 🧬)
  const denseAstral = '🧪🔬🧬𝕏𝐀𝐁👨‍👩‍👧‍👦🚀🎯💡' + 'x' + '🧪🔬🧬𝕏𝐀𝐁🚀🎯💡🔥'.repeat(30);
  for (let maxLen = 0; maxLen <= 280; maxLen++) {
    const out = libHelpers.sliceUtf16Safe(denseAstral, maxLen);
    assert.equal(hasLoneSurrogate(out), false, `sliceUtf16Safe(denseAstral, ${maxLen}) produced lone surrogate`);
    assert.ok(out.length <= maxLen, `sliceUtf16Safe length ${out.length} exceeded ${maxLen}`);
    assert.equal(out.includes("\uFFFD"), false);
  }
  for (let start = 0; start <= 40; start++) {
    for (let maxLen = 1; maxLen <= 40; maxLen++) {
      const out = mmLayout.sliceUtf16Safe(denseAstral, maxLen, start);
      assert.equal(hasLoneSurrogate(out), false, `sliceUtf16Safe(denseAstral, ${maxLen}, ${start}) produced lone surrogate`);
      assert.ok(out.length <= maxLen);
    }
  }

  // Exact single-emoji cut at maxLen=1 -> empty string rather than lone high surrogate
  assert.equal(libHelpers.sliceUtf16Safe("🧪", 1), "");
  assert.equal(libHelpers.sliceUtf16Safe("🧪", 2), "🧪");

  // 19B: NativeStudyStudio.tsx:238 buildCrossModuleJumpDispatch when quote has an emoji straddling index 239..240
  // 239 ASCII chars + "🧪" (indices 239=0xD83E, 240=0xDDEA) + tail -> raw .slice(0, 240) used to leave 0xD83E!
  const straddlingQuote = "A".repeat(239) + "🧪🔬🧬" + " trailing proof";
  assert.equal(straddlingQuote.charCodeAt(239) >= 0xd800 && straddlingQuote.charCodeAt(239) <= 0xdbff, true);
  const jumpDispatch = buildCrossModuleJumpDispatch({
    id: "card-emoji-240",
    trace: {
      conversation: "employee:emp-1",
      messageId: "msg-99",
      quote: straddlingQuote,
      quoteOffset: 12,
    },
  });
  assert.ok(jumpDispatch && jumpDispatch.kind === "chat");
  assert.equal(hasLoneSurrogate(jumpDispatch.eventDetail.quote.text), false, "buildCrossModuleJumpDispatch quote must never end on a lone high surrogate");
  assert.equal(jumpDispatch.eventDetail.quote.text.length, 239);
  assert.equal(hasLoneSurrogate(jumpDispatch.storageValue), false);

  // 19C: cardExcerpt, sanitizeExportStem & buildInstantFsrsCloze with astral symbols at exact cut boundaries
  const excerptAt199 = "B".repeat(199) + "𝕏YZ";
  const safeExcerpt = mmLayout.cardExcerpt({ text: excerptAt199 }, 200);
  assert.equal(hasLoneSurrogate(safeExcerpt), false);
  assert.equal(safeExcerpt.length, 199);

  const clozeNoSpaces = "量子场论推导🧪🔬🧬𝕏𝐀𝐁重整化群流方程收敛性";
  const fsrsCloze = libHelpers.buildInstantFsrsCloze({ title: "", text: clozeNoSpaces });
  assert.equal(hasLoneSurrogate(fsrsCloze.cloze), false, "buildInstantFsrsCloze character-cut branch must never split surrogate pairs");

  // 19D: sendToStudyLibrary buildMissionPageMindMapTree & materializePageToStudyMindMap boundary safety (95, 180, 196, 200, 240, 400)
  const boundary95 = "M".repeat(94) + "🧪" + "K".repeat(144) + "🔬" + "Z".repeat(158) + "🧬end";
  const boundaryTitle180 = "T".repeat(179) + "🚀🎯";
  const missionPage = {
    id: "page-emoji",
    title: boundaryTitle180,
    blocks: [
      { id: "blk-h1", type: "heading", props: { level: 1 }, content: boundary95, children: [] },
      { id: "blk-p1", type: "paragraph", props: {}, content: "P".repeat(199) + "🧪" + "Q".repeat(199) + "🔬tail", children: [] },
    ],
  };
  const tree = buildMissionPageMindMapTree(missionPage);
  for (const n of tree.cards) {
    assert.equal(hasLoneSurrogate(n.title || ""), false, "Mission node title has zero lone surrogates");
    assert.equal(hasLoneSurrogate(n.excerpt || ""), false, "Mission node excerpt has zero lone surrogates");
    assert.equal(hasLoneSurrogate(n.quote || ""), false, "Mission node quote has zero lone surrogates");
  }

  const prevNative = globalThis.window.native;
  const batchPayloads = [];
  globalThis.window.native = {
    hostCall: async (_ch, args) => {
      if (args?.method === "study.create") {
        assert.equal(hasLoneSurrogate(args.params.title), false);
        assert.equal(hasLoneSurrogate(args.params.description), false);
        return { id: "set-emoji", revision: 1, cards: [] };
      }
      if (args?.method === "study.notes.batchCreate") {
        batchPayloads.push(...args.params.items);
        return {
          revision: 2,
          cardIdMap: Object.fromEntries(args.params.items.map((it, idx) => [it.clientId, `cid-${idx}`])),
        };
      }
      return {};
    },
  };
  try {
    await materializePageToStudyMindMap(missionPage);
    assert.ok(batchPayloads.length >= 2);
    for (const item of batchPayloads) {
      assert.equal(hasLoneSurrogate(item.title), false);
      assert.equal(hasLoneSurrogate(item.text), false);
      assert.equal(hasLoneSurrogate(item.trace?.quote || ""), false);
    }
  } finally {
    globalThis.window.native = prevNative;
  }

  // 19E: Source invariant check on NativeStudyStudio.tsx:238 and library helpers
  const studioSrc = fs.readFileSync(path.join(rootDir, 'src/renderer/src/library/NativeStudyStudio.tsx'), 'utf8');
  assert.ok(
    studioSrc.includes('sliceUtf16Safe(conv.quote.replace(/\\s+/g, \' \').trim(), 240)') &&
      !studioSrc.includes('.trim().slice(0, 240)'),
    'NativeStudyStudio replaces raw .trim().slice(0, 240) with sliceUtf16Safe',
  );

  console.log('PASS 19: UTF-16 surrogate-pair-safe truncation (sliceUtf16Safe) across Studio, MindMap & Mission export');
}

console.log('ALL STUDIO FUSION TESTS PASSED');
