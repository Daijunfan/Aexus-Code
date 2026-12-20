import type { ChatProviderId } from './chats'

export type WorkflowProviderOptions = {
  mode?: string
  connectors?: string[]
}

export type WorkflowSpec = {
  kind: 'prompt' | 'workflow'
  name: string
  template: string
  providers?: ChatProviderId[]
  perProvider?: Partial<Record<ChatProviderId,WorkflowProviderOptions>>
  start?: number
  step?: number
  count?: number
  values?: string[]
  delaySeconds?: number
}
export type SavedWorkflow = WorkflowSpec & { id: string; revision: number }
export type WorkflowStep = WorkflowProviderOptions & { providerId: ChatProviderId; prompt: string; value: string }
export type WorkflowRun = {
  id: string
  workflowId: string
  name: string
  state: 'running' | 'completed' | 'stopped' | 'failed' | 'interrupted'
  total: number
  completed: number
  characterIds: string[]
  nextAt?: number
  error?: string
}
export type WorkflowLibrary = { items: SavedWorkflow[]; run?: WorkflowRun }

export const WORKFLOW_LIMIT = 20
export const DEFAULT_DELAY_SECONDS = 8

export function seriesValues(spec:Pick<WorkflowSpec,'count'|'start'|'step'|'values'>): string[] {
  const count = spec.values?.length ?? spec.count ?? 1
  if (!Number.isSafeInteger(count) || count<1 || count>WORKFLOW_LIMIT) return []
  return spec.values ?? Array.from({length:count},(_,i)=>String((spec.start ?? 1)+i*(spec.step ?? 1)))
}

/** Preview and execution must expand the exact same ordered series. */
export function workflowSteps(spec: WorkflowSpec): WorkflowStep[] {
  if (spec.kind === 'prompt') return []
  const providers = spec.providers ?? []
  const values = seriesValues(spec)
  const count = values.length
  if (!providers.length || count * providers.length > WORKFLOW_LIMIT) return []
  const steps: WorkflowStep[] = []
  for (const [i,value] of values.entries()) {
    const prompt = spec.template.replace(/\{\{(n|i|total)\}\}/g, (_, key) =>
      key === 'n' ? value : String(key === 'i' ? i + 1 : count))
    for (const providerId of providers) steps.push({ providerId, prompt, value, ...spec.perProvider?.[providerId] })
  }
  return steps
}
