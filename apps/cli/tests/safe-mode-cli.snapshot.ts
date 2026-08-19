/**
 * Keyless snapshot of the `dsh plugin safe-mode status` CLI surface: spawns
 * the source bin exactly like production (`node --import tsx/esm`) in an
 * isolated `$DSH_HOME` and records the stable stdout transcript.
 */

import { execa } from 'execa'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const dshSourceBin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))

describe('dsh plugin safe-mode status CLI snapshot', () => {
  it('prints the guard state as stable JSON on a fresh home', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-safe-snapshot-'))
    try {
      const result = await execa(
        process.execPath,
        ['--import', 'tsx/esm', dshSourceBin, 'plugin', '--profile', 'web', 'safe-mode', 'status'],
        { env: { ...process.env, DSH_HOME: home }, reject: false },
      )
      expect(result.exitCode).toBe(0)
      await expect(result.stdout).toMatchFileSnapshot('./__snapshots__/safe-mode-status.stdout.txt')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
