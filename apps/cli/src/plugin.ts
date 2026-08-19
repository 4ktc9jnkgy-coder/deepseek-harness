/**
 * `dsh plugin --profile <name> <args...>` — profile plugin management as a
 * thin pnpm forwarder: initialize the profile on first use, run
 * `pnpm <args...>` in the profile directory, then reconcile the
 * `dsh.profile.bundles` layer list against the installed state (a dependency
 * resolving to a package that declares `dsh.bundle` joins the layer stack; a
 * removed or bundle-less dependency leaves it). Reconciling by installed
 * state, not by dependency diff, means `update` activates a package that
 * gained its `dsh.bundle` declaration in a newer version.
 * @module @deepseek-ai/dsh/plugin
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  DEFAULT_PROFILE_BUNDLES,
  initProfile,
  PROFILE_TEMPLATES,
  readProfileManifest,
  resolveBundleDir,
  resolveProfileDir,
  writeProfileManifest,
  type ProfileManifest,
} from '@deepseek-ai/dsh-app-boot'
import { INSTALL_ANCHOR } from './profile-boot.ts'
import {
  beginPluginTrial,
  createTrialClone,
  failTrial,
  finishTrial,
  promoteTrial,
  rollbackPromote,
  sealTrial,
  trialManifestDeclares,
} from './plugin-trial.ts'
import { enterSafeBoot, exitSafeBoot, readSafeBootState } from './safe-boot.ts'

const NAME = 'dsh'

/** Deadline for one headless trial or bisect boot; a hung plugin must fail, not freeze. */
const TRIAL_BOOT_TIMEOUT_MS = 120_000

/**
 * Inner arguments for the trial/bisect health-check boot. A web-app profile
 * must bind a free port so the trial never collides with a running server;
 * other profiles take no inner arguments.
 * @param profileDir - the profile directory whose composed app decides the flags.
 * @returns inner args for the health-check invocation.
 */
function trialInnerArgs(profileDir: string): string[] {
  const manifest = readProfileManifest(NAME, profileDir)
  if ((manifest.dsh?.profile?.bundles ?? []).includes('@deepseek-ai/dsh-web-app')) return ['--port', '0']
  return []
}

/**
 * Respawn this `dsh` installation as a child process, matching the current
 * launch mode (source via the tsx hook, or the built bin).
 * @param args - arguments after the dsh entry, launcher flags first.
 * @param timeoutMs - kill deadline for the child.
 * @returns the exit status and whether a timeout killed it.
 */
function spawnDsh(args: readonly string[], timeoutMs: number): { status: number | null; killed: boolean } {
  const bin = process.argv[1]
  if (bin === undefined) throw new Error(`${NAME}: cannot respawn dsh without a script path`)
  const nodeArgs = bin.endsWith('.ts') ? ['--import', 'tsx/esm', bin] : [bin]
  const result = spawnSync(process.execPath, [...nodeArgs, ...args], {
    stdio: 'inherit',
    timeout: timeoutMs,
    env: process.env,
  })
  return {
    status: result.status,
    killed: result.signal !== null
      || (result.error !== undefined && 'code' in result.error && result.error.code === 'ETIMEDOUT'),
  }
}

/**
 * Whether a resolved dependency exports a profile patch, i.e. is a bundle.
 * @param packageName - the dependency's package name.
 * @param profileDir - the profile directory (resolution anchor).
 * @returns true when the package manifest declares `dsh.bundle`.
 */
function exportsPatch(packageName: string, profileDir: string): boolean {
  let dir: string
  try {
    dir = resolveBundleDir(NAME, packageName, INSTALL_ANCHOR, profileDir)
  } catch {
    return false // pnpm reported success yet the package is unresolvable — treat as plain
  }
  const manifest = readProfileManifest(NAME, dir)
  return manifest.dsh?.bundle?.patch !== undefined
}

/**
 * Reconcile `dsh.profile.bundles` against the installed state: pnpm has
 * already written the real installed names (so a git/path/tarball/alias spec
 * on the command line reconciles by its true package name) and materialized
 * the packages. A dependency that resolves to a `dsh.bundle`-declaring
 * package joins the layer stack (appended in dependency order); a
 * dependency-listed name that no longer does — removed, or the installed
 * version dropped the declaration — leaves it. In-box bundles from the
 * profile template are not dependencies and are never touched. Warns once
 * per newly-added bundle-less dependency (a plain library is fine; the
 * warning is orientation).
 */
