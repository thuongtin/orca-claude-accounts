// What the Orca status bar item shows for a snapshot (see contributes.statusBarItems).
const MAX_LABEL = 24

export const STATUS_BAR_ID = 'account'

export function statusBarFor(snapshot) {
  const pinnedCount = Array.isArray(snapshot.bots)
    ? snapshot.bots.filter((bot) => Boolean(bot.accountId)).length
    : 0
  const pinNote = pinnedCount > 0 ? ` · ${pinnedCount} bot${pinnedCount === 1 ? '' : 's'} pinned` : ''
  const active = snapshot.accounts.find((account) => account.active)
  if (!active) {
    return {
      id: STATUS_BAR_ID,
      text: 'Claude: default login',
      tone: 'neutral',
      tooltip: `No Claude token in use${pinNote}`
    }
  }
  const label = active.label.length > MAX_LABEL ? `${active.label.slice(0, MAX_LABEL - 1)}…` : active.label
  let tone = 'neutral'
  let note = `${active.daysLeft}d left on this token`
  if (active.expiry === 'expired') {
    tone = 'danger'
    note = `token expired ${-active.daysLeft}d ago`
  } else if (active.expiry === 'soon') {
    tone = 'warning'
    note = `token expires in ${active.daysLeft}d`
  } else if (snapshot.drift) {
    tone = 'warning'
    note = snapshot.orcaDrift ? 'Orca sessions are on a different account' : 'settings.json holds a different token'
  }
  return { id: STATUS_BAR_ID, text: `Claude: ${label}`, tone, tooltip: `${active.label} — ${note}${pinNote}` }
}
