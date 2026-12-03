'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const CANONICAL_ENGINE_EXTENSIONS = Object.freeze({
  claude: 'Anthropic.claude-code',
  codex: 'openai.chatgpt',
  antigravity: 'google.google-antigravity',
  kilo: 'kilocode.kilo-code',
  cline: 'saoudrizwan.claude-dev',
  dsh: 'Fengze233.dsh-vscode-panel',
  opencode: 'zgy.opencode-vscode-ui',
  pi: 'yesho.pi-coding-agent-vscode',
});

// Explicitly blacklisted decoy extensions that must never be mapped to engines
const DECOY_EXTENSION_IDS = new Set([
  'openai.codex-audio',
  'sst-dev.opencode',
]);

function parseSemver(versionStr) {
  const clean = String(versionStr || '0.0.0').trim().replace(/^v/i, '');
  const [corePart, prePart] = clean.split('-', 2);
  const nums = corePart.split('.').map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  });
  while (nums.length < 3) nums.push(0);
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    extra: nums.slice(3),
    pre: prePart || '',
  };
}

function compareSemver(a, b) {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  if (va.patch !== vb.patch) return va.patch - vb.patch;
  const maxExtra = Math.max(va.extra.length, vb.extra.length);
  for (let i = 0; i < maxExtra; i++) {
    const ea = va.extra[i] || 0;
    const eb = vb.extra[i] || 0;
    if (ea !== eb) return ea - eb;
  }
  if (va.pre === vb.pre) return 0;
  if (!va.pre && vb.pre) return 1;
  if (va.pre && !vb.pre) return -1;
  return va.pre.localeCompare(vb.pre);
}

function defaultExtensionDirs() {
  const home = os.homedir();
  const dirs = [
    path.join(home, '.vscode', 'extensions'),
    path.join(home, '.cursor', 'extensions'),
    path.join(home, '.aexus-code', 'extensions'),
  ];
  if (process.env.VSCODE_EXTENSIONS) {
    for (const part of String(process.env.VSCODE_EXTENSIONS).split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) dirs.push(trimmed);
    }
  }
  if (process.env.CURSOR_EXTENSIONS) {
    for (const part of String(process.env.CURSOR_EXTENSIONS).split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) dirs.push(trimmed);
    }
  }
  return dirs;
}

function findFileInDirBounded(rootDir, targetFileName, maxDepth = 4) {
  if (!rootDir || maxDepth < 0) return null;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase() === targetFileName) {
      return path.join(rootDir, entry.name);
    }
  }
  if (maxDepth === 0) return null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const hit = findFileInDirBounded(path.join(rootDir, entry.name), targetFileName, maxDepth - 1);
    if (hit) return hit;
  }
  return null;
}

function resolveCodiconAssets(extraExtensionRoots = []) {
  const appRoots = [];
  if (process.platform === 'darwin') {
    appRoots.push(
      '/Applications/Visual Studio Code.app/Contents/Resources/app',
      '/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app',
      '/Applications/Cursor.app/Contents/Resources/app',
      '/Applications/Antigravity.app/Contents/Resources/app',
    );
  } else if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    if (localApp) {
      appRoots.push(
        path.join(localApp, 'Programs', 'Microsoft VS Code', 'resources', 'app'),
        path.join(localApp, 'Programs', 'cursor', 'resources', 'app'),
      );
    }
    appRoots.push(path.join(progFiles, 'Microsoft VS Code', 'resources', 'app'));
  } else {
    appRoots.push(
      '/usr/share/code/resources/app',
      '/usr/lib/code/resources/app',
      '/opt/visual-studio-code/resources/app',
    );
  }

  const ttfCandidates = [];
  const cssCandidates = [];
  for (const appRoot of appRoots) {
    ttfCandidates.push(
      path.join(appRoot, 'out', 'vs', 'base', 'browser', 'ui', 'codicons', 'codicon', 'codicon.ttf'),
      path.join(appRoot, 'out', 'media', 'codicon.ttf'),
    );
    cssCandidates.push(
      path.join(appRoot, 'out', 'vs', 'base', 'browser', 'ui', 'codicons', 'codicon', 'codicon.css'),
      path.join(appRoot, 'extensions', 'simple-browser', 'media', 'codicon.css'),
      path.join(appRoot, 'extensions', 'mermaid-markdown-features', 'chat-webview-out', 'codicon.css'),
    );
  }

  const isFile = (p) => {
    try {
      return Boolean(p) && fs.statSync(p).isFile();
    } catch (_) {
      return false;
    }
  };

  let ttfPath = ttfCandidates.find(isFile) || null;
  let cssPath = cssCandidates.find(isFile) || null;

  if (!ttfPath || !cssPath) {
    const searchRoots = [];
    const seen = new Set();
    const pushSearch = (p) => {
      if (!p) return;
      const resolved = path.resolve(p);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        searchRoots.push(resolved);
      }
    };
    for (const r of (Array.isArray(extraExtensionRoots) ? extraExtensionRoots : [])) {
      pushSearch(r);
    }
    for (const extDir of defaultExtensionDirs()) {
      let entries = [];
      try {
        entries = fs.readdirSync(extDir, { withFileTypes: true });
      } catch (_) {
        continue;
      }
      for (const e of entries) {
        if ((e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.')) {
          pushSearch(path.join(extDir, e.name));
        }
      }
    }
    for (const extRoot of searchRoots) {
      if (!ttfPath) ttfPath = findFileInDirBounded(extRoot, 'codicon.ttf', 4);
      if (!cssPath) cssPath = findFileInDirBounded(extRoot, 'codicon.css', 4);
      if (ttfPath && cssPath) break;
    }
  }

  return { ttfPath, cssPath };
}

