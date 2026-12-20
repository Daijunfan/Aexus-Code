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
