/**
 * Safe-boot guard: failure counting via the active-run marker, threshold
 * arming, sticky safe mode, and explicit exit.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  armSafeBoot,
  disarmSafeBoot,
  enterSafeBoot,
  exitSafeBoot,
  readSafeBootState,
  safeBootStatePath,
  SAFE_MODE_FAILURE_THRESHOLD,
} from '../src/safe-boot.ts'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-safe-test-'))
  process.env.DSH_HOME = home
})

afterEach(() => {
  delete process.env.DSH_HOME
  rmSync(home, { recursive: true, force: true })
})

describe('safe-boot guard', () => {
  it('counts nothing across clean exits (arm then disarm)', () => {
    expect(armSafeBoot('web')).toEqual({ safeMode: false, safeModeEntered: false })
    disarmSafeBoot('web')
    expect(readSafeBootState('web')).toMatchObject({ consecutiveFailures: 0, safeMode: false })
  })

  it('counts crashed boots and arms safe mode at the threshold', () => {
    expect(armSafeBoot('web').safeMode).toBe(false)
    // Crashed: no disarm, so the next arm sees the stale marker.
    const first = armSafeBoot('web')
    expect(first).toEqual({ safeMode: false, safeModeEntered: false })
    const second = armSafeBoot('web')
    expect(second.safeMode).toBe(true)
    expect(second.safeModeEntered).toBe(true)
    expect(SAFE_MODE_FAILURE_THRESHOLD).toBe(2)
  })

  it('keeps safe mode sticky across clean exits until explicitly cleared', () => {
    armSafeBoot('web')
    armSafeBoot('web') // failure 1
    armSafeBoot('web') // failure 2: engages
    disarmSafeBoot('web')
    expect(readSafeBootState('web').safeMode).toBe(true)
    exitSafeBoot('web')
    expect(readSafeBootState('web').safeMode).toBe(false)
  })

  it('does not double-count while safe mode is already active', () => {
    armSafeBoot('web')
    armSafeBoot('web')
    armSafeBoot('web') // engages
    const again = armSafeBoot('web')
    expect(again.safeModeEntered).toBe(false)
  })

  it('explicitly arms safe mode and writes the state file', () => {
    enterSafeBoot('web')
    expect(readSafeBootState('web').safeMode).toBe(true)
    expect(safeBootStatePath('web')).toContain('safe-boot')
  })
})
