// Generated spellings/types come from the public command registry; no second parser.
const inputs = require('./command-inputs.json')
const kebab = (name) => name.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())
exports.commandInput = (command, argv, parse, jsonArgument) => {
  if (!Object.hasOwn(inputs, command)) return undefined
  const contract = inputs[command], parsed = parse(argv), result = {}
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
      : type === 'number-or-text' ? (typeof input==='string'&&input.startsWith('"')?jsonArgument(input):/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(String(input))?Number(input):input)
      : type === 'json-or-text' ? (typeof input==='string'&&/^[\s{"@[]/.test(input)?jsonArgument(input):String(input))
      : type === 'json' ? jsonArgument(input) : input
  }
  return result
}
