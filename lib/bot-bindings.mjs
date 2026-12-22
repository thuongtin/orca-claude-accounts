// Per-bot token pinning and secure local overlay management.
// Tokens are written only into mode-0600 JSON files inside mode-0700 directories
// under ~/.config/orca-claude-accounts so the Claude exec router can pass them
// via `--settings <file>` without exposing tokens in argv, logs, or UI snapshots.
import { access, chmod, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { dirname, join } from 'node:path'
import { HOME, appConfigDir } from './platform.mjs'

const APP_NAME = 'orca-claude-accounts'
const TOKEN_ENV_KEY = 'CLAUDE_CODE_OAUTH_TOKEN'

// Keep test isolation identical to lib/store.mjs without creating circular imports.
const testRoot = () => process.env.CLAUDE_ACCOUNTS_ROOT || null
const effectiveHome = () => testRoot() || HOME

function resolveConfigDir() {
  if (testRoot()) return join(testRoot(), '.config', APP_NAME)
  return appConfigDir(APP_NAME)
}

export const botsRootDir = () => join(effectiveHome(), '.orca', 'bots')
export const bindingsPath = () => join(resolveConfigDir(), 'bot-bindings.json')
export const botTokensDir = () => join(resolveConfigDir(), 'bot-tokens')
export const runtimeSettingsDir = () => join(resolveConfigDir(), 'runtime-settings')
export const routerBinDir = () => join(effectiveHome(), '.orca', 'claude-router-bin')
export const routerBinPath = () => join(routerBinDir(), 'claude')
export const routerResolverPath = () => join(routerBinDir(), 'router-resolve.mjs')

async function atomicWriteJson(path, value, mode = 0o600) {
  const target = await realpath(path).catch(() => path)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode })
  await chmod(temp, mode)
  await rename(temp, target)
}

async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
}

function normalizeBindings(parsed) {
  const raw = parsed && typeof parsed === 'object' && parsed.bindings && typeof parsed.bindings === 'object'
    ? parsed.bindings
    : {}
  const bindings = {}
  for (const [botId, entry] of Object.entries(raw)) {
    if (!botId || !entry || typeof entry !== 'object') continue
    if (typeof entry.accountId !== 'string' || !entry.accountId.trim()) continue
    bindings[botId] = {
      accountId: entry.accountId.trim(),
      botName: typeof entry.botName === 'string' && entry.botName.trim() ? entry.botName.trim() : botId,
      folder: typeof entry.folder === 'string' && entry.folder.trim() ? entry.folder.trim() : null,
      updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null
    }
  }
  return { version: 1, bindings }
}

/** Discovers local Claude bots from ~/.orca/bots/<folder>/bot.json. */
export async function discoverClaudeBots() {
  const root = botsRootDir()
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const bots = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const botJsonPath = join(root, entry.name, 'bot.json')
    try {
      const parsed = JSON.parse(await readFile(botJsonPath, 'utf8'))
      if (parsed?.agent !== 'claude') continue
      const id = typeof parsed.id === 'string' ? parsed.id.trim() : ''
      if (!id) continue
      const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : entry.name
      bots.push({ id, name, folder: entry.name, agent: 'claude' })
    } catch {
      // Skip folders without valid bot.json metadata.
    }
  }
  return bots.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
}

export async function loadBotBindings() {
  try {
    const parsed = JSON.parse(await readFile(bindingsPath(), 'utf8'))
    return normalizeBindings(parsed)
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, bindings: {} }
    throw error
  }
}

export async function saveBotBindings(data) {
  await atomicWriteJson(bindingsPath(), normalizeBindings(data), 0o600)
}

