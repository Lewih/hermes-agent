import { describe, expect, it } from 'vitest'

import { DRAG_THRESHOLD_PX, dropTarget, isDragMove } from './pet-handling'
import { groundTop, type Ledge } from './roam-geometry'

const ledge = (y: number, left = 0, right = 1000): Ledge => ({ left, right, y })

describe('isDragMove', () => {
  it('treats click jitter as a poke and real travel as a carry', () => {
    expect(isDragMove(0, 0)).toBe(false)
    expect(isDragMove(3, -2)).toBe(false)
    expect(isDragMove(DRAG_THRESHOLD_PX, 0)).toBe(false)
    expect(isDragMove(DRAG_THRESHOLD_PX + 1, 0)).toBe(true)
    expect(isDragMove(-4, -4)).toBe(true)
  })
})

describe('dropTarget', () => {
  const petH = 100
  const floor = ledge(600)
  const shelf = ledge(300, 100, 400)

  it('lands on the ledge right below the release point, not the floor under it', () => {
    expect(dropTarget([floor, shelf], 200, 50, petH)).toBe(groundTop(shelf, petH))
  })

  it('falls past a ledge it is not over', () => {
    expect(dropTarget([floor, shelf], 800, 50, petH)).toBe(groundTop(floor, petH))
  })

  it('stays put when released already standing, or below every surface', () => {
    expect(dropTarget([floor, shelf], 200, groundTop(shelf, petH), petH)).toBeNull()
    expect(dropTarget([floor], 200, 5000, petH)).toBeNull()
  })
})
