/**
 * Trial-clone install state machine: staging, cloning (copy top-level,
 * hard-link the rest), sealing, promotion with rollback, and failure cleanup.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  beginPluginTrial,
  createTrialClone,
  failTrial,
  finishTrial,
  pluginTrialStatePath,
  promoteTrial,
  rollbackPromote,
  sealTrial,
  trialManifestDeclares,
} from '../src/plugin-trial.ts'

let home: string
let profileDir: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-trial-test-'))
  process.env.DSH_HOME = home
  profileDir = join(home, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'web-profile', dependencies: {} }))
  writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '# user layer\n')
  writeFileSync(join(profileDir, 'node_modules', 'shared.txt'), 'shared\n')
})

afterEach(() => {
  delete process.env.DSH_HOME
  rmSync(home, { recursive: true, force: true })
})

describe('plugin trial state machine', () => {
  it('stages a trial, clones with top-level copy and nested hard links', () => {
    const trial = beginPluginTrial('web', ['some-plugin@1.0.0'])
    expect(trial.trialProfile).toBe(`web.trial-${trial.transactionId}`)
    expect(readFileSync(pluginTrialStatePath('web'), 'utf8')).toContain('"phase": "staged"')
    createTrialClone(profileDir, trial.trialDir)

    // Top-level files are copied: writing the trial must not touch the live profile.
    writeFileSync(join(trial.trialDir, 'package.json'), JSON.stringify({ name: 'trial', dependencies: { 'some-plugin': '1.0.0' } }))
    expect(readFileSync(join(profileDir, 'package.json'), 'utf8')).toContain('web-profile')
    // Nested files are hard-linked: same inode.
    const liveStat = statSync(join(profileDir, 'node_modules', 'shared.txt'))
    const trialStat = statSync(join(trial.trialDir, 'node_modules', 'shared.txt'))
    expect(trialStat.ino).toBe(liveStat.ino)
  })

  it('promotes a sealed trial into the live profile and finishes cleanly', () => {
    const trial = beginPluginTrial('web', ['some-plugin@1.0.0'])
    createTrialClone(profileDir, trial.trialDir)
    writeFileSync(join(trial.trialDir, 'package.json'), JSON.stringify({
      name: 'web-profile',
      dependencies: { 'some-plugin': '1.0.0' },
    }))
    writeFileSync(join(trial.trialDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')

    expect(trialManifestDeclares(trial.trialDir, [])).toBe(true)
    expect(trialManifestDeclares(trial.trialDir, ['some-plugin'])).toBe(false)
    sealTrial(trial.statePath)
    promoteTrial(trial.statePath, profileDir)
    expect(readFileSync(join(profileDir, 'package.json'), 'utf8')).toContain('some-plugin')
    finishTrial(trial.statePath, 'web')
    expect(existsSync(pluginTrialStatePath('web'))).toBe(false)
    expect(existsSync(trial.trialDir)).toBe(false)
  })

  it('rolls a failed promotion back to the before-install images', () => {
    const trial = beginPluginTrial('web', ['some-plugin@1.0.0'])
    createTrialClone(profileDir, trial.trialDir)
    writeFileSync(join(trial.trialDir, 'package.json'), JSON.stringify({
      name: 'web-profile',
      dependencies: { 'some-plugin': '1.0.0' },
    }))
    sealTrial(trial.statePath)
    promoteTrial(trial.statePath, profileDir)
    // Simulate a failed pnpm install in the live profile: roll back.
    rollbackPromote(trial.statePath, 'web', profileDir)
    expect(readFileSync(join(profileDir, 'package.json'), 'utf8')).toContain('web-profile')
    expect(readFileSync(join(profileDir, 'package.json'), 'utf8')).not.toContain('some-plugin')
    expect(existsSync(pluginTrialStatePath('web'))).toBe(false)
  })

  it('fails a trial leaving the live profile untouched and clears state', () => {
    const trial = beginPluginTrial('web', ['bad-plugin@1.0.0'])
    createTrialClone(profileDir, trial.trialDir)
    const liveBefore = readFileSync(join(profileDir, 'package.json'), 'utf8')
    failTrial(trial.statePath, 'web')
    expect(readFileSync(join(profileDir, 'package.json'), 'utf8')).toBe(liveBefore)
    expect(existsSync(pluginTrialStatePath('web'))).toBe(false)
    expect(existsSync(trial.trialDir)).toBe(false)
  })

  it('discards a stale staged trial on the next begin', () => {
    const trial = beginPluginTrial('web', ['stale@1.0.0'])
    createTrialClone(profileDir, trial.trialDir)
    // Simulate a crash between steps: no seal, no fail.
    beginPluginTrial('web', ['fresh@1.0.0'])
    expect(existsSync(trial.trialDir)).toBe(false)
    expect(existsSync(pluginTrialStatePath('web'))).toBe(true)
  })
})
