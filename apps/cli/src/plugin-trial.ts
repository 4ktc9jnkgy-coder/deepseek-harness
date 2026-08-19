/**
 * Trial-clone ("doppelgänger") plugin install for the `dsh` CLI.
 *
 * `dsh plugin add` never mutates the live profile first: the package
 * operation runs against a hard-linked clone, a headless health-check boot
 * verifies the new composition mounts, and only then are the declarative
 * files promoted into the live profile. A crashing or hanging plugin kills
 * only the trial; the live profile and its last-known-good state are
 * untouched, and a stale WAL (a crash mid-install) is discarded on the next
 * invocation.
 * @module @deepseek-ai/dsh/plugin-trial
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  linkSync,
  chmodSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { resolveProfileDir } from '@deepseek-ai/dsh-app-boot'

const BIN_NAME = 'dsh'
const STATE_VERSION = 1

/** Declarative files the install may rewrite; their before-images back the rollback. */
export const TRIAL_MANIFEST_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
] as const
export type TrialManifestFilename = typeof TRIAL_MANIFEST_FILES[number]

export type PluginTrialPhase = 'staged' | 'sealed' | 'promoted' | 'failed'

/** Persistent trial state for one profile, outside the profile tree. */
export interface PluginTrialState {
  readonly version: 1
  readonly transactionId: string
  readonly profileName: string
  readonly trialProfile: string
  readonly trialDir: string
  readonly phase: PluginTrialPhase
  /** Package specs passed to `add`, for failure messaging. */
  readonly packageSpecs: readonly string[]
  readonly createdAt: string
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Trial state path for one profile. */
export function pluginTrialStatePath(profileName: string): string {
  return join(resolveDshHome(), 'plugin-trial', `${profileName}.json`)
}

/** Backup directory holding one transaction's before-images. */
function trialBackupDir(profileName: string, transactionId: string): string {
  return join(resolveDshHome(), 'plugin-trial', profileName, transactionId)
}

/** The trial profile name and directory for one transaction. */
export function trialProfileName(profileName: string, transactionId: string): string {
  return `${profileName}.trial-${transactionId}`
}

function readState(statePath: string): PluginTrialState | undefined {
  try {
    const value = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
    if (value.version === STATE_VERSION
      && typeof value.transactionId === 'string'
      && typeof value.profileName === 'string'
      && typeof value.trialProfile === 'string'
      && typeof value.trialDir === 'string'
      && typeof value.phase === 'string'
      && ['staged', 'sealed', 'promoted', 'failed'].includes(value.phase)
      && Array.isArray(value.packageSpecs)
      && value.packageSpecs.every(spec => typeof spec === 'string')) {
      return value as unknown as PluginTrialState
    }
  } catch {
    // Malformed trial state is discarded, never trusted.
  }
  return undefined
}

function writeState(statePath: string, state: PluginTrialState): void {
  const directory = dirname(statePath)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `.${statePath.split('/').pop()}.${process.pid}.${randomUUID()}.tmp`)
  writeFileSync(temporary, `${JSON.stringify(state, undefined, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  renameSync(temporary, statePath)
}

/** Remove a trial state file, its backup directory, and (optionally) its clone. */
function clearTrial(statePath: string, profileName: string, transactionId: string, trialDir: string | undefined): void {
  rmSync(dirname(statePath), { recursive: true, force: true })
  rmSync(trialBackupDir(profileName, transactionId), { recursive: true, force: true })
  if (trialDir !== undefined) rmSync(trialDir, { recursive: true, force: true })
}

/**
 * Snapshot the live profile's declarative files and stage a new trial.
 * Any stale WAL from a crashed earlier trial is discarded first.
 * @param profileName - the live profile name.
 * @param packageSpecs - the `add` package specs, for failure messaging.
 * @returns the staged trial facts (state path, trial dir, transaction id).
 */
export function beginPluginTrial(profileName: string, packageSpecs: readonly string[]): {
  statePath: string
  transactionId: string
  trialProfile: string
  trialDir: string
} {
  const statePath = pluginTrialStatePath(profileName)
  discardStaleTrial(statePath, profileName)
  const transactionId = randomUUID()
  const trialProfile = trialProfileName(profileName, transactionId)
  const trialDir = resolveProfileDir(trialProfile)
  const backupDir = trialBackupDir(profileName, transactionId)
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const liveDir = resolveProfileDir(profileName)
  for (const name of TRIAL_MANIFEST_FILES) {
    const path = join(liveDir, name)
    if (!existsSync(path)) continue
    const bytes = readFileSync(path)
    writeFileSync(join(backupDir, `${name}.before`), bytes, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  }
  writeState(statePath, {
    version: STATE_VERSION,
    transactionId,
    profileName,
    trialProfile,
    trialDir,
    phase: 'staged',
    packageSpecs: [...packageSpecs],
    createdAt: new Date().toISOString(),
  })
  return { statePath, transactionId, trialProfile, trialDir }
}

/** Remove a stale trial (crashed mid-install) and its clone, if any. */
export function discardStaleTrial(statePath: string, profileName: string): void {
  const state = readState(statePath)
  if (state === undefined) return
  if (state.phase === 'staged' || state.phase === 'sealed') {
    clearTrial(statePath, profileName, state.transactionId, state.trialDir)
  }
}

/**
 * Mirror the live profile directory into the trial directory. Top-level
 * regular files are copied (the install may rewrite them, and a hard link
 * would corrupt the live profile); everything else is hard-linked so the
 * clone is cheap and shares the pnpm store.
 * @param liveDir - the live profile directory.
 * @param trialDir - the trial directory to create.
 */
export function createTrialClone(liveDir: string, trialDir: string): void {
  rmSync(trialDir, { recursive: true, force: true })
  mirror(liveDir, trialDir, 0)
}

function mirror(source: string, target: string, depth: number): void {
  const info = lstatSync(source)
  if (info.isSymbolicLink()) {
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(readlinkSync(source), target)
    return
  }
  if (info.isDirectory()) {
    mkdirSync(target, { recursive: true })
    for (const entry of readdirSync(source)) {
      mirror(join(source, entry), join(target, entry), depth + 1)
    }
    return
  }
  if (!info.isFile()) return
  mkdirSync(dirname(target), { recursive: true })
  if (depth === 1) {
    writeFileSync(target, readFileSync(source), { flag: 'wx' })
    chmodSync(target, info.mode & 0o777)
  } else {
    linkSync(source, target)
  }
}

/**
 * Promote a verified trial: copy the trial's declarative files into the live
 * profile. The backup stays until {@link finishPluginTrial} so a later
 * `pnpm install` failure can roll back.
 * @param statePath - the trial state path.
 * @param liveDir - the live profile directory.
 */
export function promoteTrial(statePath: string, liveDir: string): void {
  const state = requireTrial(statePath)
  if (state.phase !== 'sealed') {
    throw new Error(`${BIN_NAME}: cannot promote a trial in phase ${state.phase}`)
  }
  for (const name of TRIAL_MANIFEST_FILES) {
    const from = join(state.trialDir, name)
    const to = join(liveDir, name)
    if (existsSync(from)) writeFileSync(to, readFileSync(from))
    else rmSync(to, { force: true })
  }
  writeState(statePath, { ...state, phase: 'promoted' })
}

/** Restore the live profile's before-images and clear the failed trial. */
export function rollbackPromote(statePath: string, profileName: string, liveDir: string): void {
  const state = requireTrial(statePath)
  const backupDir = trialBackupDir(profileName, state.transactionId)
  for (const name of TRIAL_MANIFEST_FILES) {
    const backup = join(backupDir, `${name}.before`)
    const to = join(liveDir, name)
    if (existsSync(backup)) writeFileSync(to, readFileSync(backup))
    else rmSync(to, { force: true })
  }
  clearTrial(statePath, profileName, state.transactionId, state.trialDir)
}

/** Seal a staged trial after the install command succeeded in the clone. */
export function sealTrial(statePath: string): void {
  const state = requireTrial(statePath)
  if (state.phase !== 'staged') {
    throw new Error(`${BIN_NAME}: cannot seal a trial in phase ${state.phase}`)
  }
  writeState(statePath, { ...state, phase: 'sealed' })
}

/** Clear the trial (state, backup, clone) after a successful promotion. */
export function finishTrial(statePath: string, profileName: string): void {
  const state = requireTrial(statePath)
  clearTrial(statePath, profileName, state.transactionId, state.trialDir)
}

/** Fail and clear the trial, leaving the live profile untouched. */
export function failTrial(statePath: string, profileName: string): void {
  const state = readState(statePath)
  if (state === undefined) return
  clearTrial(statePath, profileName, state.transactionId, state.trialDir)
}

function requireTrial(statePath: string): PluginTrialState {
  const state = readState(statePath)
  if (state === undefined) throw new Error(`${BIN_NAME}: plugin trial state is unavailable`)
  return state
}

/**
 * Verify the install actually added a dependency to the trial manifest:
 * at least one dependency key that was absent from the live profile's manifest
 * must be present. Spec forms (file:, git, tarball, alias) resolve to their
 * package names, so a diff against the before-keys is the robust gate.
 * @param trialDir - the trial profile directory.
 * @param beforeDependencyKeys - the live manifest's dependency keys before the install.
 * @returns whether the trial manifest gained a dependency.
 */
export function trialManifestDeclares(trialDir: string, beforeDependencyKeys: readonly string[]): boolean {
  const manifestPath = join(trialDir, 'package.json')
  if (!existsSync(manifestPath)) return false
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies?: Record<string, string> }
    const before = new Set(beforeDependencyKeys)
    return Object.keys(manifest.dependencies ?? {}).some(name => !before.has(name))
  } catch {
    return false
  }
}

/** Hash one file (used by tests and diagnostics). */
export function fileSha256(path: string): string | undefined {
  try {
    return sha256(readFileSync(path))
  } catch {
    return undefined
  }
}
