import { booleanSchema, nonemptySchema, objectSchema, textSchema } from './api-schema.ts';
import type { CliSpec } from './cli-contract';

export type LibrarySection = 'overview' | 'files' | 'search' | 'hosts';
export type LibraryDomainId =
  | 'employees'
  | 'privateChats'
  | 'groupsAndChannels'
  | 'shared'
  | 'hosts';

export type LibraryDomainSummary = {
  id: LibraryDomainId;
  name: string;
  description: string;
  section: LibrarySection;
  assetRootId?: string;
  path?: string;
  bytes: number;
  fileCount: number;
  itemCount: number;
  remoteCount?: number;
  decoupled?: boolean;
  readOnly?: boolean;
};

export type LibraryFileHighlight = {
  id: string;
  name: string;
  path: string;
  assetId: string;
  domain: LibraryDomainId;
  domainLabel: string;
  kind: string;
  bytes: number;
  modifiedAt: number;
  storage: 'local' | 'remote' | 'cloud';
  ownerLabel: string;
  employeeId?: string;
  conversation?: string;
  hostId?: string;
};

export type LibraryOverview = {
  totalBytes: number;
  totalFiles: number;
  domains: LibraryDomainSummary[];
  byKind: Array<{ kind: string; count: number; bytes: number }>;
  recentFiles: LibraryFileHighlight[];
  largestFiles: LibraryFileHighlight[];
  hosts: {
    total: number;
    connected: number;
    osBreakdown: Record<string, number>;
  };
  generatedAt: number;
};

export type LibrarySearchDomain = 'files' | 'content' | 'conversations' | 'hosts';

export type LibrarySearchItem = {
  id: string;
  domain: LibrarySearchDomain;
  title: string;
  subtitle: string;
  snippet?: string;
  line?: number;
  kind: string;
  bytes?: number;
  modifiedAt?: number;
  assetId?: string;
  assetPath?: string;
  conversation?: string;
  messageId?: string;
  hostId?: string;
  employeeId?: string;
  storage?: 'local' | 'remote' | 'cloud';
  score: number;
};

export type LibrarySearchResponse = {
  query: string;
  total: number;
  countsByDomain: Record<LibrarySearchDomain, number>;
  indexing: boolean;
  items: LibrarySearchItem[];
};

type LibraryCommandDef = {
  name: string;
  args: string;
  summary: string;
  gui: string;
  cli: CliSpec;
  inputSchema: Record<string, unknown>;
};

const accessSchema = objectSchema(
  {
    workspace: textSchema,
    resourceIds: { type: 'array', items: nonemptySchema, minItems: 1, maxItems: 1000, uniqueItems: true },
    employees: {
      type: 'array',
      maxItems: 200,
      items: objectSchema(
        {
          employeeId: nonemptySchema,
          read: booleanSchema,
          write: booleanSchema,
          create: booleanSchema,
        },
        ['employeeId', 'read', 'write', 'create'],
      ),
    },
    updates: {
      type: 'array',
      maxItems: 200000,
      items: objectSchema(
        {
          employeeId: nonemptySchema,
          resourceId: nonemptySchema,
          read: booleanSchema,
          write: booleanSchema,
          create: booleanSchema,
        },
        ['employeeId', 'resourceId', 'read', 'write', 'create'],
      ),
    },
    expectedRevision: { type: 'integer', minimum: 0 },
  },
  [],
);

export const LIBRARY_COMMANDS: LibraryCommandDef[] = [
  {
    name: 'library.overview',
    args: '[--refresh]',
    summary: 'User or Secretary: inspect unified visual storage metrics, recent/largest files and Cloud Hosts summaries across all storage domains.',
    gui: '资料库全景统计',
    cli: {},
    inputSchema: objectSchema({ refresh: booleanSchema }, []),
  },
  {
    name: 'library.search',
    args: '[--query TEXT] [--domains JSON] [--kind TYPE] [--employee ID] [--host ID] [--min-bytes N] [--max-bytes N] [--updated-after N] [--sort relevance|recent|largest|name] [--limit N]',
    summary: 'User or Secretary: super-search filenames, full-text content snippets, conversation attachments and Cloud Hosts.',
    gui: '资料库超级搜索',
    cli: { positionals: ['query'] },
    inputSchema: objectSchema(
      {
        query: textSchema,
        domains: {
          type: 'array',
          items: { enum: ['files', 'content', 'conversations', 'hosts'] },
          maxItems: 4,
        },
        kind: { enum: ['all', 'folder', 'document', 'image', 'audio', 'video', 'code', 'archive', 'other'] },
        employeeId: nonemptySchema,
        hostId: nonemptySchema,
        minBytes: { type: 'integer', minimum: 0 },
        maxBytes: { type: 'integer', minimum: 0 },
        updatedAfter: { type: 'number', minimum: 0 },
        sort: { enum: ['relevance', 'recent', 'largest', 'name'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      [],
    ),
  },
  {
    name: 'host.resources',
    args: '',
    summary: 'List registered Cloud Hosts and effective employee read/write/create rights.',
    gui: '云主机权限目录',
    cli: {},
    inputSchema: objectSchema({}, []),
  },
  {
    name: 'host.access',
    args: '[--resources JSON --employees JSON --updates JSON --expected-revision N]',
    summary: 'User or Secretary: inspect or atomically update per-employee read/write/create grants on Cloud Hosts.',
    gui: '云主机授权管理',
    cli: { aliases: { resourceIds: 'resources' } },
    inputSchema: objectSchema(
      {
        resourceIds: { type: 'array', items: nonemptySchema, minItems: 1, maxItems: 1000, uniqueItems: true },
        employees: accessSchema.properties.employees,
        updates: accessSchema.properties.updates,
        expectedRevision: { type: 'integer', minimum: 0 },
      },
      [],
    ),
  },
  {
    name: 'host.files',
    args: 'ID --operation list|read|image|info|chunk|write|mkdir|move|trash|restore [--directory DIR] [--path PATH] [--to PATH] [--content TEXT] [--hash HASH] [--create] [--hidden] [--offset N] [--trash-id ID]',
    summary: 'Browse, read, edit, organize, or trash files directly on an authorized registered SSH Cloud Host.',
    gui: '云主机远端文件管理',
    cli: { positionals: ['id'], required: ['id', 'operation'] },
    inputSchema: objectSchema(
      {
        id: nonemptySchema,
        directory: textSchema,
        operation: { enum: ['list', 'read', 'image', 'info', 'chunk', 'write', 'mkdir', 'move', 'trash', 'restore'] },
        path: textSchema,
        to: textSchema,
        content: { type: 'string', maxLength: 4194304 },
        hash: textSchema,
        create: booleanSchema,
        hidden: booleanSchema,
        offset: { type: 'integer', minimum: 0 },
        trashId: textSchema,
      },
      ['id', 'operation'],
    ),
  },
];
