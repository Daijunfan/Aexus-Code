import { booleanSchema, nonemptySchema, objectSchema, textSchema } from './api-schema.ts'
import type { CliSpec } from './cli-contract'

export type VisualCardJumpTarget =
  | { kind: 'channel-post'; channelId: string; postId: string; label?: string }
  | { kind: 'external-notion'; url: string; pageId?: string; label?: string }
  | { kind: 'employee-chat'; employeeId: string; workbench?: boolean; label?: string }
  | { kind: 'library-section'; section: 'overview' | 'files' | 'search' | 'hosts'; path?: string; label?: string }
  | { kind: 'group-chat'; groupId: string; messageId?: string; label?: string }

export type VisualCardMetric = {
  label: string
  value: string
  hint?: string
  tone?: 'neutral' | 'accent' | 'good' | 'warn' | 'bad'
}

export type VisualCardBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'callout'; icon?: string; tone?: 'info' | 'warn' | 'good' | 'accent'; text: string }
  | { kind: 'checklist'; items: Array<{ text: string; checked: boolean }> }
  | { kind: 'code'; language?: string; code: string }
  | { kind: 'table'; columns: string[]; rows: string[][] }
  | { kind: 'bars'; title?: string; items: Array<{ label: string; value: number; display: string; ratio: number; tone?: string }> }
  | { kind: 'quote'; text: string; note?: string; meta?: string }

export type VisualCardImageRef = {
  captureId?: string
  path?: string
  dataUrl?: string
  caption?: string
  width?: number
  height?: number
  jump?: VisualCardJumpTarget
}

export type MessageVisualCard = {
  id: string
  kind:
    | 'channel-snapshot'
    | 'employee-workbench'
    | 'storage-approval'
    | 'team-radar'
    | 'data-board'
  title: string
  subtitle?: string
  icon?: string
  accent?: string
  badge?: string
  badgeTone?: 'neutral' | 'accent' | 'good' | 'warn' | 'bad'
  coverGradient?: string
  summary?: string
  metrics?: VisualCardMetric[]
  blocks?: VisualCardBlock[]
  images?: VisualCardImageRef[]
  tags?: string[]
  jump?: VisualCardJumpTarget
  secondaryJump?: VisualCardJumpTarget
  approval?: {
    requestId: string
    domain: string
    targetPath: string
    fileCount: number
    bytes: number
    recoverable: boolean
    mode: string
    status?: 'pending' | 'approved' | 'denied' | 'executed' | 'expired'
    freedBytes?: number
    removedFiles?: number
  }
  source?: {
    provider?: 'external-notion' | 'channel' | 'workbench' | 'storage' | 'radar'
    refId?: string
    capturedAt?: number
  }
  expandable?: boolean
  createdAt: number
}

const idSchema = nonemptySchema

const sendToSchema = objectSchema(
  {
    conversation: {
      type: 'string',
      pattern: '^(employee|group):.+',
      description: 'Target conversation reference: employee:<id> or group:<id>',
    },
    text: { type: 'string', maxLength: 16000 },
    clientMessageId: { type: 'string', minLength: 1, maxLength: 160 },
    includeCard: { ...booleanSchema, description: 'Attach interactive visual card metadata alongside snapshot (default true)' },
  },
  ['conversation'],
)

export const VISUAL_CARD_COMMANDS: Array<{
  name: string
  args: string
  summary: string
  gui: string
  cli?: CliSpec
  inputSchema?: Record<string, unknown>
}> = [
  {
    name: 'visual.board-card',
    args: '--title TEXT [--kind data-board|channel-snapshot|team-radar --subtitle TEXT --summary TEXT --metrics JSON --blocks JSON --post-ids JSON --include-snapshot true|false --send-to JSON]',
    summary:
      'Build and optionally send a rich multi-post comparison collage, analytics chart/table card, or interactive summary board into private or group chat with clickable source trace-back links',
    gui: 'Message · Rich visual card',
    cli: {},
    inputSchema: objectSchema(
      {
        title: { type: 'string', minLength: 1, maxLength: 200 },
        kind: { enum: ['data-board', 'channel-snapshot', 'team-radar'], default: 'data-board' },
        subtitle: { type: 'string', maxLength: 300 },
        summary: { type: 'string', maxLength: 4000 },
        badge: { type: 'string', maxLength: 60 },
        badgeTone: { enum: ['neutral', 'accent', 'good', 'warn', 'bad'] },
        postIds: { type: 'array', items: idSchema, maxItems: 6 },
        metrics: {
          type: 'array',
          maxItems: 12,
          items: objectSchema(
            {
              label: idSchema,
              value: idSchema,
              hint: textSchema,
              tone: { enum: ['neutral', 'accent', 'good', 'warn', 'bad'] },
            },
            ['label', 'value'],
          ),
        },
        blocks: { type: 'array', maxItems: 24, items: { type: 'object' } },
        tags: { type: 'array', items: idSchema, maxItems: 12 },
        includeSnapshot: booleanSchema,
        theme: { enum: ['light', 'dark'] },
        sendTo: sendToSchema,
      },
      ['title'],
    ),
  },
  {
    name: 'notion.config',
    args: '[--token SECRET --workspace-name NAME --api-base URL --clear]',
    summary:
      'User/Secretary: inspect or configure encrypted external Notion API credentials for rendering external Notion pages and databases directly inside Message chat; never returns plaintext token',
    gui: 'Settings · External Notion connection',
    cli: {},
    inputSchema: objectSchema({
      token: { type: 'string', minLength: 1, maxLength: 500 },
      workspaceName: { type: 'string', maxLength: 120 },
      apiBase: { type: 'string', maxLength: 300 },
      clear: booleanSchema,
    }),
  },
  {
    name: 'notion.fetch',
    args: '--page-id ID [--max-blocks N]',
    summary:
      'Fetch structured metadata and blocks from a configured external Notion page or database view (requires user-configured notion.config credentials)',
    gui: 'External Notion page reader',
    cli: {},
    inputSchema: objectSchema(
      {
        pageId: idSchema,
        maxBlocks: { type: 'integer', minimum: 1, maximum: 60, default: 25 },
      },
      ['pageId'],
    ),
  },
]
