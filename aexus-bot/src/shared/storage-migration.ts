import { booleanSchema, nonemptySchema, objectSchema, textSchema } from './api-schema.ts'

export const STORAGE_MIGRATION_EVENT = 'storage:migration'

export type MigrationEntityKind = 'employee' | 'group' | 'bot-channel' | 'channel'

export type MigrationStage =
  | 'queued'
  | 'preflight'
  | 'scanning'
  | 'quiescing'
  | 'transferring'
  | 'verifying'
  | 'switching'
  | 'cleaning'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export type MigrationStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

export type StorageLocationSummary = {
  kind: 'local' | 'remote'
  hostId?: string
  hostName?: string
  os?: 'linux' | 'macos' | 'windows'
  directory: string
  executionKind?: 'worker' | 'cloud-native-worker'
  managed?: boolean
}

export type StorageMigrationProgress = {
  jobId: string
  entityKind: MigrationEntityKind
  entityId: string
  entityName: string
  stage: MigrationStage
  status: MigrationStatus
  from: StorageLocationSummary
  to: StorageLocationSummary
  filesDone: number
  filesTotal: number
  bytesDone: number
  bytesTotal: number
  currentFile?: string
  speedBytesPerSec?: number
  reclaimedSourceBytes?: number
  rolledBack?: boolean
  warning?: string
  error?: string
  startedAt: number
  updatedAt: number
  completedAt?: number
}

export type StorageMigrationPlan = {
  dryRun: true
  entityKind: MigrationEntityKind
  entityId: string
  entityName: string
  from: StorageLocationSummary
  to: StorageLocationSummary
  estimatedFiles: number
  estimatedBytes: number
  postCount?: number
  mediaCount?: number
  targetFreeBytes?: number
  warning?: string
}

export const CARD_MIGRATE_SCHEMA = objectSchema(
  {
    id: nonemptySchema,
    hostId: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description: 'Registered cloud host ID, or null/empty for Core-local storage',
    },
    kind: { type: 'string', enum: ['worker', 'cloud-native-worker'] },
    remoteDir: textSchema,
    cwd: textSchema,
    folderName: textSchema,
    directoryMode: { type: 'string', enum: ['default', 'bind'] },
    model: { anyOf: [textSchema, { type: 'null' }] },
    accessMode: { type: 'string', enum: ['trusted', 'isolated'] },
    keepSource: booleanSchema,
    preserveContext: booleanSchema,
    dryRun: booleanSchema,
    wait: booleanSchema,
    clientRequestId: { type: 'string', minLength: 1, maxLength: 160 },
  },
  ['id'],
)

export const CHAT_MIGRATE_SCHEMA = objectSchema(
  {
    id: nonemptySchema,
    hostId: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description: 'Registered cloud host ID, or null/empty for Core-local storage',
    },
    storageDir: textSchema,
    directory: textSchema,
    folderName: textSchema,
    mode: { type: 'string', enum: ['create', 'bind'] },
    keepSource: booleanSchema,
    expectedRevision: { type: 'integer', minimum: 1 },
    dryRun: booleanSchema,
    wait: booleanSchema,
    clientRequestId: { type: 'string', minLength: 1, maxLength: 160 },
  },
  ['id'],
)

export const MIGRATE_STATUS_SCHEMA = objectSchema({
  jobId: nonemptySchema,
  id: nonemptySchema,
  entityId: nonemptySchema,
  cancel: booleanSchema,
})
