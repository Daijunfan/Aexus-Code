import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  deriveSkillSlug,
  isValidSkillAccent,
  isValidSkillIcon,
  normalizeSkillSlug,
  skillMatchesQuery,
  toSkillRef,
  type ChatSkill,
  type ChatSkillAccentId,
  type ChatSkillIconId,
  type ChatSkillRef,
} from '../../shared/bot-skills'
import { atomicJson, readJson } from '../atomic-file'

const SAFE_SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,79}$/

function normalizeSkillRecord(raw: unknown): ChatSkill | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<ChatSkill>
  if (typeof item.id !== 'string' || !SAFE_SKILL_ID_RE.test(item.id)) return null
  const name = typeof item.name === 'string' ? item.name.trim() : ''
  const instructions = typeof item.instructions === 'string' ? item.instructions.trim() : ''
  const slug = normalizeSkillSlug(typeof item.slug === 'string' && item.slug.trim() ? item.slug : name)
  if (!name || !slug || !instructions) return null
  const now = Date.now()
  const createdAt = typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : now
  return {
    id: item.id,
    slug,
    name: name.slice(0, 80),
    description: typeof item.description === 'string' ? item.description.trim().slice(0, 240) : '',
    instructions,
    icon: isValidSkillIcon(item.icon) ? item.icon : 'sparkle',
    accent: isValidSkillAccent(item.accent) ? item.accent : 'violet',
    category: typeof item.category === 'string' ? item.category.trim().slice(0, 48) : '',
    pinned: Boolean(item.pinned),
    revision: typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision >= 1 ? item.revision : 1,
    createdAt,
    updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt,
  }
}

export class ChatSkillStore {
  private readonly filePath: string

  constructor(rootDir: string) {
    this.filePath = path.join(rootDir, 'skills.json')
  }

  private readAllRaw(): ChatSkill[] {
    const raw = readJson<unknown[]>(this.filePath, () => [], Array.isArray)
    return raw.map(normalizeSkillRecord).filter((s): s is ChatSkill => Boolean(s))
  }

  private writeAll(skills: ChatSkill[]): void {
    atomicJson(this.filePath, skills, true, 'background')
  }

