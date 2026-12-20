import type { CommandHandler, DispatchContext, DomainModule } from './types'

const handlers = new Map<string, { domain: string; handler: CommandHandler }>()

export function registerDomain(domain: DomainModule): void {
  for (const [cmd, handler] of Object.entries(domain.handlers)) {
    const existing = handlers.get(cmd)
    if (existing) {
      if (existing.domain === domain.name && existing.handler === handler) continue
      throw Error(`Duplicate command handler registration for "${cmd}" (${existing.domain} vs ${domain.name})`)
    }
    handlers.set(cmd, { domain: domain.name, handler })
  }
}

export function hasRegisteredHandler(cmd: string): boolean {
  return handlers.has(cmd)
}

export function dispatchRegistered(ctx: DispatchContext): unknown | Promise<unknown> {
  const entry = handlers.get(ctx.cmd)
  if (!entry) throw new Error(`unknown command: ${ctx.cmd}`)
  return entry.handler(ctx)
}

export function registeredHandlerNames(): string[] {
  return [...handlers.keys()]
}
