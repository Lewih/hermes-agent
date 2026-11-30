import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mutable stand-in for the live pose: tests flip `pose` / `override` and call `emit`.
const petMock = vi.hoisted(() => {
  const listeners = new Set<(target: { state: string; row?: string }) => void>()

  const mock = {
    pose: 'idle',
    row: undefined as string | undefined,
    override: null as null | string,
    emit: (pose: string, override: null | string) => {
      mock.pose = pose
      mock.override = override
      listeners.forEach(listener => listener({ state: pose, row: mock.row }))
    },
    listeners
  }

  return mock
})

vi.mock('@/store/pet', () => ({
  $petSpriteTarget: {
    get: () => ({ state: petMock.pose, row: petMock.row }),
    listen: (callback: (target: { state: string; row?: string }) => void) => {
      petMock.listeners.add(callback)

      return () => {
        petMock.listeners.delete(callback)
      }
    }
  },
  $petPosing: { get: () => petMock.override !== null }
}))

import type { PetInfo, PetState } from '@/store/pet'
import { reactRoot } from '@/test/react-root'

import { installWindowStateBridge, setDocumentHidden, type WindowStateBridge } from '../../test/window-state'

import { roamHopRow } from './pet-rows'
import { PetSprite, rotatingRow, ROW_HOLD_MS } from './pet-sprite'

const INFO = {
  enabled: true,
  frameH: 16,
  frameW: 16,
  framesPerState: 2,
  loopMs: 120,
  scale: 1,
  spritesheetBase64: 'stub',
  stateRows: ['idle']
}

const mount = reactRoot()
let windowState: WindowStateBridge
let drawImage: ReturnType<typeof vi.fn>

function installRaf() {
  let nextId = 1
  const frames = new Map<number, FrameRequestCallback>()

  const request = vi.fn((callback: FrameRequestCallback) => {
    const id = nextId++
    frames.set(id, callback)

    return id
  })

  const cancel = vi.fn((id: number) => {
    frames.delete(id)
  })

  Object.defineProperty(window, 'requestAnimationFrame', { configurable: true, value: request })
  Object.defineProperty(window, 'cancelAnimationFrame', { configurable: true, value: cancel })

  return {
    cancel,
    pending: () => frames.size,
    request,
    runNext: (now: number) => {
      const next = frames.entries().next().value

      if (!next) {
        throw new Error('No pending RAF')
      }

      const [id, callback] = next
      frames.delete(id)
      callback(now)
    }
  }
}

