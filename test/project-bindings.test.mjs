import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import {
  botTokensDir,
  listProjectBindings,
  projectBindingsPath,
  setBotBinding,
  setProjectBinding,
  unbindAccountFromAllBots
} from '../lib/bot-bindings.mjs'
import { resolveMergedSettingsPath } from '../lib/router-resolve.mjs'
import { toPanelSnapshot } from '../lib/snapshot.mjs'

const WRAPPER = new URL('../bin/claude-router-wrapper.zsh', import.meta.url).pathname
const RESOLVER = new URL('../lib/router-resolve.mjs', import.meta.url).pathname
const TOKENS = { 'acct-work': 'sk-ant-oat01-TEST-PROJECT-WORK', 'acct-bot': 'sk-ant-oat01-TEST-PROJECT-BOT' }

let root = null

afterEach(async () => {
  delete process.env.CLAUDE_ACCOUNTS_ROOT
  if (root) await rm(root, { recursive: true, force: true })
  root = null
})

const accounts = [
  { id: 'acct-work', label: 'Work' },
  { id: 'acct-bot', label: 'Bot' }
]
const storeApi = {
  loadMetadata: async () => ({ active: null, accounts }),
  findAccount: (meta, ref) => {
    const found = meta.accounts.find((a) => a.id === ref || a.label === ref)
    if (!found) throw new Error(`unknown account "${ref}"`)
    return found
  },
  getAccountToken: async (id) => TOKENS[id]
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8'
  })
  assert.equal(result.status, 0, result.stderr)
}

// A home with one git project (main checkout) plus an unrelated folder.
async function setup() {
  root = realpathSync(await mkdtemp(join(tmpdir(), 'claude-project-pin-test-')))
  process.env.CLAUDE_ACCOUNTS_ROOT = root
  const project = join(root, 'code', 'my-app')
  const other = join(root, 'code', 'other')
  await mkdir(join(project, 'src'), { recursive: true })
  await mkdir(other, { recursive: true })
  git(project, 'init', '-q')
  git(project, 'commit', '-q', '--allow-empty', '-m', 'init')
  return { project, other }
}

const addWorktree = (project, name) => {
  const path = join(root, 'workspaces', name)
  git(project, 'worktree', 'add', '-q', '-b', name, path)
  return path
}

const tokenFor = async (cwd, args = []) => {
  const path = resolveMergedSettingsPath({ cwd, args, homeDir: root })
  return path ? JSON.parse(await readFile(path, 'utf8')).env.CLAUDE_CODE_OAUTH_TOKEN : null
}

test('a project pin covers the checkout, its subfolders and worktrees created later', async () => {
  const { project, other } = await setup()
  const result = await setProjectBinding(join(project, 'src'), 'Work', storeApi)
  assert.equal(result.project.path, project, 'a folder inside a repository pins the repository')

  const later = addWorktree(project, 'later')
  await mkdir(join(later, 'deep'))
  for (const cwd of [project, join(project, 'src'), later, join(later, 'deep')]) {
    assert.equal(await tokenFor(cwd), TOKENS['acct-work'], cwd)
  }
  assert.equal(await tokenFor(other), null)
  assert.equal(await tokenFor(root), null)
})

test('naming a worktree pins the whole project, and unpinning removes the file', async () => {
  const { project } = await setup()
  const worktree = addWorktree(project, 'feature')
  const pinned = await setProjectBinding(worktree, 'Work', storeApi)
  assert.equal(pinned.project.path, project)
  assert.equal(await tokenFor(project), TOKENS['acct-work'])

  await setProjectBinding('my-app', null, storeApi)
  assert.ok(!existsSync(projectBindingsPath()))
  assert.ok(!existsSync(join(botTokensDir(), 'acct-work.json')))
  assert.equal(await tokenFor(worktree), null)
})

test('a subfolder of a submodule or separate-git-dir checkout pins its top folder', async () => {
  const { project, other } = await setup()
  const separate = join(root, 'code', 'separate')
  await mkdir(join(separate, 'src'), { recursive: true })
  await mkdir(join(root, 'gitdirs'))
  git(separate, 'init', '-q', `--separate-git-dir=${join(root, 'gitdirs', 'separate')}`)
  git(project, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', project, 'module')
  await mkdir(join(project, 'module', 'src'))

  assert.equal((await setProjectBinding(join(separate, 'src'), 'Work', storeApi)).project.path, separate)
  assert.equal((await setProjectBinding(join(project, 'module', 'src'), 'Work', storeApi)).project.path, join(project, 'module'))
  assert.equal(await tokenFor(separate), TOKENS['acct-work'])
  assert.equal(await tokenFor(join(project, 'module')), TOKENS['acct-work'])
  assert.equal(await tokenFor(project), null)
  assert.equal(await tokenFor(other), null)
})

test('unbind-project accepts the relative path that bind-project accepted', async () => {
  await setup()
  const cli = new URL('../bin/claude-accounts.mjs', import.meta.url).pathname
  const env = { ...process.env, HOME: root, CLAUDE_ACCOUNTS_SECRET_BACKEND: 'file', CLAUDE_ACCOUNTS_SKIP_CHECK: '1' }
  const run = (args, input) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, input, encoding: 'utf8' })
  assert.equal(run(['add', 'Work'], `sk-ant-oat01-${'a'.repeat(80)}`).status, 0)
  assert.equal(run(['bind-project', 'code/my-app', '1']).status, 0)
  const removed = run(['unbind-project', 'code/my-app'])
  assert.equal(removed.status, 0, removed.stderr)
  assert.ok(!existsSync(projectBindingsPath()))
})