function extractViews(pkg) {
  const views = [];
  const contributed = pkg && pkg.contributes && pkg.contributes.views;
  if (contributed && typeof contributed === 'object') {
    for (const containerId of Object.keys(contributed)) {
      const list = contributed[containerId];
      if (Array.isArray(list)) {
        for (const v of list) {
          if (v && v.id) {
            views.push({ id: v.id, name: v.name || v.id, type: v.type || 'tree', containerId });
          }
        }
      }
    }
  }
  return views;
}

function extractCommands(pkg) {
  const cmds = [];
  const contributed = pkg && pkg.contributes && pkg.contributes.commands;
  if (Array.isArray(contributed)) {
    for (const c of contributed) {
      if (c && c.command) cmds.push(c.command);
    }
  }
  return cmds;
}

function resolveMainEntrypoint(extPath, mainRel) {
  if (!mainRel || typeof mainRel !== 'string') return '';
  const direct = path.resolve(extPath, mainRel);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  for (const suffix of ['.js', '.cjs', path.join('index.js'), path.join('index.cjs')]) {
    const candidate = suffix.startsWith('.') ? direct + suffix : path.join(direct, suffix);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch (_) { /* continue */ }
  }
  return direct;
}

function discoverExtensions(extraDirs = []) {
  const seenDirs = new Set();
  const scanDirs = [];
  for (const d of [...defaultExtensionDirs(), ...(Array.isArray(extraDirs) ? extraDirs : [])]) {
    if (!d) continue;
    const resolved = path.resolve(d);
    if (!seenDirs.has(resolved)) {
      seenDirs.add(resolved);
      scanDirs.push(resolved);
    }
  }

  // key: lowercase publisher.name -> ExtensionRecord
  const bestById = new Map();

  for (const dir of scanDirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;

      const extPath = path.join(dir, entry.name);
      const pkgPath = path.join(extPath, 'package.json');
      let pkg;
      try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      } catch (_) {
        continue;
      }

      if (!pkg || !pkg.publisher || !pkg.name) continue;
      const id = `${pkg.publisher}.${pkg.name}`;
      const lowerId = id.toLowerCase();
      const version = String(pkg.version || '0.0.0');

      const mainRel = pkg.main || pkg.browser || '';
      const mainPath = resolveMainEntrypoint(extPath, mainRel);

      const record = {
        id,
        lowerId,
        version,
        path: extPath,
        mainPath,
        displayName: pkg.displayName || pkg.name,
        packageJSON: pkg,
        views: extractViews(pkg),
        commands: extractCommands(pkg),
      };

      const existing = bestById.get(lowerId);
      if (!existing || compareSemver(record.version, existing.version) > 0) {
        bestById.set(lowerId, record);
      }
    }
  }

  return bestById;
}

function getCanonicalExtensionForEngine(discoveredMap, engine) {
  const key = String(engine || '').toLowerCase();
  const canonicalId = CANONICAL_ENGINE_EXTENSIONS[key];
  if (!canonicalId) return null;
  const lower = canonicalId.toLowerCase();
  if (DECOY_EXTENSION_IDS.has(lower)) return null;
  return discoveredMap.get(lower) || null;
}

function loadExtensionModule(extRecord) {
  if (!extRecord || !extRecord.mainPath) {
    throw new Error(`Extension ${extRecord ? extRecord.id : 'unknown'} has no main entrypoint`);
  }
  const resolvedEntry = resolveMainEntrypoint(extRecord.path, extRecord.mainPath);
  // Use Module.createRequire anchored at the extension's package.json so both .js and .cjs
  // inside "type": "module" packages (e.g. yesho.pi-coding-agent-vscode) load cleanly as CJS.
  const extRequire = Module.createRequire(path.join(extRecord.path, 'package.json'));
  let target = resolvedEntry;
  if (!fs.existsSync(target)) {
    try {
      target = extRequire.resolve(extRecord.mainPath);
    } catch (_) {
      throw new Error(`Extension entrypoint not found: ${extRecord.mainPath}`);
    }
  }
  return extRequire(target);
}

function summarizeDiscovered(discoveredMap) {
  const list = [];
  for (const rec of discoveredMap.values()) {
    list.push({
      id: rec.id,
      version: rec.version,
      path: rec.path,
      displayName: rec.displayName,
      views: rec.views.map((v) => v.id),
      commands: rec.commands,
    });
  }
  list.sort((a, b) => a.id.localeCompare(b.id));
  return list;
}

module.exports = {
  CANONICAL_ENGINE_EXTENSIONS,
  DECOY_EXTENSION_IDS,
  parseSemver,
  compareSemver,
  defaultExtensionDirs,
  resolveCodiconAssets,
  discoverExtensions,
  getCanonicalExtensionForEngine,
  loadExtensionModule,
  summarizeDiscovered,
};
