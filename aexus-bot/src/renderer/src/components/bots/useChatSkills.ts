import { useCallback, useEffect, useState } from 'react'
import type { ChatSkill, ChatSkillAccentId, ChatSkillIconId } from '../../../../shared/bot-skills'
import { api } from '../../api'

export type SaveChatSkillInput = {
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
}

export function useChatSkills(enabled = true) {
  const [skills, setSkills] = useState<ChatSkill[]>([])
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(async () => {
    if (!enabled) return
    setLoading(true)
    try {
      const res = await api.call<{ skills?: ChatSkill[] }>('bot.skill-list', {})
      if (Array.isArray(res?.skills)) {
        setSkills(res.skills)
      }
    } catch {
      // Non-fatal; retain prior skill list if backend is temporarily busy.
    } finally {
      setLoading(false)
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    void refresh()
    const off = api.onEvent((event) => {
      if (event.channel !== 'bot:changed') return
      const kind = (event.payload as { kind?: string } | undefined)?.kind
      if (kind === 'skills') {
        void refresh()
      }
    })
    return () => {
      off?.()
    }
  }, [enabled, refresh])

  const saveSkill = useCallback(async (input: SaveChatSkillInput): Promise<ChatSkill> => {
    const saved = await api.call<ChatSkill>('bot.skill-save', input)
    setSkills((prev) => {
      const idx = prev.findIndex((s) => s.id === saved.id)
      const next = idx >= 0 ? prev.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...prev]
      return next.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt)
    })
    return saved
  }, [])

  const deleteSkill = useCallback(async (idOrSlug: string): Promise<void> => {
    await api.call('bot.skill-delete', { id: idOrSlug })
    setSkills((prev) => prev.filter((s) => s.id !== idOrSlug && s.slug !== idOrSlug))
  }, [])

  return { skills, loading, refresh, saveSkill, deleteSkill }
}