test('a plain folder pin covers what is inside it, including repositories', async () => {
  const { project } = await setup()
  await setProjectBinding(join(root, 'code'), 'Work', storeApi)
  assert.equal(await tokenFor(project), TOKENS['acct-work'])
  assert.equal(await tokenFor(addWorktree(project, 'outside')), TOKENS['acct-work'])
  assert.equal(await tokenFor(join(root, 'workspaces')), null)
})

test('a pinned bot wins over a pinned project; an unpinned bot gets the project pin', async () => {
  const { project } = await setup()
  const botDir = join(root, '.orca', 'bots', 'docs')
  await mkdir(botDir, { recursive: true })
  await writeFile(join(botDir, 'bot.json'), JSON.stringify({ id: 'bot-1', name: 'Docs', agent: 'claude' }))
  await setProjectBinding(project, 'Work', storeApi)
  await setBotBinding('bot-1', 'Bot', storeApi)

  const asBot = ['--add-dir=/x/bot-linked-skills/bot-1']
  assert.equal(await tokenFor(project, asBot), TOKENS['acct-bot'])
  assert.equal(await tokenFor(project, ['--add-dir=/x/bot-linked-skills/bot-2']), TOKENS['acct-work'])
  assert.equal(await tokenFor(botDir), TOKENS['acct-bot'])

  await setBotBinding('bot-1', null, storeApi)
  assert.equal(await tokenFor(project, asBot), TOKENS['acct-work'])
  assert.ok(existsSync(join(botTokensDir(), 'acct-work.json')), 'bot changes keep the project overlay')
})

test('rejects the home folder, relative paths and unknown pins', async () => {
  const { project } = await setup()
  await assert.rejects(() => setProjectBinding(root, 'Work', storeApi), /cannot pin your home folder/)
  await assert.rejects(() => setProjectBinding('/', 'Work', storeApi), /cannot pin your home folder/)
  await assert.rejects(() => setProjectBinding('my-app', 'Work', storeApi), /absolute path/)
  await assert.rejects(() => setProjectBinding(join(root, 'nope'), 'Work', storeApi), /not found/)
  await assert.rejects(() => setProjectBinding(project, null, storeApi), /unknown project pin/)

  git(root, 'init', '-q')
  const inDotfiles = join(root, 'notes')
  await mkdir(inDotfiles)
  assert.equal((await setProjectBinding(inDotfiles, 'Work', storeApi)).project.path, inDotfiles)
})

test('removing an account drops its project pins, and panel snapshots carry no paths', async () => {
  const { project } = await setup()
  await setProjectBinding(project, 'Work', storeApi)
  const projects = await listProjectBindings({ accounts })
  const snapshot = toPanelSnapshot({ accounts: [], projects }, 1)
  assert.equal(snapshot.projects[0].name, 'my-app')
  assert.ok(!JSON.stringify(snapshot).includes(root))

  await unbindAccountFromAllBots('acct-work', {
    ...storeApi,
    loadMetadata: async () => ({ active: null, accounts })
  })
  assert.deepEqual(await listProjectBindings({ accounts }), [])
})

test('the wrapper pins a session started in a project worktree', async () => {
  const { project, other } = await setup()
  await setProjectBinding(project, 'Work', storeApi)
  const worktree = addWorktree(project, 'wrapped')
  const fakeBin = join(root, 'fake-claude')
  await writeFile(fakeBin, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n')
  await chmod(fakeBin, 0o755)
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    CLAUDE_ACCOUNTS_ROOT: root,
    ORCA_CLAUDE_REAL_BIN: fakeBin,
    ORCA_CLAUDE_ROUTER_RESOLVER: RESOLVER
  }
  const run = (cwd) => spawnSync(WRAPPER, ['--model', 'sonnet'], { cwd, env, encoding: 'utf8' }).stdout.trim().split('\n')

  const pinned = run(worktree)
  assert.deepEqual(pinned.slice(0, 3), ['--model', 'sonnet', '--settings'])
  assert.equal(JSON.parse(await readFile(pinned[3], 'utf8')).env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS['acct-work'])
  assert.deepEqual(run(other), ['--model', 'sonnet'])

  const log = await readFile(join(root, '.config', 'orca-claude-accounts', 'router.log'), 'utf8')
  assert.ok(!log.includes('my-app') && !log.includes('sk-ant-'))
  assert.deepEqual(await readdir(botTokensDir()), ['acct-work.json'])
})
