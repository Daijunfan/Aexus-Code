import { useEffect, useId, useRef, useState } from 'react'
import {
  createGrokAvatar,
  grokBody,
  grokColor,
  grokViewportScale,
  type GrokAvatarState,
} from '../assets/bots/grok-native'
import { resolveOfficialGrokAppearance } from '../assets/bots/grok-avatar-utils'
import '../styles/bot-workers.css'

type GrokAvatarController = ReturnType<typeof createGrokAvatar> & {
  poke?: (kind: string) => void
  blink?: () => void
  gaze?: (vec: [number, number] | null) => void
}

export function GrokAvatar({
  shape,
  color,
  avatarUrl,
  state = 'idle',
  seed,
  fill = 0.92,
  isPlaying = true,
  isFollowingPointer = false,
  spinSignal = 0,
  interactive = false,
}: {
  shape?: string
  color?: string
  avatarUrl?: string
  state?: GrokAvatarState
  seed?: string
  fill?: number
  isPlaying?: boolean
  isFollowingPointer?: boolean
  spinSignal?: number
  interactive?: boolean
}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const root = useRef<HTMLSpanElement>(null)
  const canvas = useRef<HTMLSpanElement>(null)
  const controllerRef = useRef<GrokAvatarController | null>(null)
  const lastSpinRef = useRef(spinSignal)
  const [photoFailed, setPhotoFailed] = useState(false)

  useEffect(() => {
    setPhotoFailed(false)
  }, [avatarUrl])

  const resolved = resolveOfficialGrokAppearance(seed, shape, color)
  const showPhoto = Boolean(avatarUrl && !photoFailed)
  const extent = grokViewportScale(fill) * 100 + '%'

  // Mount the official Grok SVG physics/animation engine ONCE per avatar instance (zero flicker on state changes).
  useEffect(() => {
    if (showPhoto) return
    const element = root.current
    const viewport = canvas.current
    if (!element || !viewport) return

    const controller = createGrokAvatar({
      id: 'grok-' + (seed ? seed.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) + '-' : '') + id,
      seed: seed ?? id,
      body: grokBody(resolved.shape),
      appearance: {
        ink: [0, 0, 0],
        spot: [0, 0, 0],
        cutout: true,
        inkPaint: grokColor(resolved.color),
      },
      size: '100%',
      fill,
      state,
      isPlaying,
      isPaused: !isPlaying,
      isFollowingPointer,
    }) as GrokAvatarController

    controllerRef.current = controller
    const detach = controller.attach({ host: element, canvas: viewport })
    return () => {
      if (controllerRef.current === controller) controllerRef.current = null
      detach()
    }
    // Intentionally mount once per identity/fill/photo toggle; live prop changes update smoothly via controller.update().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, seed, fill, showPhoto])

  // Smoothly update live animation state, shape morphing, color, playback, and gaze tracking without remounting!
  useEffect(() => {
    const controller = controllerRef.current
    if (!controller || showPhoto) return
    controller.update({
      body: grokBody(resolved.shape),
      appearance: {
        ink: [0, 0, 0],
        spot: [0, 0, 0],
        cutout: true,
        inkPaint: grokColor(resolved.color),
      },
      state,
      isPlaying,
      isPaused: !isPlaying,
      isFollowingPointer,
    })
  }, [resolved.shape, resolved.color, state, isPlaying, isFollowingPointer, showPhoto])

  // Official playful spin reaction when spinSignal increments (e.g. shape/color picked or clicked).
  useEffect(() => {
    if (spinSignal !== lastSpinRef.current) {
      lastSpinRef.current = spinSignal
      controllerRef.current?.poke?.('spin')
    }
  }, [spinSignal])

  if (showPhoto) {
    return (
      <span
        ref={root}
        className="grok-native-avatar is-photo"
        data-native-state={state}
        data-grok-playing={isPlaying ? 'true' : 'false'}
        aria-hidden="true"
      >
        <img
          src={avatarUrl}
          alt=""
          className="grok-native-photo"
          onError={() => setPhotoFailed(true)}
        />
      </span>
    )
  }

  return (
    <span
      ref={root}
      className={`grok-native-avatar${interactive ? ' is-interactive' : ''}`}
      data-native-state={state}
      data-grok-shape={resolved.shape}
      data-grok-color={resolved.color}
      data-grok-playing={isPlaying ? 'true' : 'false'}
      aria-hidden="true"
      onClick={
        interactive
          ? () => {
              controllerRef.current?.poke?.('spin')
            }
          : undefined
      }
      onPointerEnter={
        interactive
          ? () => {
              controllerRef.current?.blink?.()
            }
          : undefined
      }
    >
      <span ref={canvas} className="grok-native-canvas" style={{ width: extent, height: extent }} />
    </span>
  )
}
