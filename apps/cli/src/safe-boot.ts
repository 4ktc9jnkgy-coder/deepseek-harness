/**
 * Safe-boot guard for headless profiles: counts consecutive failed boots per
 * profile and arms safe mode (skip every non-core bundle) after the threshold,
 * mirroring the desktop shell's quarantine. A failed boot is any process that
 * did not exit through the graceful shutdown path — the active-run marker
 * survives crashes, uncaught exceptions, and hard kills.
 * @module @deepseek-ai/dsh/safe-boot
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

const STATE_VERSION = 1
/** Consecutive failed boots that arm safe mode. */
export const SAFE_MODE_FAILURE_THRESHOLD = 2
const MAX_FAILURES = 100

/** Safe-boot guard state persisted outside the profile tree (clones never carry it). */
export interface SafeBootState {
  readonly version: 1
  /** Consecutive failed boots observed before safe mode engaged. */
  readonly consecutiveFailures: number
  /** Whether this profile must boot with every non-core bundle skipped. */
  readonly safeMode: boolean
  /** Marker of the in-flight boot; presence at the next start means it died. */
  readonly activeRun?: { readonly startedAt: string; readonly pid: number }
}

/** Result of arming the guard at boot start. */
export interface SafeBootArmResult {
  readonly safeMode: boolean
  /** Whether this arm newly entered safe mode after repeated failures. */
  readonly safeModeEntered: boolean
}

/** The guard's private state path for one profile. */
export function safeBootStatePath(profileName: string): string {
  return join(resolveDshHome(), 'safe-boot', `${profileName}.json`)
}

function readState(path: string): SafeBootState {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (value.version === STATE_VERSION
      && typeof value.consecutiveFailures === 'number'
      && Number.isSafeInteger(value.consecutiveFailures)
      && value.consecutiveFailures >= 0
      && typeof value.safeMode === 'boolean') {
      return value as unknown as SafeBootState
    }
  } catch {
    // Malformed guard state is a guard failure, never a boot failure.
  }
  return { version: STATE_VERSION, consecutiveFailures: 0, safeMode: false }
}

function writeState(path: string, state: SafeBootState): void {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `.${path.split('/').pop()}.${process.pid}.${randomUUID()}.tmp`)
  writeFileSync(temporary, `${JSON.stringify(state, undefined, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  renameSync(temporary, path)
}

/** Read one profile's guard state without mutating it. */
export function readSafeBootState(profileName: string): SafeBootState {
  return readState(safeBootStatePath(profileName))
}

/**
 * Arm the guard for one boot: a surviving active-run marker means the previous
 * boot did not exit cleanly, so it counts as a failure and may enter safe mode.
 * Always writes the new active-run marker for this boot.
 * @param profileName - the profile about to boot.
 * @returns whether safe mode is active for this boot, and whether it just engaged.
 */
export function armSafeBoot(profileName: string): SafeBootArmResult {
  const path = safeBootStatePath(profileName)
  const previous = readState(path)
  if (previous.safeMode) return { safeMode: true, safeModeEntered: false }
  let failures = previous.consecutiveFailures
  let safeMode = false
  if (previous.activeRun !== undefined) {
    failures = Math.min(failures + 1, MAX_FAILURES)
    if (failures >= SAFE_MODE_FAILURE_THRESHOLD) {
      safeMode = true
      failures = 0
    }
  }
  writeState(path, {
    version: STATE_VERSION,
    consecutiveFailures: failures,
    safeMode,
    activeRun: { startedAt: new Date().toISOString(), pid: process.pid },
  })
  return { safeMode, safeModeEntered: safeMode }
}

/** Clear the active-run marker and the failure counter after a clean exit. Safe mode stays armed. */
export function disarmSafeBoot(profileName: string): void {
  const path = safeBootStatePath(profileName)
  const previous = readState(path)
  writeState(path, { version: STATE_VERSION, consecutiveFailures: 0, safeMode: previous.safeMode })
}

/** Explicitly arm safe mode for the next boot. */
export function enterSafeBoot(profileName: string): void {
  writeState(safeBootStatePath(profileName), { version: STATE_VERSION, consecutiveFailures: 0, safeMode: true })
}

/** Clear safe mode; persisted bundles are untouched. */
export function exitSafeBoot(profileName: string): void {
  const path = safeBootStatePath(profileName)
  const previous = readState(path)
  writeState(path, { version: STATE_VERSION, consecutiveFailures: previous.consecutiveFailures, safeMode: false })
}

/** Whether the guard state file exists at all (used by the status command). */
export function safeBootStateExists(profileName: string): boolean {
  return existsSync(safeBootStatePath(profileName))
}
