import { booleanSchema, nonemptySchema, objectSchema, textSchema } from './api-schema.ts'
import type { CliSpec } from './cli-contract'
import type { LibraryDomainId } from './library-api'

export type StorageCleanupMode = 'cache' | 'targets' | 'empty-dir'

export type StorageDirectoryGrant = {
  id: string
  domain: LibraryDomainId
  targetPath: string
  executorEmployeeId?: string
  mode?: StorageCleanupMode
  paths?: string[]
  recoverable?: boolean
  grantedAt: number
  expiresAt?: number
  requestId: string
}

export type StorageApprovalRequest = {
  id: string
  revision: number
  createdAt: number
  updatedAt: number
  expiresAt?: number
  status: 'pending' | 'approved' | 'denied' | 'executed' | 'expired'
  requestedBy: import('./management').PrincipalRef
  executorEmployeeId?: string
  domain: LibraryDomainId
  targetPath: string
  relativePath?: string
  mode: StorageCleanupMode
  paths?: string[]
  recoverable: boolean
  grantScope?: 'once' | 'directory'
  reason?: string
  conversation?: string
  messageId?: string
  cardId?: string
  preview: {
    fileCount: number
    dirCount: number
    totalBytes: number
    samplePaths: string[]
    categories: Array<{ kind: string; count: number; bytes: number }>
  }
  decision?: {
    by: 'user'
    at: number
    decision: 'approve' | 'deny'
    grantScope?: 'once' | 'directory'
    note?: string
  }
  execution?: {
    at: number
    by: import('./management').PrincipalRef
    removedFiles: number
    freedBytes: number
    trashId?: string
  }
}