/** Clears cached merged --settings files so updated or unbound tokens take effect next launch. */
export async function clearRuntimeSettings() {
  const dir = runtimeSettingsDir()
  let files
  try {
    files = await readdir(dir)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  await Promise.all(
    files
      .filter((name) => name.endsWith('.json'))
      .map((name) => rm(join(dir, name), { force: true }))
  )
}

/**
 * Writes mode-0600 token overlay files ONLY for accounts actively pinned to bots,
 * removes stale overlay files, and clears cached merged runtime settings.
 */
export async function syncBotOverlays(storeApi) {
  const [meta, data] = await Promise.all([storeApi.loadMetadata(), loadBotBindings()])
  const tokensDir = botTokensDir()
  const runtimeDir = runtimeSettingsDir()
  await ensurePrivateDir(tokensDir)
  await ensurePrivateDir(runtimeDir)

  const accountIds = new Set(meta.accounts.map((account) => account.id))
  const referenced = new Set()
  for (const entry of Object.values(data.bindings)) {
    if (accountIds.has(entry.accountId)) referenced.add(entry.accountId)
  }

  for (const accountId of referenced) {
    const token = await storeApi.getAccountToken(accountId)
    const target = join(tokensDir, `${accountId}.json`)
    await atomicWriteJson(target, { env: { [TOKEN_ENV_KEY]: token } }, 0o600)
  }

  const existing = await readdir(tokensDir)
  await Promise.all(
    existing
      .filter((name) => name.endsWith('.json') && !referenced.has(name.slice(0, -'.json'.length)))
      .map((name) => rm(join(tokensDir, name), { force: true }))
  )

  await clearRuntimeSettings()
  return { syncedAccounts: referenced.size, boundBots: Object.keys(data.bindings).length }
}

export async function listBotsWithBindings(meta) {
  const [discovered, data] = await Promise.all([discoverClaudeBots(), loadBotBindings()])
  const accountsById = new Map(meta.accounts.map((account) => [account.id, account]))
  const byId = new Map()

  for (const bot of discovered) {
    const binding = data.bindings[bot.id] ?? null
    const account = binding ? accountsById.get(binding.accountId) ?? null : null
    byId.set(bot.id, {
      id: bot.id,
      name: bot.name,
      folder: bot.folder,
      agent: bot.agent,
      accountId: binding?.accountId ?? null,
      accountLabel: account?.label ?? null,
      missing: false,
      accountMissing: Boolean(binding && !account)
    })
  }

  for (const [botId, binding] of Object.entries(data.bindings)) {
    if (byId.has(botId)) continue
    const account = accountsById.get(binding.accountId) ?? null
    byId.set(botId, {
      id: botId,
      name: binding.botName || botId,
      folder: binding.folder ?? null,
      agent: 'claude',
      accountId: binding.accountId,
      accountLabel: account?.label ?? null,
      missing: true,
      accountMissing: !account
    })
  }

  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
}

export function countPinsByAccount(bots) {
  const counts = {}
  for (const bot of bots) {
    if (!bot.accountId) continue
    counts[bot.accountId] = (counts[bot.accountId] ?? 0) + 1
  }
  return counts
}

function isUnbindValue(value) {
  if (value === null || value === undefined) return true
  const normalized = String(value).trim().toLowerCase()
  return normalized === '' || normalized === 'default' || normalized === 'global' || normalized === 'none'
}

function resolveBot(ref, discovered, bindings) {
  const text = String(ref ?? '').trim()
  if (!text) throw new Error('unknown bot ""')
  const byId = discovered.find((bot) => bot.id === text)
  if (byId) return byId
  const byFolder = discovered.find((bot) => bot.folder === text)
  if (byFolder) return byFolder
  const lower = text.toLowerCase()
  const byName = discovered.find((bot) => bot.name.toLowerCase() === lower)
  if (byName) return byName
  if (Object.hasOwn(bindings, text)) {
    const entry = bindings[text]
    return { id: text, name: entry.botName || text, folder: entry.folder ?? null, agent: 'claude' }
  }
  throw new Error(`unknown bot "${text}"`)
}

export async function setBotBinding(botRef, accountRefOrNull, storeApi) {
  const [meta, discovered, data] = await Promise.all([
    storeApi.loadMetadata(),
    discoverClaudeBots(),
    loadBotBindings()
  ])
  const bot = resolveBot(botRef, discovered, data.bindings)

  if (isUnbindValue(accountRefOrNull)) {
    delete data.bindings[bot.id]
    await saveBotBindings(data)
    await syncBotOverlays(storeApi)
    return { bot, account: null }
  }

  const account = storeApi.findAccount(meta, accountRefOrNull)
  data.bindings[bot.id] = {
    accountId: account.id,
    botName: bot.name,
    folder: bot.folder,
    updatedAt: new Date().toISOString()
  }
  await saveBotBindings(data)
  await syncBotOverlays(storeApi)
  return { bot, account }
}

export async function unbindAccountFromAllBots(accountId, storeApi) {
  const data = await loadBotBindings()
  let changed = false
  for (const [botId, entry] of Object.entries(data.bindings)) {
    if (entry.accountId === accountId) {
      delete data.bindings[botId]
      changed = true
    }
  }
  if (changed) await saveBotBindings(data)
  await syncBotOverlays(storeApi)
  return changed
}

/** Reports router wrapper installation health without exposing filesystem paths. */
export async function routerHealth() {
  let installed = false
  let resolverPresent = false
  try {
    await access(routerBinPath(), fsConstants.X_OK)
    installed = true
  } catch {
    installed = false
  }
  try {
    await access(routerResolverPath(), fsConstants.R_OK)
    resolverPresent = true
  } catch {
    resolverPresent = false
  }
  const pathParts = String(process.env.PATH ?? '').split(':').filter(Boolean)
  const routerIdx = pathParts.indexOf(routerBinDir())
  const localBinIdx = pathParts.indexOf(join(effectiveHome(), '.local', 'bin'))
  const pathReady = routerIdx !== -1 && (localBinIdx === -1 || routerIdx < localBinIdx)
  return { installed, resolverPresent, pathReady }
}