  list(opts?: { query?: string; category?: string }): ChatSkill[] {
    const query = (opts?.query ?? '').trim()
    const category = (opts?.category ?? '').trim().toLowerCase()
    return this.readAllRaw()
      .filter((s) => (!category || (s.category ?? '').toLowerCase() === category) && skillMatchesQuery(s, query))
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt)
  }

  getOptional(idOrSlug: string): ChatSkill | undefined {
    const raw = String(idOrSlug ?? '').trim()
    if (!raw) return undefined
    const all = this.readAllRaw()
    const byId = all.find((s) => s.id === raw)
    if (byId) return byId
    const slug = normalizeSkillSlug(raw)
    if (!slug) return undefined
    return all.find((s) => s.slug.toLowerCase() === slug.toLowerCase())
  }

  get(idOrSlug: string): ChatSkill {
    const found = this.getOptional(idOrSlug)
    if (!found) {
      throw Object.assign(Error(`Unknown local Skill: ${idOrSlug}`), { code: 'SKILL_NOT_FOUND', status: 404 })
    }
    return found
  }

  save(input: {
    id?: string
    slug: string
    name: string
    description?: string
    instructions: string
    icon?: ChatSkillIconId
    accent?: ChatSkillAccentId
    category?: string
    pinned?: boolean
    expectedRevision?: number
  }): ChatSkill {
    const name = String(input.name ?? '').trim().slice(0, 80)
    if (!name) {
      throw Object.assign(Error('Enter a Skill name.'), { code: 'INVALID_ARGS', status: 400 })
    }
    const slug = normalizeSkillSlug(input.slug || deriveSkillSlug(name))
    if (!slug) {
      throw Object.assign(Error('Enter a valid @slug handle for the Skill.'), { code: 'INVALID_ARGS', status: 400 })
    }
    const instructions = String(input.instructions ?? '').trim()
    if (!instructions) {
      throw Object.assign(Error('Enter instructions for the Skill.'), { code: 'INVALID_ARGS', status: 400 })
    }
    const skills = this.readAllRaw()
    const now = Date.now()

    if (input.id) {
      if (!SAFE_SKILL_ID_RE.test(input.id)) {
        throw Object.assign(Error(`Invalid Skill id: ${input.id}`), { code: 'INVALID_ID', status: 400 })
      }
      const existingIdx = skills.findIndex((s) => s.id === input.id)
      if (existingIdx >= 0) {
        const prev = skills[existingIdx]
        if (input.expectedRevision !== undefined && input.expectedRevision !== prev.revision) {
          throw Object.assign(Error('Skill changed. Reload before saving.'), { code: 'REVISION_CONFLICT', status: 409 })
        }
        const slugClash = skills.find((s) => s.id !== prev.id && s.slug.toLowerCase() === slug.toLowerCase())
        if (slugClash) {
          throw Object.assign(Error(`A Skill with handle @${slug} already exists.`), { code: 'SLUG_CONFLICT', status: 409 })
        }
        const updated: ChatSkill = {
          ...prev,
          slug,
          name,
          description: input.description !== undefined ? input.description.trim().slice(0, 240) : prev.description ?? '',
          instructions,
          icon: isValidSkillIcon(input.icon) ? input.icon : prev.icon,
          accent: isValidSkillAccent(input.accent) ? input.accent : prev.accent,
          category: input.category !== undefined ? input.category.trim().slice(0, 48) : prev.category ?? '',
          pinned: input.pinned !== undefined ? Boolean(input.pinned) : Boolean(prev.pinned),
          revision: prev.revision + 1,
          updatedAt: now,
        }
        skills[existingIdx] = updated
        this.writeAll(skills)
        return updated
      }
      if (input.expectedRevision !== undefined && input.expectedRevision > 0) {
        throw Object.assign(Error(`Unknown local Skill: ${input.id}`), { code: 'SKILL_NOT_FOUND', status: 404 })
      }
    }

    const slugClash = skills.find((s) => s.slug.toLowerCase() === slug.toLowerCase())
    if (slugClash) {
      throw Object.assign(Error(`A Skill with handle @${slug} already exists.`), { code: 'SLUG_CONFLICT', status: 409 })
    }
    const id = input.id && SAFE_SKILL_ID_RE.test(input.id) ? input.id : `sk_${randomUUID()}`
    const created: ChatSkill = {
      id,
      slug,
      name,
      description: (input.description ?? '').trim().slice(0, 240),
      instructions,
      icon: isValidSkillIcon(input.icon) ? input.icon : 'sparkle',
      accent: isValidSkillAccent(input.accent) ? input.accent : 'violet',
      category: (input.category ?? '').trim().slice(0, 48),
      pinned: Boolean(input.pinned),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    }
    skills.push(created)
    this.writeAll(skills)
    return created
  }

  delete(idOrSlug: string): { deleted: true; id: string; slug: string } {
    const skills = this.readAllRaw()
    const raw = String(idOrSlug ?? '').trim()
    const normSlug = normalizeSkillSlug(raw)
    const idx = skills.findIndex(
      (s) => s.id === raw || (normSlug && s.slug.toLowerCase() === normSlug.toLowerCase()),
    )
    if (idx < 0) {
      throw Object.assign(Error(`Unknown local Skill: ${idOrSlug}`), { code: 'SKILL_NOT_FOUND', status: 404 })
    }
    const [removed] = skills.splice(idx, 1)
    this.writeAll(skills)
    return { deleted: true, id: removed.id, slug: removed.slug }
  }

  /** Resolve a list of skill IDs or @slug handles into immutable ChatSkillRef snapshots for wire-packing & UI pills. */
  resolveRefs(skillIds?: readonly string[]): ChatSkillRef[] {
    if (!skillIds?.length) return []
    const seen = new Set<string>()
    const refs: ChatSkillRef[] = []
    for (const rawId of skillIds) {
      const skill = this.get(String(rawId))
      if (seen.has(skill.id)) continue
      seen.add(skill.id)
      refs.push(toSkillRef(skill))
    }
    return refs
  }

  /** Enrich unpacked skill refs (e.g. from remote web history sync) with matching local icon/accent metadata if still present. */
  enrichRefs(refs: readonly ChatSkillRef[]): ChatSkillRef[] {
    if (!refs.length) return []
    const all = this.readAllRaw()
    const bySlug = new Map(all.map((s) => [s.slug.toLowerCase(), s]))
    return refs.map((ref) => {
      const local = bySlug.get(ref.slug.toLowerCase())
      if (!local) return ref
      return {
        ...ref,
        id: local.id,
        icon: ref.icon ?? local.icon,
        accent: ref.accent ?? local.accent,
        description: ref.description ?? local.description,
      }
    })
  }
}