export const STORAGE_AND_GOVERNANCE_COMMANDS: Array<{
  name: string
  args: string
  summary: string
  gui: string
  cli?: CliSpec
  inputSchema?: Record<string, unknown>
}> = [
  // =========================================================================
  // EMPLOYEE SELF-SCOPED STORAGE & ENVIRONMENT APIs
  // IRON SECURITY LAW: NO employee / targetEmployeeId parameter exists here!
  // Core binds unconditionally to the authenticated caller's own workspace.
  // =========================================================================
  {
    name: 'storage.my-usage',
    args: '[--scope workspace|authorized-shared|all --group-id ID --top N --include-duplicates true|false]',
    summary:
      'Inspect disk usage, largest subdirectories/files, build caches, duplicate files and reclaimable space strictly within your own assigned execution workspace (and explicitly authorized shared/group directories). Never accepts another employee ID.',
    gui: 'Employee · Self workspace space analysis',
    cli: {},
    inputSchema: objectSchema({
      scope: { enum: ['workspace', 'authorized-shared', 'all'], default: 'workspace' },
      groupId: nonemptySchema,
      top: { type: 'integer', minimum: 1, maximum: 50, default: 12 },
      includeDuplicates: booleanSchema,
    }),
  },
  {
    name: 'storage.my-clean',
    args: '[--scope workspace|group|shared --group-id ID --mode cache|targets|empty-dir --paths JSON --relative-dir PATH --dry-run true|false --recoverable true|false --approval-id ID --reason TEXT]',
    summary:
      'Clean build/temp caches or explicitly authorized paths strictly inside your own unique workspace (or a shared/group directory where you hold explicit user cleanup approval). Safe cache cleanup in your own workspace works directly; emptying a non-cache folder or cleaning shared/group directories requires user approval. Cross-employee parameters do not exist.',
    gui: 'Employee · Self workspace cleanup',
    cli: {},
    inputSchema: objectSchema({
      scope: { enum: ['workspace', 'group', 'shared'], default: 'workspace' },
      groupId: nonemptySchema,
      mode: { enum: ['cache', 'targets', 'empty-dir'], default: 'cache' },
      paths: { type: 'array', items: nonemptySchema, maxItems: 200 },
      relativeDir: { type: 'string', maxLength: 500 },
      dryRun: { ...booleanSchema, default: true },
      recoverable: { ...booleanSchema, default: true },
      approvalId: nonemptySchema,
      reason: { type: 'string', maxLength: 500 },
      conversation: { type: 'string', pattern: '^(employee|group):.+' },
    }),
  },
  {
    name: 'storage.restore',
    args: '--trash-id ID',
    summary:
      'Restore files previously moved to recoverable storage trash (strictly scoped to your own workspace trash or authorized admin scope); never overwrites newer existing files',
    gui: 'Library · Restore trashed cleanup batch',
    cli: { positionals: ['trashId'] },
    inputSchema: objectSchema({ trashId: nonemptySchema }, ['trashId']),
  },
  {
    name: 'workspace.health',
    args: '[--include-hosts true|false]',
    summary:
      'Employee self-diagnostics: inspect your own execution workspace free/used disk space, active background terminals/processes, queued tasks, pending approvals and authorized cloud host directory quotas. Bound automatically to caller identity.',
    gui: 'Employee · Runtime environment self-check',
    cli: {},
    inputSchema: objectSchema({
      includeHosts: booleanSchema,
    }),
  },
  {
    name: 'channel.archive-media',
    args: '--post-ids JSON [--destination workspace --include-snapshot true|false --title TEXT --folder PATH]',
    summary:
      'Batch-extract high-resolution original media and metadata from authorized Channel posts, optionally generate a visual post snapshot briefing, and archive into your own workspace',
    gui: 'Channel · Visual archive pipeline',
    cli: {},
    inputSchema: objectSchema(
      {
        postIds: { type: 'array', items: nonemptySchema, minItems: 1, maxItems: 12 },
        destination: { enum: ['workspace'], default: 'workspace' },
        includeSnapshot: booleanSchema,
        title: { type: 'string', maxLength: 200 },
        folder: { type: 'string', maxLength: 200 },
      },
      ['postIds'],
    ),
  },

  // =========================================================================
  // GLOBAL STORAGE INTELLIGENCE, APPROVAL GATE & DELEGATED CLEANUP
  // =========================================================================
  {
    name: 'storage.scan',
    args: '[--domains JSON --include-remote true|false --host-id ID --top N --stale-days N --include-duplicates true|false --publish-to JSON]',
    summary:
      'User/Secretary: deep fine-grained space audit across all 5 local Library domains and connected SSH Cloud Hosts — top directory rankings, growth trends, oversized files, duplicate attachments, stale channel media, orphan temp files and build artifacts (node_modules/.venv/target/logs)',
    gui: 'Library · Full-stack storage diagnostics',
    cli: {},
    inputSchema: objectSchema({
      domains: {
        type: 'array',
        items: { enum: ['employees', 'privateChats', 'groupsAndChannels', 'shared', 'hosts'] },
      },
      includeRemote: booleanSchema,
      hostId: nonemptySchema,
      top: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
      staleDays: { type: 'integer', minimum: 1, maximum: 365, default: 14 },
      includeDuplicates: booleanSchema,
      publishTo: objectSchema(
        {
          conversation: { type: 'string', pattern: '^(employee|group):.+' },
          text: { type: 'string', maxLength: 8000 },
          clientMessageId: { type: 'string', minLength: 1, maxLength: 160 },
        },
        ['conversation'],
      ),
    }),
  },
  {
    name: 'storage.request-clean',
    args: '--domain DOMAIN --target-path PATH [--mode cache|targets|empty-dir --paths JSON --recoverable true|false --executor-employee-id ID --reason TEXT --conversation REF]',
    summary:
      'Create a structured, dry-run-verified cleanup authorization request (with exact path, file count, reclaimable bytes and visual approval card in chat). Employees may only target their own workspace or explicitly authorized shared/group paths — never another employee workspace.',
    gui: 'Message · Storage cleanup authorization card',
    cli: {},
    inputSchema: objectSchema(
      {
        domain: { enum: ['employees', 'privateChats', 'groupsAndChannels', 'shared', 'hosts'] },
        targetPath: nonemptySchema,
        mode: { enum: ['cache', 'targets', 'empty-dir'], default: 'empty-dir' },
        paths: { type: 'array', items: nonemptySchema, maxItems: 200 },
        recoverable: { ...booleanSchema, default: true },
        executorEmployeeId: nonemptySchema,
        hostId: nonemptySchema,
        reason: { type: 'string', maxLength: 500 },
        conversation: { type: 'string', pattern: '^(employee|group):.+' },
      },
      ['domain', 'targetPath'],
    ),
  },
  {
    name: 'storage.approvals',
    args: '[--status pending|approved|denied|executed|all --limit N]',
    summary: 'List storage cleanup authorization requests and active directory grants within caller authority',
    gui: 'Library · Storage cleanup approvals',
    cli: {},
    inputSchema: objectSchema({
      status: { enum: ['pending', 'approved', 'denied', 'executed', 'all'], default: 'all' },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
    }),
  },
  {
    name: 'storage.approve',
    args: '--request-id ID --decision approve|deny [--grant-scope once|directory --note TEXT --expected-revision N --execute-now true|false]',
    summary:
      'Real user ONLY (Secretary cannot impersonate the user): approve or deny a pending sensitive storage cleanup request, optionally executing immediately and updating the chat approval card with freed bytes',
    gui: 'Message · Approve/Deny storage cleanup',
    cli: {},
    inputSchema: objectSchema(
      {
        requestId: nonemptySchema,
        decision: { enum: ['approve', 'deny'] },
        grantScope: { enum: ['once', 'directory'], default: 'once' },
        note: { type: 'string', maxLength: 500 },
        expectedRevision: { type: 'integer', minimum: 1 },
        executeNow: booleanSchema,
      },
      ['requestId', 'decision'],
    ),
  },
  {
    name: 'storage.execute-clean',
    args: '--request-id ID [--dry-run true|false]',
    summary:
      'Execute an explicitly user-approved storage cleanup request (or dry-run verify it), moving removed items into recoverable trash by default and reporting exact freed bytes',
    gui: 'Library · Execute approved cleanup',
    cli: { positionals: ['requestId'] },
    inputSchema: objectSchema(
      {
        requestId: nonemptySchema,
        dryRun: booleanSchema,
      },
      ['requestId'],
    ),
  },
  {
    name: 'storage.dispatch-clean',
    args: '--employee ID --scope self-workspace|shared|group|host [--target-path PATH --group-id ID --host-id ID --mode cache|targets|empty-dir --approval-id ID --reason TEXT]',
    summary:
      'Secretary / Supervisors: delegate a space cleanup task to an employee. Strictly permits assigning an employee to clean ONLY their own workspace or an explicitly authorized shared/group/cloud directory — Core unconditionally rejects assigning employee A to clean employee B’s workspace.',
    gui: 'Secretary · Delegate cleanup task',
    cli: {},
    inputSchema: objectSchema(
      {
        employee: nonemptySchema,
        scope: { enum: ['self-workspace', 'shared', 'group', 'host'], default: 'self-workspace' },
        targetPath: textSchema,
        groupId: nonemptySchema,
        hostId: nonemptySchema,
        mode: { enum: ['cache', 'targets', 'empty-dir'], default: 'cache' },
        approvalId: nonemptySchema,
        reason: { type: 'string', maxLength: 500 },
      },
      ['employee'],
    ),
  },

  // =========================================================================
  // SECRETARY GLOBAL TEAM RADAR & CROSS-MODULE GOVERNANCE APIs
  // =========================================================================
  {
    name: 'team.radar',
    args: '[--stuck-minutes N --include-screenshots true|false --capture-blocked true|false --send-to JSON]',
    summary:
      'User/Secretary: panoramic real-time company radar across all Governors, Managers and Employees — live state, stuck/blocked turns, pending approvals, pending questions, queue depths, workspace disk usage, optional offscreen workbench screenshots and morning-briefing card delivery',
    gui: 'Secretary · Team operations radar',
    cli: {},
    inputSchema: objectSchema({
      stuckMinutes: { type: 'integer', minimum: 1, maximum: 1440, default: 10 },
      includeScreenshots: booleanSchema,
      captureBlocked: booleanSchema,
      sendTo: objectSchema(
        {
          conversation: { type: 'string', pattern: '^(employee|group):.+' },
          text: { type: 'string', maxLength: 8000 },
          clientMessageId: { type: 'string', minLength: 1, maxLength: 160 },
        },
        ['conversation'],
      ),
    }),
  },
  {
    name: 'governance.matrix',
    args: '[--operation read|grant|revoke --employee ID --module all|channel|host --resource-id ID --rights JSON]',
    summary:
      'User/Secretary: read the unified cross-module access matrix (Channels, Cloud Hosts, Storage Grants) or orchestrate explicit per-resource permission grants/revocations',
    gui: 'Secretary · Cross-module permission orchestration',
    cli: {},
    inputSchema: objectSchema({
      operation: { enum: ['read', 'grant', 'revoke'], default: 'read' },
      employee: nonemptySchema,
      module: { enum: ['all', 'channel', 'host'], default: 'all' },
      resourceId: nonemptySchema,
      rights: objectSchema({
        read: booleanSchema,
        write: booleanSchema,
        create: booleanSchema,
      }),
    }),
  },
  {
    name: 'governance.recycle',
    args: '[--scope all|stale-channel-media|abandoned-uploads|archived-employees --stale-days N --dry-run true|false --approval-id ID]',
    summary:
      'User/Secretary: audit and controlled-reclaim inactive/orphaned lifecycle resources (stale channel media, abandoned upload staging, archived employee leftovers); dry-run by default and enforces explicit user approval before removing user/employee data',
    gui: 'Secretary · Lifecycle housekeeping',
    cli: {},
    inputSchema: objectSchema({
      scope: {
        enum: ['all', 'stale-channel-media', 'abandoned-uploads', 'archived-employees'],
        default: 'all',
      },
      staleDays: { type: 'integer', minimum: 1, maximum: 365, default: 14 },
      dryRun: { ...booleanSchema, default: true },
      approvalId: nonemptySchema,
    }),
  },
]
