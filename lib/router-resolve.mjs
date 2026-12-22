// Resolves whether a Claude CLI invocation belongs to a pinned Orca bot or a
// pinned project folder (the bot pin wins) and, if so, returns a mode-0600 --settings JSON file combining any caller-supplied
// --settings flags with the pinned account's CLAUDE_CODE_OAUTH_TOKEN.
// Never prints or logs token values.
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const APP_NAME = 'orca-claude-accounts'
const MAX_LOG_BYTES = 256 * 1024

export const BYPASS_FIRST_ARGS = new Set([
  '--version',
  '-v',
  '--help',
  '-h',
  'update',
  'upgrade',
  'setup-token',
  'auth',
  'login',
  'logout',
  'doctor',
  'install',
  'mcp',
  'plugin',
  'config',
  'migrate-installer'
])

export function shouldBypassInvocation(args) {
  return Array.isArray(args) && args.length > 0 && BYPASS_FIRST_ARGS.has(args[0])
}

function appendRouterLog(configDir, line) {
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    const logPath = join(configDir, 'router.log')
    let truncate = false
    try {
      truncate = statSync(logPath).size > MAX_LOG_BYTES
    } catch {
      truncate = false
    }
    const entry = `${new Date().toISOString()} ${line}\n`
    if (truncate) {
      writeFileSync(logPath, entry, { mode: 0o600 })
    } else {
      appendFileSync(logPath, entry, { mode: 0o600 })
    }
    chmodSync(logPath, 0o600)
  } catch {
    // Logging must never break launching Claude.
  }
}

function botIdFromLinkedSkillsPath(rawPath) {
  if (typeof rawPath !== 'string') return null
  const match = rawPath.match(/(?:^|[\\/])bot-linked-skills[\\/]([^\\/]+)(?:[\\/]|$)/)
  return match && match[1] ? match[1] : null
}

/** Extracts Orca bot id from `--add-dir=.../bot-linked-skills/<botId>` or two-arg form. */
export function extractBotIdFromArgs(args) {
  if (!Array.isArray(args)) return null
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (arg.startsWith('--add-dir=')) {
      const botId = botIdFromLinkedSkillsPath(arg.slice('--add-dir='.length))
      if (botId) return botId
    } else if (arg === '--add-dir' && i + 1 < args.length) {
      const botId = botIdFromLinkedSkillsPath(args[++i])
      if (botId) return botId
    }
  }
  return null
}

/** Extracts Orca bot id when cwd is inside `~/.orca/bots/<folder>`. */
export function extractBotIdFromCwd(cwd, homeDir, bindings = {}) {
  if (!cwd || !homeDir) return null
  const botsBase = resolve(homeDir, '.orca', 'bots')
  const normalizedCwd = resolve(cwd)
  const prefix = botsBase.endsWith('/') ? botsBase : `${botsBase}/`
  if (!normalizedCwd.startsWith(prefix)) return null
  const rest = normalizedCwd.slice(prefix.length)
  const folder = rest.split('/')[0]
  if (!folder) return null

  try {
    const botJson = JSON.parse(readFileSync(join(botsBase, folder, 'bot.json'), 'utf8'))
    if (typeof botJson?.id === 'string' && botJson.id.trim()) return botJson.id.trim()
  } catch {
    // Fallback to matching folder recorded in bot-bindings.json.
  }

  for (const [botId, entry] of Object.entries(bindings)) {
    if (entry?.folder === folder) return botId
  }
  return null
}

export function canonicalPath(path) {
  try {
    // The native variant returns the on-disk letter case (macOS volumes ignore case).
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

/**
 * The git directory shared by a checkout and all of its worktrees, read from
 * `<folder>/.git` only. Null when the folder is not the top of a checkout.
 */
export function gitCommonDir(folder) {
  const dotGit = join(folder, '.git')
  try {
    if (statSync(dotGit).isDirectory()) return canonicalPath(dotGit)
    const match = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)
    if (!match) return null
    const gitDir = resolve(folder, match[1])
    let common = null
    try {
      common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
    } catch {
      // A submodule or separate git dir has no `commondir`: it stands alone.
    }
    return canonicalPath(common ? resolve(gitDir, common) : gitDir)
  } catch {
    return null
  }
}

/** The nearest checkout that contains `path` as { top, common }, or null. */
export function findCheckout(path) {
  for (let dir = path; ; dir = dirname(dir)) {
    const common = gitCommonDir(dir)
    if (common) return { top: dir, common }
    if (dirname(dir) === dir) return null
  }
}

export function isInside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)
}

/**
 * The pinned folder a session in `cwd` belongs to, or null. In order: the same
 * git repository (main checkout or any worktree), a pinned folder that contains
 * `cwd`, a pinned folder that contains the main checkout of `cwd`'s worktree.
 */
export function matchProjectFolder(cwd, folders) {
  if (!cwd || !folders.length) return null
  const here = canonicalPath(cwd)
  const common = findCheckout(here)?.common ?? null
  if (common) {
    const same = folders.find((folder) => gitCommonDir(folder) === common)
    if (same) return same
  }
  const deepest = (path) =>
    folders.filter((folder) => isInside(path, canonicalPath(folder))).sort((a, b) => b.length - a.length)[0] ?? null
  return deepest(here) ?? (common && basename(common) === '.git' ? deepest(dirname(common)) : null)
}

function readPins(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed.bindings === 'object' && parsed.bindings ? parsed.bindings : {}
  } catch {
    return {}
  }
}

function parseSettingsValue(raw, cwd) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const text = trimmed.startsWith('{')
    ? trimmed
    : readFileSync(trimmed.startsWith('/') ? trimmed : resolve(cwd || process.cwd(), trimmed), 'utf8')
  const parsed = JSON.parse(text)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
}