function reconcilePlugins(before: ProfileManifest, profileDir: string): void {
  const after = readProfileManifest(NAME, profileDir)
  const beforeDeps = new Set(Object.keys(before.dependencies ?? {}))
  const dependencies = Object.keys(after.dependencies ?? {})
  const plugins = after.dsh?.profile?.bundles ?? []
  let changed = false
  for (const packageName of dependencies) {
    const isBundle = exportsPatch(packageName, profileDir)
    if (isBundle && !plugins.includes(packageName)) {
      plugins.push(packageName)
      changed = true
    } else if (!isBundle && !beforeDeps.has(packageName)) {
      process.stderr.write(
        `${NAME}: warning: ${packageName} declares no dsh.bundle — installed as a plain dependency, not a profile layer `
        + '(a later update that gains one activates it automatically)\n',
      )
    }
  }
  const dependencySet = new Set(dependencies)
  for (const packageName of [...plugins]) {
    // Only dependency-managed entries are subject to removal; template
    // bundles (dsh-base and friends) are not dependencies.
    const wasDependency = beforeDeps.has(packageName) || dependencySet.has(packageName)
    const stillBundle = dependencySet.has(packageName) && exportsPatch(packageName, profileDir)
    if (wasDependency && !stillBundle) {
      plugins.splice(plugins.indexOf(packageName), 1)
      changed = true
    }
  }
  if (!changed) return
  after.dsh = { ...after.dsh, profile: { ...after.dsh?.profile, bundles: plugins } }
  writeProfileManifest(profileDir, after)
}

/**
 * Rewrite relative filesystem specs against the user's invoking directory.
 * pnpm runs with cwd = the profile directory, so a bare `.` or `../plugin`
 * (or their `file:`/`link:` forms) would silently resolve inside the profile
 * — `add .` from a plugin checkout would self-link the profile. Absolute
 * specs, registry names, and every other pnpm argument pass through
 * untouched.
 * @param argument - one pnpm argument, verbatim from argv.
 * @param cwd - the directory `dsh` was invoked from.
 * @returns the argument with a relative path spec anchored to `cwd`.
 */
function anchorPathSpec(argument: string, cwd: string): string {
  const match = /^(?<prefix>(?:file|link):)?(?<path>\.{1,2}(?:[/\\].*)?)$/.exec(argument)
  if (match?.groups?.path === undefined) return argument
  // A bare path stays bare and a prefixed spec keeps its prefix: pnpm's
  // link-vs-copy semantics differ between `file:` and a plain directory
  // path, and the anchor must not change which one the user asked for.
  const prefix = match.groups.prefix ?? ''
  return `${prefix}${resolve(cwd, match.groups.path)}`
}

/**
 * Run one `dsh plugin` invocation: init if needed, forward to pnpm, reconcile.
 * @param profile - the profile name.
 * @param args - pnpm arguments with relative path specs anchored to the invoking directory.
 * @returns the pnpm exit code.
 */
