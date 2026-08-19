/**
 * Headless trial probe: boot one profile like any `dsh` surface, then exit
 * with a verdict — 0 when the host tree mounted, 1 on a boot failure or a
 * deadline (a plugin whose `apply` never settles). Used by `dsh plugin add`
 * trial verification and `dsh plugin bisect`; never mutates profile state.
 * @module @deepseek-ai/dsh/health-check
 */

import { FiberState } from '@deepseek-ai/cordis'
import { runProfile, type RunProfileOptions } from './profile-boot.ts'

/** Deadline for one headless boot; a hung plugin must fail the probe, not freeze it. */
export const HEALTH_CHECK_TIMEOUT_MS = 120_000

/** Options for {@link runHealthCheck}. */
export interface HealthCheckOptions extends RunProfileOptions {}

/**
 * Boot the profile and exit with the health verdict.
 * @param options - the same boot options a normal invocation would receive.
 * @returns never; exits the process (the caller has no further work).
 */
export async function runHealthCheck(options: HealthCheckOptions): Promise<never> {
  const deadline = setTimeout(() => {
    process.stderr.write('dsh: health check timed out; a plugin did not finish mounting\n')
    process.exit(1)
  }, HEALTH_CHECK_TIMEOUT_MS)
  try {
    const { ctx, shutdown } = await runProfile({ ...options, safeModeTracking: false })
    const healthy = ctx.fiber.state === FiberState.ACTIVE && ctx.get('loader') !== undefined
    clearTimeout(deadline)
    await shutdown.shutdown(healthy ? 0 : 1)
    process.exit(healthy ? 0 : 1)
  } catch (cause) {
    clearTimeout(deadline)
    const detail = cause instanceof Error ? cause.message : String(cause)
    process.stderr.write(`dsh: health check failed: ${detail}\n`)
    process.exit(1)
  }
}
