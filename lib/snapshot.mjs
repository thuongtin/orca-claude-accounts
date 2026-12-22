// Turns the store's status() into what the sidebar panel may see: labels, dates,
// expiry and usage. Never a token, an email or an organization id.
import { EXPIRY_WARNING_DAYS } from './store.mjs'

function expiryOf(daysLeft) {
  if (daysLeft < 0) return 'expired'
  return daysLeft <= EXPIRY_WARNING_DAYS ? 'soon' : 'ok'
}

// Every snapshot carries a number that only grows, so a panel can drop a reply or
// push that arrives after a newer one. It starts at the clock so that it also
// grows across worker restarts.
let lastSeq = 0

function nextSeq() {
  lastSeq = Math.max(lastSeq + 1, Date.now())
  return lastSeq
}

export function toPanelSnapshot(status, seq) {
  const bots = Array.isArray(status.bots)
    ? status.bots.map((bot) => ({
        id: bot.id,
        name: bot.name,
        accountId: bot.accountId ?? null,
        accountLabel: bot.accountLabel ?? null
      }))
    : []
  // Paths stay on this computer: a panel on a remote client gets folder names only.
  const projects = Array.isArray(status.projects)
    ? status.projects.map((project) => ({
        id: project.id,
        name: project.name,
        parent: project.parent,
        accountId: project.accountId,
        accountLabel: project.accountLabel ?? null,
        missing: Boolean(project.missing)
      }))
    : []
  const router = status.router
    ? {
        installed: Boolean(status.router.installed),
        ready: Boolean(status.router.installed && status.router.resolverPresent)
      }
    : null
  return {
    seq,
    generatedAt: new Date().toISOString(),
    drift: Boolean(status.drift),
    orcaDrift: Number(status.orcaDrift ?? 0),
    orcaProfiles: Number(status.orcaProfiles ?? 0),
    bots,
    projects,
    router,
    accounts: status.accounts.map((account) => ({
      // The id is stable across removals; a slot number is not.
      id: account.id,
      slot: account.slot,
      label: account.label,
      active: Boolean(account.active),
      tokenUpdatedAt: account.tokenUpdatedAt,
      daysLeft: account.daysLeft,
      expiry: expiryOf(account.daysLeft),
      checkState: account.lastCheck?.state ?? null,
      pinnedCount: Number(status.pinnedCounts?.[account.id] ?? account.pinnedCount ?? 0),
      pinnedProjectCount: Number(account.pinnedProjectCount ?? 0),
      usage: account.usage?.ok
        ? {
            at: account.usage.at,
            fiveHour: account.usage.fiveHour ?? null,
            sevenDay: account.usage.sevenDay ?? null,
            status: account.usage.status ?? null
          }
        : null
    }))
  }
}

export async function readSnapshot(store) {
  // Numbered before the read starts: a read that starts later gets a higher number.
  const seq = nextSeq()
  return toPanelSnapshot(await store.status(), seq)
}
