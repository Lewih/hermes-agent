import { memo, useEffect, useMemo, useRef, useState } from 'react'

import { createRendererLoopPauseController } from '@/lib/renderer-loop-pause'
import { $petPosing, $petSpriteTarget, type PetInfo, type PetSpriteTarget, type PetState } from '@/store/pet'

import { DEFAULT_STATE_ROWS } from './pet-rows'

const DEFAULT_FRAME_W = 192
const DEFAULT_FRAME_H = 208
const DEFAULT_FRAMES = 6
const DEFAULT_LOOP_MS = 1100
// Mirrors agent.pet.constants.DEFAULT_SCALE — fallback only; the gateway sends
// the configured scale.
const DEFAULT_SCALE = 0.33

function readDevicePixelRatio(): number {
  const ratio = window.devicePixelRatio

  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1
}

/**
 * Track the effective renderer pixel ratio. Electron page zoom and moving a
 * window between displays can both change it without remounting the pet.
 */
function useDevicePixelRatio(): number {
  const [ratio, setRatio] = useState(readDevicePixelRatio)

  useEffect(() => {
    let resolutionQuery: MediaQueryList | null = null

    const update = () => {
      resolutionQuery?.removeEventListener('change', update)

      const next = readDevicePixelRatio()

      setRatio(current => (current === next ? current : next))

      resolutionQuery = typeof window.matchMedia === 'function' ? window.matchMedia(`(resolution: ${next}dppx)`) : null
      resolutionQuery?.addEventListener('change', update)
    }

    window.addEventListener('resize', update)
    window.visualViewport?.addEventListener('resize', update)
    update()

    return () => {
      resolutionQuery?.removeEventListener('change', update)
      window.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('resize', update)
    }
  }, [])

  return ratio
}

/** Default hold for each row of a state that cycles several (pet.json `holdSeconds`). */
export const ROW_HOLD_MS = 30_000

// local: random-walk rotation (never repeats a row back-to-back)
const ROTATION_EPOCH_SLOTS = 1024

const slotHash = (n: number) => (Math.imul(n ^ 0x5bd1e995, 0x9e3779b1) >>> 0) % 0x7fffffff

/**
 * Which of a state's rotating rows shows at `now`. Each slot steps a random
 * 1..n-1 rows ahead of the previous one, so it feels random but never repeats a
 * row back-to-back, and every surface/frame agrees (pure function of the slot;
 * the walk restarts from a hashed row every ROTATION_EPOCH_SLOTS, ~an hour).
 */
export function rotatingRow(rowNames: string[], now: number, slotMs: number): string {
  const n = rowNames.length

  if (n <= 1) {
    return rowNames[0]
  }

  const slot = Math.floor(now / slotMs)
  const epoch = Math.floor(slot / ROTATION_EPOCH_SLOTS) * ROTATION_EPOCH_SLOTS
  let idx = slotHash(epoch) % n

  for (let s = epoch + 1; s <= slot; s++) {
    idx = (idx + 1 + (slotHash(s) % (n - 1))) % n
  }

  return rowNames[idx]
}

const STATE_ALIASES: Partial<Record<PetState, string[]>> = {
  idle: ['idle'],
  wave: ['wave', 'waving'],
  jump: ['jump', 'jumping'],
  run: ['run', 'running'],
  failed: ['failed'],
  review: ['review'],
  waiting: ['waiting'],
  // Opt-in (pet.json `behaviors.sleep`); without it the idle row shows.
  sleep: ['sleep', 'idle']
}

const ROW_TO_STATE: Record<string, PetState> = {
  idle: 'idle',
  wave: 'wave',
  waving: 'wave',
  jump: 'jump',
  jumping: 'jump',
  run: 'run',
  running: 'run',
  'running-right': 'run',
  'running-left': 'run',
  failed: 'failed',
  review: 'review',
  waiting: 'waiting'
}

interface PetSpriteProps {
  info: PetInfo
  /** Opt in to pausing on blur; visible pets animate by default. */
  pauseWhenUnfocused?: boolean
  /** On-screen scale multiplier applied on top of the pet's native scale. */
  zoom?: number
  /**
   * Force a specific animation state instead of reading the live `$petSpriteTarget`.
   * Used by the generate-flow preview to showcase every row without driving (or
   * being driven by) the real agent activity that moves the floating mascot.
   */
  stateOverride?: PetState
  /** Force a concrete row name from `info.stateRows` (e.g. `running-right`). */
  rowOverride?: string
}

/**
 * Canvas renderer for a petdex spritesheet — the one piece that must be
 * TypeScript (the engine's decode/encode is Python). Draws the row matching the
 * live `$petSpriteTarget` (or a preview's overrides), stepping
 * `framesPerState` frames across a `loopMs` loop.
 *
 * The target is read via a ref + subscription rather than a prop,
 * so the frequent activity-driven state changes during an agent turn update the
 * canvas (inside its RAF loop) WITHOUT triggering a React re-render. Combined
 * with `memo`, this component effectively never re-renders after mount until
 * the pet itself changes.
 */