export function runPlugin(profile: string, args: readonly string[]): number {
  const dir = resolveProfileDir(profile)
  if (!existsSync(join(dir, 'package.json'))) {
    initProfile(dir, PROFILE_TEMPLATES[profile] ?? DEFAULT_PROFILE_BUNDLES)
    process.stderr.write(`${NAME}: initialized profile ${profile} at ${dir}\n`)
  }
  if (args[0] === 'safe-mode') return runSafeModeCommand(profile, args.slice(1))
  if (args[0] === 'bisect') return runPluginBisect(profile, args.slice(1))
  const before = readProfileManifest(NAME, dir)
  if (args[0] === 'add') return runPluginAddWithTrial(profile, dir, before, args)
  // Windows resolves pnpm through its .cmd shim, which spawn() refuses
  // without a shell since the CVE-2024-27980 hardening.
  const result = spawnSync('pnpm', args.map(argument => anchorPathSpec(argument, process.cwd())), {
    cwd: dir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      process.stderr.write(`${NAME}: pnpm not found on PATH — install pnpm to manage profile plugins\n`)
      return 127
    }
    throw result.error
  }
  const exitCode = result.status ?? 1
  if (exitCode === 0) {
    reconcilePlugins(before, dir)
  } else {
    // pnpm's own diagnostics name pnpm-workspace.yaml without saying WHICH
    // one; the profile owns it, and the commonest failure here is pnpm ≥10
    // blocking a git dependency's prepare (build) script until allowlisted.
    process.stderr.write(`${NAME}: pnpm failed in profile directory ${dir}\n`)
    if (args.some(argument => /^git\+|^github:|\.git(?:#|$)/.test(argument))) {
      process.stderr.write(
        `${NAME}: git-hosted plugins build on install via their prepare script, which pnpm blocks until allowed — `
        + `add the exact key pnpm printed above under allowBuilds in ${join(dir, 'pnpm-workspace.yaml')}, then re-run\n`,
      )
    }
  }
  return exitCode
}

/**
 * `dsh plugin --profile <name> add <spec...>` — trial-clone install: the
 * package operation runs against a hard-linked clone, a headless health-check
 * boot verifies the new composition, and only a healthy trial is promoted
 * into the live profile. A failed or hung trial leaves the live profile
 * untouched and reports the verdict.
 * @param profile - the profile name.
 * @param dir - the live profile directory.
 * @param before - the live profile manifest read before any mutation.
 * @param args - pnpm arguments starting with `add`.
 * @returns the exit code.
 */
function runPluginAddWithTrial(
  profile: string,
  dir: string,
  before: ProfileManifest,
  args: readonly string[],
): number {
  const specs = args.slice(1)
  if (specs.length === 0) {
    process.stderr.write(`${NAME}: plugin add requires a package spec\n`)
    return 1
  }
  const trial = beginPluginTrial(profile, specs)
  try {
    createTrialClone(dir, trial.trialDir)
  } catch (cause) {
    failTrial(trial.statePath, profile)
    process.stderr.write(`${NAME}: failed to clone the profile for trial: ${cause instanceof Error ? cause.message : String(cause)}\n`)
    return 1
  }
  process.stderr.write(`${NAME}: installing into trial clone ${trial.trialProfile} (live profile untouched)\n`)
  const install = spawnSync('pnpm', ['add', ...specs.map(argument => anchorPathSpec(argument, process.cwd()))], {
    cwd: trial.trialDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (install.error !== undefined) {
    failTrial(trial.statePath, profile)
    const code = (install.error as NodeJS.ErrnoException).code
    process.stderr.write(code === 'ENOENT'
      ? `${NAME}: pnpm not found on PATH — install pnpm to manage profile plugins\n`
      : `${NAME}: pnpm failed in the trial clone; your profile was not modified\n`)
    return code === 'ENOENT' ? 127 : 1
  }
  if (install.status !== 0) {
    failTrial(trial.statePath, profile)
    process.stderr.write(`${NAME}: install failed in the trial clone; your profile was not modified\n`)
    return install.status ?? 1
  }
  reconcilePlugins(before, trial.trialDir)
  if (!trialManifestDeclares(trial.trialDir, Object.keys(before.dependencies ?? {}))) {
    failTrial(trial.statePath, profile)
    process.stderr.write(`${NAME}: the installed package did not appear in the trial manifest; your profile was not modified\n`)
    return 1
  }
  sealTrial(trial.statePath)
  process.stderr.write(`${NAME}: trial-verifying ${specs.join(' ')} (headless boot)…\n`)
  const verdict = spawnDsh(
    ['--profile', trial.trialProfile, '--health-check', ...trialInnerArgs(dir)],
    TRIAL_BOOT_TIMEOUT_MS,
  )
  if (verdict.killed) {
    failTrial(trial.statePath, profile)
    process.stderr.write(`${NAME}: trial timed out (a plugin did not finish mounting); your profile was not modified\n`)
    return 1
  }
  if (verdict.status !== 0) {
    failTrial(trial.statePath, profile)
    process.stderr.write(
      `${NAME}: trial failed (exit ${String(verdict.status)}); the plugin did not boot on a clone, so it was not installed — your profile was not modified\n`,
    )
    return verdict.status ?? 1
  }
  try {
    promoteTrial(trial.statePath, dir)
  } catch (cause) {
    failTrial(trial.statePath, profile)
    process.stderr.write(`${NAME}: failed to promote the verified trial: ${cause instanceof Error ? cause.message : String(cause)}\n`)
    return 1
  }
  const materialize = spawnSync('pnpm', ['install'], {
    cwd: dir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (materialize.error !== undefined || materialize.status !== 0) {
    rollbackPromote(trial.statePath, profile, dir)
    process.stderr.write(`${NAME}: dependency install in the live profile failed; the profile was restored to its before-install state\n`)
    return materialize.status ?? 1
  }
  reconcilePlugins(before, dir)
  finishTrial(trial.statePath, profile)
  process.stderr.write(`${NAME}: installed ${specs.join(' ')} — verified on a trial clone, then promoted\n`)
  return 0
}

/** `dsh plugin --profile <name> safe-mode on|off|status` — the boot guard. */
function runSafeModeCommand(profile: string, args: readonly string[]): number {
  const verb = args[0] ?? 'status'
  if (verb === 'off') {
    exitSafeBoot(profile)
    process.stderr.write(`${NAME}: safe mode cleared for profile ${profile}; the next boot restores every bundle\n`)
    return 0
  }
  if (verb === 'on') {
    enterSafeBoot(profile)
    process.stderr.write(`${NAME}: safe mode armed for profile ${profile}; the next boot keeps only core bundles\n`)
    return 0
  }
  if (verb === 'status') {
    const state = readSafeBootState(profile)
    process.stdout.write(JSON.stringify({
      profile,
      safeMode: state.safeMode,
      consecutiveFailures: state.consecutiveFailures,
      threshold: 2,
    }, undefined, 2) + '\n')
    return 0
  }
  process.stderr.write(`${NAME}: usage: dsh plugin --profile <name> safe-mode on|off|status\n`)
  return 1
}

/**
 * `dsh plugin --profile <name> bisect` — binary-search the user bundles for
 * the one that breaks the boot, reusing the headless health-check probe.
 * The profile manifest is temporarily modified and restored on every step.
 * @param profile - the profile name.
 * @returns the exit code.
 */
function runPluginBisect(profile: string, _args: readonly string[]): number {
  const dir = resolveProfileDir(profile)
  const manifest = readProfileManifest(NAME, dir)
  const core = new Set(PROFILE_TEMPLATES[profile] ?? DEFAULT_PROFILE_BUNDLES)
  const candidates = (manifest.dsh?.profile?.bundles ?? []).filter(bundle => !core.has(bundle))
  if (candidates.length === 0) {
    process.stderr.write(`${NAME}: no user bundles to bisect\n`)
    return 0
  }
  if (candidates.length === 1) {
    process.stderr.write(`${NAME}: only one user bundle — ${candidates[0]}\n`)
    return 0
  }
  const innerArgs = trialInnerArgs(dir)
  let remaining = [...candidates]
  let step = 0
  const bootWith = (bundles: readonly string[]): number => {
    writeProfileManifest(dir, {
      ...manifest,
      dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: [...core, ...bundles] } },
    })
    try {
      return spawnDsh(['--profile', profile, '--health-check', ...innerArgs], TRIAL_BOOT_TIMEOUT_MS).status ?? 1
    } finally {
      writeProfileManifest(dir, manifest)
    }
  }
  while (remaining.length > 1) {
    step += 1
    const left = remaining.slice(0, Math.ceil(remaining.length / 2))
    const right = remaining.slice(left.length)
    process.stderr.write(`${NAME}: bisect ${step}: probing ${left.length} of ${remaining.length} candidate(s)…\n`)
    remaining = bootWith(left) === 0 ? right : left
  }
  const culprit = remaining[0]
  if (culprit === undefined) return 1
  // Final verification: the lone candidate must actually break the boot alone.
  if (bootWith([culprit]) === 0) {
    process.stderr.write(`${NAME}: no single bundle breaks the boot (the failure needs a combination or is outside the bundles)\n`)
    return 0
  }
  process.stderr.write(`${NAME}: culprit found: ${culprit}\n`)
  process.stderr.write(`${NAME}: remove it with: dsh plugin --profile ${profile} remove ${culprit}\n`)
  return 0
}
