// Generated spellings/types come from the public command registry; no second parser.
const inputs = require('./command-inputs.json')
const kebab = (name) => name.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())
function parseJsonOrText(input, jsonArgument) {
  if (input === null || input === undefined) return String(input)
  if (typeof input === 'object') return input
  if (typeof input !== 'string') return String(input)
  const trimmed = input.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch {
      return input
    }
    return input
  }
  if (input.startsWith('@') && input.length > 1) {
    try {
      const parsed = jsonArgument(input)
      if (parsed !== null && (typeof parsed === 'object' || typeof parsed === 'string')) return parsed
    } catch {
      return input
    }
  }
  return input
}
function parseNumberOrText(input) {
  if (typeof input === 'string' && input.startsWith('"')) {
    try {
      const v = JSON.parse(input)
      if (typeof v === 'string' || typeof v === 'number') return v
    } catch {}
    return input
  }
  return /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(String(input)) ? Number(input) : input
}
// Frozen historical CLI input contracts retained strictly for AEXUS_BOT_PARSE_ONLY=1 regression parity.
const LEGACY_PARSE_ONLY_INPUTS = {
  'plan.schema': { fields: [] },
  'plan.query': { fields: [['filter', 'filter', 'json', false, true], ['sort', 'sort', 'text', false, false], ['direction', 'direction', 'text', false, false], ['offset', 'offset', 'number', false, false], ['limit', 'limit', 'number', false, false]] },
  'plan.calendar': { fields: [['from', 'from', 'text', false, false], ['to', 'to', 'text', false, false], ['timezone', 'timezone', 'text', false, false], ['filter', 'filter', 'json', false, true], ['limit', 'limit', 'number', false, false]] },
  'plan.timeline': { fields: [['from', 'from', 'text', false, false], ['to', 'to', 'text', false, false], ['timezone', 'timezone', 'text', false, false], ['filter', 'filter', 'json', false, true], ['limit', 'limit', 'number', false, false]] },
  'plan.analytics': { fields: [['metric', 'metric', 'text', false, false], ['groupBy', 'group-by', 'text', false, false], ['filter', 'filter', 'json', false, true], ['outcomes', 'outcomes', 'json', false, true], ['from', 'from', 'text', false, false], ['to', 'to', 'text', false, false]] },
  'plan.feed': { fields: [['filter', 'filter', 'json', false, true], ['outcomes', 'outcomes', 'json', false, true], ['from', 'from', 'text', false, false], ['to', 'to', 'text', false, false], ['before', 'before', 'text', false, false], ['limit', 'limit', 'number', false, false]] },
  'plan.views': { fields: [] },
  'plan.view-create': { fields: [['spec', 'spec', 'json', true, false]] },
  'plan.view-update': { fields: [['id', 0, 'text', false, false], ['patch', 'patch', 'json', true, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'plan.view-delete': { fields: [['id', 0, 'text', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'plan.preferences': { fields: [['patch', 'patch', 'json', true, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'plan.archive': { fields: [['id', 0, 'text', false, false], ['archived', 'archived', 'boolean-value', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'notebook.status': { fields: [] },
  'notebook.guide': { fields: [['topic', 0, 'text', false, false]] },
  'notebook.methods': { fields: [['query', 0, 'text', false, false]] },
  'notebook.resources': { fields: [['workspace', 'workspace', 'text', false, false]] },
  'notebook.access': { fields: [['workspace', 'workspace', 'text', false, false], ['resourceIds', 'resources', 'json', false, false], ['employees', 'employees', 'json', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'notebook.call': { fields: [['method', 0, 'text', false, false], ['params', 'params', 'json', false, false], ['workspace', 'workspace', 'text', false, false], ['employee', 'employee', 'text', false, false], ['stateMode', 'state-mode', 'text', false, false], ['raw', 'raw', 'boolean', false, false]] },
  'notebook.asset': { fields: [['path', 0, 'text', false, false], ['workspace', 'workspace', 'text', false, false]] },
  'reader.status': { fields: [] },
  'reader.guide': { fields: [['topic', 0, 'text', false, false]] },
  'reader.methods': { fields: [['query', 0, 'text', false, false]] },
  'reader.resources': { fields: [['workspace', 'workspace', 'text', false, false]] },
  'reader.access': { fields: [['workspace', 'workspace', 'text', false, false], ['resourceIds', 'resources', 'json', false, false], ['employees', 'employees', 'json', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'reader.call': { fields: [['method', 0, 'text', false, false], ['params', 'params', 'json', false, false], ['workspace', 'workspace', 'text', false, false], ['employee', 'employee', 'text', false, false], ['stateMode', 'state-mode', 'text', false, false], ['raw', 'raw', 'boolean', false, false]] },
  'reader.open': { fields: [['documentId', 'document-id', 'text', false, false], ['path', 'path', 'text', false, false], ['importToLibrary', 'import-to-library', 'boolean', false, false]] },
  'reader.close': { fields: [['id', 0, 'text', false, false]] },
  'mission.create': { fields: [['spec', 'spec', 'json', true, false], ['clientRequestId', 'client-request-id', 'text', false, false]] },
  'mission.update': { fields: [['id', 0, 'text', false, false], ['patch', 'patch', 'json', true, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'mission.get': { fields: [['id', 0, 'text', false, false]] },
  'mission.list': { fields: [['status', 'status', 'text', false, false], ['archived', 'archived', 'text', false, false], ['employee', 'employee', 'text', false, false], ['clientRequestId', 'client-request-id', 'text', false, false]] },
  'mission.complete': { fields: [['id', 0, 'text', false, false], ['result', 'result', 'text', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'mission.fail': { fields: [['id', 0, 'text', false, false], ['result', 'result', 'text', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'mission.pause': { fields: [['id', 0, 'text', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'mission.resume': { fields: [['id', 0, 'text', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'mission.stop': { fields: [['id', 0, 'text', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'mission.reopen': { fields: [['id', 0, 'text', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'mission.remind': { fields: [['id', 0, 'text', false, false]] },
  'mission.archive': { fields: [['id', 0, 'text', false, false], ['archived', 'archived', 'boolean-value', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'mission.delete': { fields: [['id', 0, 'text', false, false], ['expectedRevision', 'expected-revision', 'number', false, false]] },
  'mission.summary': { fields: [] },
  'visual.notebook-card': { fields: [['pageId', 'page-id', 'text', false, false], ['source', 'source', 'text', false, false], ['theme', 'theme', 'text', false, false], ['sendTo', 'send-to', 'json', false, false]] },
  'visual.reader-card': { fields: [['documentId', 'document-id', 'text', false, false], ['page', 'page', 'number', false, false], ['excerptId', 'excerpt-id', 'text', false, false], ['theme', 'theme', 'text', false, false], ['sendTo', 'send-to', 'json', false, false]] },
  'view.navigation': { fields: [['section', 0, 'text', false, false], ['expanded', 'expanded', 'boolean-value', false, false]] },
}
exports.parseJsonOrText = parseJsonOrText
exports.parseNumberOrText = parseNumberOrText
const RICH_PUBLISH_COMMANDS = new Set(['direct.post', 'direct.send', 'chat.post', 'chat.send'])
exports.RICH_PUBLISH_COMMANDS = RICH_PUBLISH_COMMANDS
exports.parseRichPublishArgs = (args) => {
  const out = { _: [] }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 2) {
        const key = a.slice(2, eq), val = a.slice(eq + 1)
        if (key === 'image' || key === 'file') {
          if (!val) throw new Error(`--${key} requires a file path`)
          if (!Array.isArray(out[key])) out[key] = []
          out[key].push(val)
        } else {
          out[key] = val
        }
        continue
      }
      const key = a.slice(2)
      const next = args[i + 1]
      if (key === 'image' || key === 'file') {
        if (next === undefined || next.startsWith('--')) throw new Error(`--${key} requires a file path`)
        if (!Array.isArray(out[key])) out[key] = []
        out[key].push(next)
        i++
      } else if (next === undefined || next.startsWith('--')) {
        out[key] = true
      } else {
        out[key] = next
        i++
      }
    } else {
      out._.push(a)
    }
  }
  return out
}
exports.compileRichPublishArgs = (command, parsed, baseArgs, jsonArgument, generateId) => {
  if (!RICH_PUBLISH_COMMANDS.has(command) || !parsed) return baseArgs
  if (parsed.image !== undefined) {
    if (baseArgs.images !== undefined && !Array.isArray(baseArgs.images)) {
      throw new Error('--images must be a JSON array')
    }
    baseArgs.images = [...(baseArgs.images ?? []), ...parsed.image]
  }
  if (parsed.file !== undefined) {
    if (baseArgs.files !== undefined && !Array.isArray(baseArgs.files)) {
      throw new Error('--files must be a JSON array')
    }
    baseArgs.files = [...(baseArgs.files ?? []), ...parsed.file]
  }
  const hasGrid = parsed.grid !== undefined
  const hasPreset = parsed.preset !== undefined
  const hasColumns = parsed.columns !== undefined
  const hasAspect = parsed.aspect !== undefined
  const hasCaptions = parsed.captions !== undefined
  const hasBlocks = parsed.blocks !== undefined
  if (hasGrid || hasPreset || hasColumns || hasAspect || hasCaptions || hasBlocks) {
    const readStr = (val, flag) => {
      if (typeof val !== 'string' || !val.trim()) throw new Error(`--${flag} requires a value`)
      return val.trim()
    }
    const gridVal = hasGrid ? readStr(parsed.grid, 'grid') : undefined
    const presetVal = hasPreset ? readStr(parsed.preset, 'preset') : undefined
    if (gridVal !== undefined && presetVal !== undefined && gridVal.toLowerCase() !== presetVal.toLowerCase()) {
      throw new Error('Conflicting --grid and --preset options')
    }
    const sugarPreset = gridVal ?? presetVal
    let sugarColumns
    if (hasColumns) {
      if (typeof parsed.columns !== 'string' || !/^-?\d+$/.test(parsed.columns.trim())) {
        throw new Error('--columns must be an integer between 1 and 6')
      }
      sugarColumns = Number(parsed.columns.trim())
      if (!Number.isInteger(sugarColumns) || sugarColumns < 1 || sugarColumns > 6) {
        throw new Error('--columns must be an integer between 1 and 6')
      }
    }
    const sugarAspect = hasAspect ? readStr(parsed.aspect, 'aspect') : undefined
    let sugarCaptions
    if (hasCaptions) {
      if (parsed.captions === true) throw new Error('--captions requires a JSON array')
      sugarCaptions = jsonArgument(parsed.captions)
      if (!Array.isArray(sugarCaptions)) throw new Error('--captions must be a JSON array')
    }
    let sugarBlocks
    if (hasBlocks) {
      if (parsed.blocks === true) throw new Error('--blocks requires a JSON array')
      sugarBlocks = jsonArgument(parsed.blocks)
      if (!Array.isArray(sugarBlocks)) throw new Error('--blocks must be a JSON array')
    }
    let layout
    if (baseArgs.layout === undefined) {
      layout = {}
    } else if (typeof baseArgs.layout === 'string') {
      layout = baseArgs.layout.trim() ? { preset: baseArgs.layout.trim() } : {}
    } else if (typeof baseArgs.layout === 'object' && baseArgs.layout !== null && !Array.isArray(baseArgs.layout)) {
      layout = { ...baseArgs.layout }
    } else {
      throw new Error('--layout must be a preset string or JSON object')
    }
    const stylePairs = [
      ['preset', sugarPreset],
      ['columns', sugarColumns],
      ['aspect', sugarAspect],
      ['captions', sugarCaptions],
    ]
    if (layout.gallery !== undefined) {
      if (!layout.gallery || typeof layout.gallery !== 'object' || Array.isArray(layout.gallery)) {
        throw new Error('layout.gallery must be an object')
      }
      const gallery = { ...layout.gallery }
      for (const [k, v] of stylePairs) {
        if (v !== undefined && layout[k] === undefined && gallery[k] === undefined) gallery[k] = v
      }
      layout.gallery = gallery
    } else {
      for (const [k, v] of stylePairs) {
        if (v !== undefined && layout[k] === undefined) layout[k] = v
      }
    }
    if (sugarBlocks !== undefined && layout.blocks === undefined) {
      layout.blocks = sugarBlocks
    }
    baseArgs.layout = layout
  }
  if ((command === 'direct.post' || command === 'chat.post') && baseArgs.clientMessageId === undefined) {
    baseArgs.clientMessageId = generateId()
  }
  return baseArgs
}
exports.commandInput = (command, argv, parse, jsonArgument) => {
  const contract = Object.hasOwn(inputs, command)
    ? inputs[command]
    : process.env.AEXUS_BOT_PARSE_ONLY === '1' && Object.hasOwn(LEGACY_PARSE_ONLY_INPUTS, command)
      ? LEGACY_PARSE_ONLY_INPUTS[command]
      : undefined
  if (!contract) return undefined
  const parsed = parse(argv), result = {}
  // Keep historical literal positionals, stopping before an explicitly declared option.
  const firstOption = argv.findIndex(arg => contract.fields.some(([,source]) => typeof source === 'string' && (arg === '--'+source || arg.startsWith('--'+source+'='))))
  const raw = firstOption < 0 ? argv : argv.slice(0,firstOption)
  for (const [name, source, type, required, truthy] of contract.fields) {
    let value = typeof source === 'number'
      ? (contract.rawPositionals ? raw : parsed._)[source] : parsed[source]
    if (value === undefined && typeof source === 'number' && !contract.rawPositionals) {
      value = parsed[kebab(name)]
    }
    const input = value === undefined ? contract.defaults?.[name] : value
    if ((input === undefined && !required) || (truthy && !input)) continue
    if(type === 'boolean-value' && input !== true && input !== false && input !== 'true' && input !== 'false')throw Error('--'+source+' requires true or false')
    result[name] = type === 'boolean-value' ? input === true || input === 'true' : type === 'number' ? Number(input) : type === 'boolean' ? !!input
      : type === 'nullable-text' ? (input === 'null' ? null : String(input))
      : type === 'number-or-text' ? parseNumberOrText(input)
      : type === 'json-or-text' ? parseJsonOrText(input, jsonArgument)
      : type === 'json' ? jsonArgument(input) : input
  }
  return result
}
