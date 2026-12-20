import { booleanSchema, nonemptySchema, objectSchema, textSchema } from './api-schema.ts'
import type { CliSpec } from './cli-contract'

export type CaptureRegion = {
  x: number
  y: number
  width: number
  height: number
}

export type CaptureHighlight = {
  text?: string
  box?: CaptureRegion
  label?: string
  color?: string
}

export type CaptureRecord = {
  captureId: string
  kind: 'channel-post' | 'employee-state' | 'view' | 'board'
  mimeType: 'image/png'
  width: number
  height: number
  bytes: number
  sha256: string
  filePath: string
  renderer: 'electron-offscreen' | 'canvas-headless'
  createdAt: number
  authorId?: string
  source: Record<string, unknown>
  deepLink?: import('./visual-cards').VisualCardJumpTarget
  delivered?: {
    conversation: string
    messageId: string
    cardId?: string
  }
}

const regionSchema = objectSchema(
  {
    x: { type: 'integer', minimum: 0, maximum: 20000 },
    y: { type: 'integer', minimum: 0, maximum: 20000 },
    width: { type: 'integer', minimum: 16, maximum: 10000 },
    height: { type: 'integer', minimum: 16, maximum: 12000 },
  },
  ['x', 'y', 'width', 'height'],
)

const highlightSchema = objectSchema({
  text: { type: 'string', maxLength: 500 },
  box: regionSchema,
  label: { type: 'string', maxLength: 120 },
  color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
})

const sendToSchema = objectSchema(
  {
    conversation: {
      type: 'string',
      pattern: '^(employee|group):.+',
      description: 'Deliver captured PNG directly into private (employee:<id>) or group (group:<id>) chat',
    },
    text: { type: 'string', maxLength: 16000 },
    clientMessageId: { type: 'string', minLength: 1, maxLength: 160 },
    includeCard: { ...booleanSchema, description: 'Include clickable source trace-back visual card metadata (default true)' },
  },
  ['conversation'],
)

export const VISUAL_CAPTURE_COMMANDS: Array<{
  name: string
  args: string
  summary: string
  gui: string
  cli?: CliSpec
  inputSchema?: Record<string, unknown>
}> = [
  {
    name: 'capture.channel-post',
    args: '[--post-id ID | --post-ids JSON | --channel-id ID] [--view post|board|posts|thread --theme light|dark --width N --scroll-stitch --highlight JSON --annotation TEXT --send-to JSON]',
    summary:
      'Capture high-fidelity native visual screenshot(s) of authorized Channel social posts (Telegram, X, YouTube, Zhihu, LinkedIn, Reddit) preserving author avatar, platform badge, time, layout, multi-image grid, quotes and stats, offscreen without disturbing foreground UI, and optionally send straight into Message chat with clickable source trace-back',
    gui: 'Channel · Visual post snapshot',
    cli: {},
    inputSchema: objectSchema({
      postId: nonemptySchema,
      postIds: { type: 'array', items: nonemptySchema, minItems: 1, maxItems: 8 },
      channelId: nonemptySchema,
      limit: { type: 'integer', minimum: 1, maximum: 8, default: 3 },
      view: { enum: ['post', 'board', 'posts', 'thread'], default: 'post' },
      theme: { enum: ['light', 'dark'], default: 'light' },
      width: { type: 'integer', minimum: 360, maximum: 1600, default: 760 },
      maxHeight: { type: 'integer', minimum: 200, maximum: 6000, default: 2800 },
      scrollStitch: booleanSchema,
      highlight: highlightSchema,
      annotation: { type: 'string', maxLength: 500 },
      region: regionSchema,
      sendTo: sendToSchema,
    }),
  },
  {
    name: 'capture.employee-state',
    args: '--employee ID [--include-transcript true|false --include-tools true|false --include-queue true|false --include-approvals true|false --include-terminal true|false --region JSON --scroll-stitch --theme light|dark --annotation TEXT --send-to JSON]',
    summary:
      'Secretary (global) / Manager & Governor (subordinates only): capture a live offscreen visual snapshot of an employee’s active conversation, native workbench, tool execution, queue and pending approval blockers without switching the user’s foreground screen; unavailable to regular Employees',
    gui: 'Secretary · Live employee workbench inspection',
    cli: {},
    inputSchema: objectSchema(
      {
        employee: nonemptySchema,
        includeTranscript: booleanSchema,
        includeTools: booleanSchema,
        includeQueue: booleanSchema,
        includeApprovals: booleanSchema,
        includeTerminal: booleanSchema,
        theme: { enum: ['light', 'dark'], default: 'light' },
        width: { type: 'integer', minimum: 420, maximum: 1600, default: 920 },
        scrollStitch: booleanSchema,
        region: regionSchema,
        annotation: { type: 'string', maxLength: 500 },
        sendTo: sendToSchema,
      },
      ['employee'],
    ),
  },
  {
    name: 'capture.view',
    args: '--view library|messages|news|hosts|employee|group|channel [--target-id ID --component NAME --region JSON --scroll-stitch --width N --height N --theme light|dark --privacy --annotation TEXT --send-to JSON]',
    summary:
      'Secretary (highest visual authority across all views, components and custom rectangular region crops) / Supervisors (managed business panels only): capture offscreen high-fidelity screenshots without altering foreground UI or focus; unavailable to regular Employees',
    gui: 'Secretary · Full-app & region visual capture',
    cli: {},
    inputSchema: objectSchema(
      {
        view: {
          enum: ['library', 'messages', 'news', 'hosts', 'employee', 'group', 'channel'],
        },
        targetId: nonemptySchema,
        component: textSchema,
        region: regionSchema,
        scrollStitch: booleanSchema,
        width: { type: 'integer', minimum: 360, maximum: 1920, default: 1120 },
        height: { type: 'integer', minimum: 240, maximum: 4800, default: 760 },
        theme: { enum: ['light', 'dark'], default: 'light' },
        privacy: booleanSchema,
        annotation: { type: 'string', maxLength: 500 },
        sendTo: sendToSchema,
      },
      ['view'],
    ),
  },
  {
    name: 'capture.read',
    args: '--capture-id ID [--include-base64 true|false]',
    summary: 'Read metadata (and optional PNG base64) for an authorized capture created in this Core host',
    gui: 'Capture inspection',
    cli: { positionals: ['captureId'] },
    inputSchema: objectSchema(
      {
        captureId: nonemptySchema,
        includeBase64: booleanSchema,
      },
      ['captureId'],
    ),
  },
]
