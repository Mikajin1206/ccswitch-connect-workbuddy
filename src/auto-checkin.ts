/**
 * Automatic daily check-in for the desktop gateway (macOS app).
 *
 * WHY HERE. `WorkBuddyUpstreamClient.claimDailyCheckin` is the only credit
 * EARNING path this codebase touches, and until now its only caller lived in
 * the browser-side usage card — meaning credits were left on the table on any
 * day the card was never opened. The gateway process is the one component
 * that is guaranteed to be running (the app spawns it and keeps it alive), so
 * the scheduler lives in the gateway entry, not the shim: it needs neither the
 * request path nor the loopback port, only the credential store and the
 * upstream client.
 *
 * TRAFFIC CONTRACT. The status read (`checkin-activity-status`) and the claim
 * (`daily-checkin`) are the SAME two calls the 「套餐与积分」 page makes; no
 * new endpoint is introduced. Each account costs at most ONE status read per
 * local day: the day marker is persisted, so an account that already checked
 * in (by this scheduler or manually via the card) is skipped without any
 * upstream traffic until the next day. A failed claim is retried on the next
 * tick and never marks the day, so a transient network error cannot silently
 * lose a day of streak.
 *
 * DAY SEMANTICS. The upstream counts check-in days in Asia/Shanghai (its own
 * promo windows are wall-clock windows in that zone), so "today" here is the
 * Shanghai calendar day, not the machine's.
 *
 * STATE. One JSON file beside the credential vault,
 * `{ "accounts": { "<region>/<accountId>": { "lastClaimedDay": ... } } }`,
 * written atomically (tmp + rename). Every read is wrapped: a missing,
 * corrupt or unwritable state file degrades to "check every tick", never to a
 * crash. Credentials never enter the file — only the account id and a date.
 *
 * OPT-OUT. `WORKBUDDY_AUTO_CHECKIN=0` (or `off`/`false`) disables the
 * scheduler entirely, for users who want the gateway to never touch the
 * billing endpoints on its own.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { WorkBuddyCredentialStore } from './auth.ts'
import type { WorkBuddyUpstreamClient, WorkBuddyRegion } from './upstream.ts'

const CHECKIN_TICK_MS = 30 * 60 * 1000
const CHECKIN_START_DELAY_MS = 15 * 1000
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

/** Shanghai calendar day for a timestamp, `YYYY-MM-DD`. */
const shanghaiDay = (timestamp = Date.now()): string =>
  new Date(timestamp + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)

interface CheckinStateEntry {
  lastClaimedDay?: string
  lastCheckedDay?: string
}

interface CheckinState {
  accounts: Record<string, CheckinStateEntry>
}

export interface AutoCheckinRegion {
  region: WorkBuddyRegion
  store: WorkBuddyCredentialStore
}

export interface AutoCheckinOptions {
  client: WorkBuddyUpstreamClient
  regions: ReadonlyArray<AutoCheckinRegion>
  statePath: string
  log: (...values: unknown[]) => void
  tickMs?: number
}

const isDisabled = (): boolean => {
  const flag = process.env['WORKBUDDY_AUTO_CHECKIN']?.trim().toLowerCase()
  return flag === '0' || flag === 'off' || flag === 'false'
}

export function startAutoCheckin(options: AutoCheckinOptions): { stop(): void } {
  if (isDisabled()) {
    options.log('[checkin] disabled via WORKBUDDY_AUTO_CHECKIN')
    return { stop: () => {} }
  }

  const { client, regions, statePath, log } = options
  const tickMs = options.tickMs ?? CHECKIN_TICK_MS
  let state: CheckinState = { accounts: {} }
  let writing: Promise<void> = Promise.resolve()
  let stopped = false

  const load = async (): Promise<void> => {
    try {
      const raw = await readFile(statePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null
        && typeof (parsed as CheckinState).accounts === 'object'
        && (parsed as CheckinState).accounts !== null) {
        state = parsed as CheckinState
      }
    } catch {
      // Missing or corrupt state: start clean. Worst case is one extra status
      // read per account, never a wrong claim.
    }
  }

  const save = (): void => {
    writing = writing.then(async () => {
      try {
        await mkdir(dirname(statePath), { recursive: true, mode: 0o700 })
        const tmp = `${statePath}.${process.pid}.tmp`
        await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
        await rename(tmp, statePath)
      } catch (error) {
        log('[checkin] state save failed:', error instanceof Error ? error.message : error)
      }
    }).catch(() => {})
  }

  const entry = (key: string): CheckinStateEntry => (state.accounts[key] ??= {})

  const runForAccount = async (
    region: WorkBuddyRegion,
    store: WorkBuddyCredentialStore,
    accountId: string,
    label: string,
    today: string,
  ): Promise<void> => {
    const key = `${region}/${accountId}`
    const record = entry(key)
    if (record.lastClaimedDay === today) return

    let credential
    try {
      credential = await store.credentialFor(accountId)
    } catch (error) {
      log(`[checkin] ${label} credential unavailable:`, error instanceof Error ? error.message : error)
      return
    }
    if (credential === undefined) return

    try {
      const status = await client.fetchCheckinStatus(credential)
      if (!status.active) {
        // No activity running today; check again tomorrow, not every tick.
        record.lastCheckedDay = today
        save()
        return
      }
      if (status.todayCheckedIn) {
        // Already done — by the browser card or an earlier run of this very
        // process whose state write failed. Mark the day either way.
        record.lastClaimedDay = today
        save()
        return
      }
      const claim = await client.claimDailyCheckin(credential)
      record.lastClaimedDay = today
      save()
      log(`[checkin] ${label} claimed ${claim.credit} credit (streak ${claim.streakDays} day${claim.streakDays === 1 ? '' : 's'})`)
    } catch (error) {
      // Not marking the day: the next tick retries the claim.
      log(`[checkin] ${label} failed:`, error instanceof Error ? error.message : error)
    }
  }

  const tick = async (): Promise<void> => {
    if (stopped) return
    const today = shanghaiDay()
    for (const { region, store } of regions) {
      const accounts = await store.accounts().catch(() => [])
      for (const [index, account] of accounts.entries()) {
        if (stopped) return
        const key = `${region}/${account.id}`
        // Claimed today → done. Checked today and found no claimable activity
        // → also done until tomorrow. A FAILED claim sets neither marker, so
        // the next tick retries it.
        if (state.accounts[key]?.lastClaimedDay === today) continue
        if (state.accounts[key]?.lastCheckedDay === today) continue
        await runForAccount(region, store, account.id, `${region} account ${index + 1}/${accounts.length}`, today)
      }
    }
  }

  const timer = setInterval(() => void tick(), tickMs)

  void load().then(() => {
    void (setTimeout(() => void tick(), CHECKIN_START_DELAY_MS)).unref()
  })
  timer.unref()

  return {
    stop(): void {
      stopped = true
      clearInterval(timer)
    },
  }
}