/** Reads and merges any `--settings <val>` / `--settings=<val>` flags before `--`. */
export function extractSettingsArg(args, cwd) {
  const values = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (arg === '--settings' && i + 1 < args.length) {
      values.push(args[++i])
    } else if (arg.startsWith('--settings=')) {
      values.push(arg.slice('--settings='.length))
    }
  }
  if (!values.length) return { present: false, settings: null }

  const merged = {}
  const mergedEnv = {}
  let hasEnv = false
  for (const raw of values) {
    const parsed = parseSettingsValue(raw, cwd)
    if (!parsed) return { present: true, settings: null, invalid: true }
    const { env, ...rest } = parsed
    Object.assign(merged, rest)
    if (env && typeof env === 'object' && !Array.isArray(env)) {
      Object.assign(mergedEnv, env)
      hasEnv = true
    }
  }
  if (hasEnv) merged.env = mergedEnv
  return { present: true, settings: merged, invalid: false }
}

function atomicWriteJsonSync(targetPath, value, mode = 0o600) {
  const dir = dirname(targetPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const temp = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode })
  chmodSync(temp, mode)
  renameSync(temp, targetPath)
}

/**
 * Returns the path to a mode-0600 settings JSON file to inject via `--settings`,
 * or null when the invocation should pass through to the real Claude CLI unchanged.
 */
export function resolveMergedSettingsPath({ cwd, args, homeDir, configDir }) {
  if (shouldBypassInvocation(args)) return null

  const rootHome = homeDir || process.env.CLAUDE_ACCOUNTS_ROOT || process.env.HOME || homedir()
  const cfgDir = configDir || join(rootHome, '.config', APP_NAME)
  const bindings = readPins(join(cfgDir, 'bot-bindings.json'))
  const projects = readPins(join(cfgDir, 'project-bindings.json'))

  const botId = extractBotIdFromArgs(args) ?? extractBotIdFromCwd(cwd, rootHome, bindings)
  let binding = botId && Object.hasOwn(bindings, botId) ? bindings[botId] : null
  let subject = `bot=${botId}`
  let cacheKey = botId
  if (!binding) {
    const folder = matchProjectFolder(cwd, Object.keys(projects))
    if (!folder) return null
    binding = projects[folder]
    // Neither the log nor the cache file name carries the folder path.
    cacheKey = `project-${createHash('sha256').update(folder).digest('hex').slice(0, 12)}`
    subject = cacheKey.replace('-', '=')
  }

  const accountId = typeof binding?.accountId === 'string' ? binding.accountId.trim() : ''
  if (!accountId) return null

  const tokenOverlayPath = join(cfgDir, 'bot-tokens', `${accountId}.json`)
  let tokenOverlay
  let tokenMtimeMs
  try {
    tokenMtimeMs = statSync(tokenOverlayPath).mtimeMs
    tokenOverlay = JSON.parse(readFileSync(tokenOverlayPath, 'utf8'))
  } catch {
    appendRouterLog(cfgDir, `warning missing-overlay ${subject} account=${accountId}`)
    return null
  }

  const overlayEnv = tokenOverlay?.env && typeof tokenOverlay.env === 'object' ? tokenOverlay.env : null
  if (!overlayEnv || typeof overlayEnv.CLAUDE_CODE_OAUTH_TOKEN !== 'string' || !overlayEnv.CLAUDE_CODE_OAUTH_TOKEN) {
    appendRouterLog(cfgDir, `warning invalid-overlay ${subject} account=${accountId}`)
    return null
  }

  let extracted
  try {
    extracted = extractSettingsArg(args, cwd)
  } catch {
    appendRouterLog(cfgDir, `warning invalid-settings-arg ${subject} account=${accountId}`)
    return null
  }

  if (!extracted.present) {
    appendRouterLog(cfgDir, `pinned ${subject} account=${accountId} merged=false`)
    return tokenOverlayPath
  }
  if (extracted.invalid || !extracted.settings) {
    appendRouterLog(cfgDir, `warning unparseable-settings-arg ${subject} account=${accountId}`)
    return null
  }

  const merged = {
    ...extracted.settings,
    env: {
      ...(extracted.settings.env ?? {}),
      ...overlayEnv
    }
  }
  const digest = createHash('sha256')
    .update(`${cacheKey}\0${accountId}\0${JSON.stringify(extracted.settings)}\0${tokenMtimeMs}`)
    .digest('hex')
    .slice(0, 16)
  const runtimeDir = join(cfgDir, 'runtime-settings')
  const mergedPath = join(runtimeDir, `${cacheKey}-${digest}.json`)
  if (!existsSync(mergedPath)) {
    atomicWriteJsonSync(mergedPath, merged, 0o600)
  }
  appendRouterLog(cfgDir, `pinned ${subject} account=${accountId} merged=true`)
  return mergedPath
}

function parseCliArgs(argv) {
  let cwd = process.cwd()
  let idx = 0
  while (idx < argv.length) {
    const arg = argv[idx]
    if (arg === '--') {
      return { cwd, args: argv.slice(idx + 1) }
    }
    if (arg === '--cwd' && idx + 1 < argv.length) {
      cwd = argv[++idx]
    }
    idx++
  }
  return { cwd, args: [] }
}

const isEntrypoint = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isEntrypoint) {
  try {
    const { cwd, args } = parseCliArgs(process.argv.slice(2))
    const resolvedPath = resolveMergedSettingsPath({ cwd, args })
    if (resolvedPath) {
      process.stdout.write(`${resolvedPath}\n`)
    }
  } catch {
    // Fail-safe passthrough: never prevent launching Claude.
  }
}