function PetSpriteImpl({ info, zoom = 1, stateOverride, rowOverride, pauseWhenUnfocused = false }: PetSpriteProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const targetRef = useRef<PetSpriteTarget>($petSpriteTarget.get())
  const overrideRef = useRef<PetState | undefined>(stateOverride)
  const rowOverrideRef = useRef<string | undefined>(rowOverride)
  const kickAnimationRef = useRef<() => void>(() => undefined)

  // Keep the override current without re-running the RAF setup effect.
  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    overrideRef.current = stateOverride
    kickAnimationRef.current()
  }, [stateOverride])

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    rowOverrideRef.current = rowOverride
    kickAnimationRef.current()
  }, [rowOverride])

  const frameW = info.frameW ?? DEFAULT_FRAME_W
  const frameH = info.frameH ?? DEFAULT_FRAME_H
  const frames = info.framesPerState ?? DEFAULT_FRAMES
  const framesByState = info.framesByState
  const framesByRow = info.framesByRow
  const loopMs = info.loopMs ?? DEFAULT_LOOP_MS
  const scale = (info.scale ?? DEFAULT_SCALE) * zoom
  const rows = info.stateRows ?? DEFAULT_STATE_ROWS
  const rowOverrides = info.behaviors?.rows
  const rowHolds = info.behaviors?.holdSeconds
  const costumes = info.behaviors?.costumes
  const pixelRatio = useDevicePixelRatio()

  const drawW = Math.round(frameW * scale)
  const drawH = Math.round(frameH * scale)
  const backingW = Math.max(1, Math.round(drawW * pixelRatio))
  const backingH = Math.max(1, Math.round(drawH * pixelRatio))

  const image = useMemo(() => {
    if (!info.spritesheetBase64) {
      return null
    }

    const img = new Image()
    img.src = `data:${info.mime ?? 'image/webp'};base64,${info.spritesheetBase64}`

    return img
  }, [info.spritesheetBase64, info.mime])

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    const canvas = canvasRef.current

    if (!canvas || !image) {
      return
    }

    // willReadFrequently: the pop-out overlay samples this canvas's alpha under
    // the cursor (per-pixel click-through), so opt into the CPU-readback path.
    const ctx = canvas.getContext('2d', { willReadFrequently: true })

    if (!ctx) {
      return
    }

    // Track state via subscription, not a prop — no re-render on activity ticks.
    targetRef.current = $petSpriteTarget.get()

    let raf = 0
    let wakeTimer = 0
    let stopped = false
    let frame = 0
    let lastStep = performance.now()
    let drawnFrame = -1
    let drawnRow = -1
    let activeRow = -1
    let activeCount = -1

    // Costume change (pet.json `costumes`): a once-only intro row played before
    // the newly active row loops, e.g. a hat swap. Unlisted rows keep the last look.
    const costumeOfRow = new Map<string, string>()

    for (const [name, spec] of Object.entries(costumes ?? {})) {
      for (const rowName of spec.rows ?? []) {
        if (!costumeOfRow.has(rowName)) {
          costumeOfRow.set(rowName, name)
        }
      }
    }

    let lastCostume: string | undefined
    let intro: { row: number; count: number } | null = null
    let pauseController: ReturnType<typeof createRendererLoopPauseController> | null = null

    const rendererPaused = () => pauseController?.isPaused() ?? document.visibilityState === 'hidden'

    const cancelWakeTimer = () => {
      if (wakeTimer !== 0) {
        window.clearTimeout(wakeTimer)
        wakeTimer = 0
      }
    }

    const cancelRaf = () => {
      if (raf !== 0) {
        window.cancelAnimationFrame(raf)
        raf = 0
      }
    }

    const clearScheduled = () => {
      cancelWakeTimer()
      cancelRaf()
    }

    const scheduleFrame = (delayMs = 0) => {
      if (stopped || rendererPaused() || raf !== 0 || wakeTimer !== 0) {
        return
      }

      if (delayMs > 16) {
        wakeTimer = window.setTimeout(() => {
          wakeTimer = 0
          scheduleFrame()
        }, delayMs)

        return
      }

      raf = window.requestAnimationFrame(render)
    }

    const kickAnimation = () => {
      if (stopped || rendererPaused()) {
        return
      }

      cancelWakeTimer()
      scheduleFrame()
    }

    const handleVisibilityChange = () => {
      clearScheduled()

      if (rendererPaused()) {
        return
      }

      lastStep = performance.now()
      drawnFrame = -1
      kickAnimation()
    }

    // pet.json `behaviors`: the rows each state cycles through (only ones the sheet has), and their hold.
    const cycles = new Map(
      Object.entries(rowOverrides ?? {}).map(([s, names]) => [
        s,
        { holdMs: (rowHolds?.[s as PetState] ?? 0) * 1000 || ROW_HOLD_MS, names: names.filter(n => rows.includes(n)) }
      ])
    )

    // Wall-clock slots, so remounts and every surface stay in step.
    const overrideRow = (s: PetState): string | undefined => {
      const cycle = cycles.get(s)

      return cycle?.names.length ? rotatingRow(cycle.names, Date.now(), cycle.holdMs) : undefined
    }

    const rowIndexForState = (s: PetState): number => {
      for (const key of STATE_ALIASES[s] ?? [s]) {
        const idx = rows.indexOf(key)

        if (idx >= 0) {
          return idx
        }
      }

      return 0
    }

    // Resolve a state to the row it draws and its real frame count. A state
    // with no real frames (ragged sheet, empty row) falls back to idle rather
    // than flashing blank padding.
    const resolve = (s: PetState): { row: number; count: number } => {
      const override = overrideRow(s)

      if (override) {
        return resolveRow(override)
      }

      const real = framesByState?.[s] ?? frames

      if (real > 0) {
        return { row: rowIndexForState(s), count: real }
      }

      return { row: rowIndexForState('idle'), count: Math.max(1, framesByState?.idle ?? frames) }
    }

    const resolveRow = (rowName: string): { row: number; count: number } => {
      const row = rows.indexOf(rowName)
      const state = ROW_TO_STATE[rowName]

      const count = Math.max(
        1,
        framesByRow?.[rowName] ?? framesByState?.[rowName] ?? (state ? framesByState?.[state] : 0) ?? frames
      )

      return { row: row >= 0 ? row : rowIndexForState(state ?? 'idle'), count }
    }

    const render = (now: number) => {
      raf = 0

      if (stopped || rendererPaused()) {
        return
      }

      const forcedRow = rowOverrideRef.current ?? (overrideRef.current ? undefined : targetRef.current.row)
      const { row, count } = forcedRow ? resolveRow(forcedRow) : resolve(overrideRef.current ?? targetRef.current.state)

      // A handling state / plugin reaction wins over costumes the way it wins
      // over agent state: it shows at once (any running intro is cut) and leaves
      // the costume bookkeeping alone, so returning to the same look plays no
      // intro and a look that changed meanwhile gets its intro afterwards.
      const posed = !forcedRow && overrideRef.current === undefined && $petPosing.get()

      if (posed) {
        intro = null
      }

      if (row !== activeRow || count !== activeCount) {
        if (row !== activeRow && !posed) {
          const costume = costumeOfRow.get(rows[row] ?? '')
          const introName = costume && lastCostume && costume !== lastCostume ? costumes?.[costume]?.intro : undefined
          // A forced row is the roam (walk / hop, from $petSpriteTarget.row): the pet is already
          // moving, so it switches look at once instead of playing an intro on the spot mid-stride.
          intro = introName && !forcedRow && rows.includes(introName) ? resolveRow(introName) : null
          lastCostume = costume ?? lastCostume
        }

        activeRow = row
        activeCount = count
        frame = 0
        lastStep = now
        drawnFrame = -1
      }

      // Per-state step keeps every state's loop ~loopMs even when frame counts
      // differ; counts vary per row so derive the cadence here, not once.
      if (now - lastStep >= loopMs / (intro ? intro.count : count)) {
        frame += 1
        lastStep = now
      }

      if (intro && frame >= intro.count) {
        // Intro done: hand over to the row it introduced, from its first frame.
        intro = null
        frame = 0
      }

      const drawRow = intro ? intro.row : row
      const drawCount = intro ? intro.count : count
      frame %= drawCount

      if (!image.complete || image.naturalWidth <= 0) {
        return
      }

      // Only touch the canvas when the visible cell actually changes. The RAF
      // wakes when a sprite cell is due, so the idle path avoids a 60Hz loop.
      if (frame !== drawnFrame || drawRow !== drawnRow) {
        const sx = frame * frameW
        const sy = drawRow * frameH
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        // Smooth (bicubic) upscale: petdex sheets are illustration art, not
        // pixel art — nearest-neighbour makes zoomed frames look blocky.
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(image, sx, sy, frameW, frameH, 0, 0, backingW, backingH)
        drawnFrame = frame
        drawnRow = drawRow
      }

      scheduleFrame(Math.max(0, loopMs / drawCount - (now - lastStep)))
    }

    kickAnimationRef.current = kickAnimation

    const unsubState = $petSpriteTarget.listen(next => {
      targetRef.current = next
      kickAnimation()
    })

    image.addEventListener('load', kickAnimation)
    pauseController = createRendererLoopPauseController(handleVisibilityChange, { pauseWhenUnfocused })
    scheduleFrame()

    return () => {
      stopped = true
      kickAnimationRef.current = () => undefined
      clearScheduled()
      image.removeEventListener('load', kickAnimation)
      pauseController?.dispose()
      unsubState()
    }
  }, [
    image,
    frameW,
    frameH,
    frames,
    framesByState,
    framesByRow,
    loopMs,
    backingW,
    backingH,
    rows,
    rowOverrides,
    rowHolds,
    costumes,
    pauseWhenUnfocused
  ])

  return (
    <canvas
      aria-label={info.displayName ? `${info.displayName} pet` : 'pet'}
      height={backingH}
      ref={canvasRef}
      style={{ height: drawH, width: drawW }}
      width={backingW}
    />
  )
}

/**
 * Memoized so a parent re-render (e.g. a position commit on drag-end) doesn't
 * re-run the canvas setup. Props change only when the pet itself changes.
 */
export const PetSprite = memo(PetSpriteImpl)