describe('PetSprite RAF scheduling', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vi.useFakeTimers()
    setDocumentHidden(false)
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 })
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    windowState = installWindowStateBridge()
    vi.stubGlobal(
      'Image',
      class extends EventTarget {
        complete = true
        naturalWidth = 16
        src = ''
      } as unknown as typeof Image
    )
    drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      drawImage,
      imageSmoothingEnabled: false
    } as unknown as CanvasRenderingContext2D)
  })

  afterEach(() => {
    mount.unmount()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    setDocumentHidden(false)
    delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop
  })

  it('sleeps between visible sprite frames instead of chaining RAFs', () => {
    const raf = installRaf()

    mount.render(<PetSprite info={INFO} />)

    expect(raf.request).toHaveBeenCalledTimes(1)

    act(() => {
      raf.runNext(0)
    })

    expect(raf.request).toHaveBeenCalledTimes(1)
    expect(raf.pending()).toBe(0)
    expect(vi.getTimerCount()).toBe(1)

    act(() => {
      vi.advanceTimersByTime(60)
    })

    expect(raf.request).toHaveBeenCalledTimes(2)
  })

  const CYCLE = {
    stateRows: ['idle', 'running', 'dancing', 'juggling'],
    behaviors: { rows: { run: ['dancing', 'juggling'] } }
  }

  // local: cycles follow the random-walk rotatingRow, not a plain modulo
  const cycleRow = (now: number, holdMs = ROW_HOLD_MS) => CYCLE.stateRows.indexOf(rotatingRow(CYCLE.behaviors.rows.run, now, holdMs))

  // [case, info, state, wall clock, row drawn]
  it.each([
    [
      'draws the row a behavior points a state at',
      { stateRows: ['idle', 'failed', 'review', 'crying'], behaviors: { rows: { failed: ['crying'] } } },
      'failed',
      0,
      3
    ],
    [
      'ignores a behavior row the sheet lacks',
      { stateRows: ['idle', 'failed'], behaviors: { rows: { failed: ['crying'] } } },
      'failed',
      0,
      1
    ],
    ['cycles listed rows by wall-clock slot (slot 3)', CYCLE, 'run', ROW_HOLD_MS * 3, cycleRow(ROW_HOLD_MS * 3)],
    ['cycles listed rows by wall-clock slot (slot 4)', CYCLE, 'run', ROW_HOLD_MS * 4, cycleRow(ROW_HOLD_MS * 4)],
    [
      "holds each row for the state's holdSeconds",
      { ...CYCLE, behaviors: { ...CYCLE.behaviors, holdSeconds: { run: 5 } } },
      'run',
      5_000,
      cycleRow(5_000, 5_000)
    ]
  ] as const)('%s', (_case, behavior, state, now, row) => {
    const raf = installRaf()
    vi.setSystemTime(now)

    mount.render(<PetSprite info={{ ...INFO, ...behavior } as PetInfo} stateOverride={state} />)
    act(() => raf.runNext(0))

    expect(drawImage).toHaveBeenLastCalledWith(expect.anything(), 0, row * 16, 16, 16, 0, 0, 16, 16)
  })

  it('plays a costume intro once when the look changes, then loops the new row', () => {
    const raf = installRaf()

    const info = {
      ...INFO,
      stateRows: ['idle', 'smiling', 'party-intro'],
      framesByRow: { idle: 2, smiling: 2, 'party-intro': 2 },
      behaviors: {
        rows: { wave: ['smiling'] },
        costumes: { top: { rows: ['idle'] }, party: { rows: ['smiling'], intro: 'party-intro' } }
      }
    }

    const rowsDrawn = () => drawImage.mock.calls.map(call => (call[2] as number) / 16)
    let clock = 0

    // Advance fake time and flush whatever the sprite scheduled (RAF or wake timer).
    const tick = (ms: number) =>
      act(() => {
        clock += ms
        vi.advanceTimersByTime(ms)

        while (raf.pending()) {
          raf.runNext(clock)
        }
      })

    // re-render the SAME root (mount.render would mount a fresh instance)
    const rerender = (state: PetState) => act(() => mount.root!.render(<PetSprite info={info} stateOverride={state} />))

    mount.render(<PetSprite info={info} stateOverride="idle" />)
    tick(0)
    expect(rowsDrawn()).toEqual([0])

    rerender('wave')
    tick(1)
    tick(60)
    tick(60)
    tick(60)
    const afterSwap = rowsDrawn().slice(1)
    // intro row (2) plays its 2 frames once, then the smiling row (1) takes over
    expect(afterSwap.slice(0, 3)).toEqual([2, 2, 1])
    expect(afterSwap.slice(3).every(row => row === 1)).toBe(true)

    // same costume as before the intro? back to idle = new costume "top" with no intro
    rerender('idle')
    tick(1)
    expect(rowsDrawn().at(-1)).toBe(0)

    // The roam forces its walk row: the look switches at once, no intro mid-stride.
    act(() => mount.root!.render(<PetSprite info={info} rowOverride="smiling" />))
    tick(1)
    tick(60)
    expect(rowsDrawn().slice(-2)).toEqual([1, 1])

    // Same for a roam row arriving via $petSpriteTarget.row (walk / hop): never an intro.
    try {
      act(() => mount.root!.render(<PetSprite info={info} stateOverride="idle" />))
      tick(1)
      expect(rowsDrawn().at(-1)).toBe(0)
      act(() => mount.root!.render(<PetSprite info={info} />))
      petMock.row = 'smiling'
      act(() => petMock.emit('idle', null))
      tick(1)
      tick(60)
      expect(rowsDrawn().slice(-2)).toEqual([1, 1])
    } finally {
      petMock.row = undefined
    }
  })

  it('a handling pose shows at once over a costume change and leaves the look bookkeeping alone', () => {
    const raf = installRaf()

    const info = {
      ...INFO,
      stateRows: ['idle', 'smiling', 'party-intro', 'held'],
      framesByRow: { idle: 2, smiling: 2, 'party-intro': 2, held: 2 },
      behaviors: {
        rows: { held: ['held'] },
        costumes: { top: { rows: ['idle'] }, party: { rows: ['smiling', 'held'], intro: 'party-intro' } }
      }
    }

    const rowsDrawn = () => drawImage.mock.calls.map(call => (call[2] as number) / 16)
    let clock = 0

    const tick = (ms: number) =>
      act(() => {
        clock += ms
        vi.advanceTimersByTime(ms)

        while (raf.pending()) {
          raf.runNext(clock)
        }
      })

    try {
      mount.render(<PetSprite info={info} />)
      tick(0)
      expect(rowsDrawn()).toEqual([0])

      // Picked up: the held row (another costume) draws straight away, no intro.
      act(() => petMock.emit('held', 'held'))
      tick(1)
      tick(60)
      expect(rowsDrawn().slice(1)).not.toContain(2)
      expect(rowsDrawn().at(-1)).toBe(3)

      // Put down: back to the same look as before, so still no intro.
      act(() => petMock.emit('idle', null))
      tick(1)
      tick(60)
      expect(rowsDrawn()).not.toContain(2)
      expect(rowsDrawn().at(-1)).toBe(0)
    } finally {
      petMock.pose = 'idle'
      petMock.override = null
    }
  })

  it('uses a DPR-sized backing store while preserving the CSS footprint', () => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 })
    const raf = installRaf()

    mount.render(<PetSprite info={INFO} />)

    const canvas = mount.container?.querySelector('canvas')

    expect(canvas).not.toBeNull()
    expect(canvas?.width).toBe(32)
    expect(canvas?.height).toBe(32)
    expect(canvas?.style.width).toBe('16px')
    expect(canvas?.style.height).toBe('16px')

    act(() => {
      raf.runNext(0)
    })

    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 16, 16, 0, 0, 32, 32)
  })

  it('cancels pending RAF work while the Electron window is paused and resumes when visible', () => {
    const raf = installRaf()

    mount.render(<PetSprite info={INFO} />)

    expect(raf.request).toHaveBeenCalledTimes(1)

    act(() => {
      windowState.emit({ isMinimized: true, isVisible: false })
    })

    expect(raf.cancel).toHaveBeenCalledTimes(1)
    expect(raf.pending()).toBe(0)

    act(() => {
      windowState.emit({ isMinimized: false, isVisible: true })
    })

    expect(raf.request).toHaveBeenCalledTimes(2)
  })

  it('keeps animating while unfocused and leaves no work after unmount', () => {
    const raf = installRaf()

    mount.render(<PetSprite info={INFO} />)

    act(() => window.dispatchEvent(new Event('blur')))
    expect(raf.pending()).toBe(1)

    act(() => window.dispatchEvent(new Event('focus')))
    expect(raf.pending()).toBe(1)

    act(() => raf.runNext(0))
    expect(vi.getTimerCount()).toBe(1)

    mount.unmount()
    expect(raf.pending()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    act(() => {
      vi.advanceTimersByTime(500)
      window.dispatchEvent(new Event('focus'))
    })
    expect(raf.pending()).toBe(0)
  })
})

describe('roamHopRow', () => {
  it("uses the sheet's own jump row for roam hops, never a remapped state", () => {
    expect(roamHopRow('jump', ['idle', 'jumping', 'smiling'])).toBe('jumping')
    expect(roamHopRow('jump')).toBe('jumping')
    expect(roamHopRow('walk', ['idle', 'jumping'])).toBeUndefined()
    expect(roamHopRow('jump', ['idle'])).toBeUndefined()
  })
})

describe('rotatingRow', () => {
  it('holds a row per slot, never repeats back-to-back, and visits every row', () => {
    const names = ['tinkering', 'dancing', 'juggling']
    const seen = new Set<string>()
    let prev = ''

    for (let slot = 0; slot < 60; slot++) {
      const row = rotatingRow(names, slot * 1000 + 10, 1000)

      expect(rotatingRow(names, slot * 1000 + 990, 1000)).toBe(row)
      expect(row).not.toBe(prev)
      seen.add(row)
      prev = row
    }

    expect(seen.size).toBe(3)
    expect(rotatingRow(['solo'], 123, 1000)).toBe('solo')
  })
})
