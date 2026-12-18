// The bridge to the map's page: an artifact whose database the page and this
// mod share. The mod owns the map (.mentis/ is the truth): it mirrors it into
// the database, and runs the actions the page queues under actions/.
// The page alone writes positions (x, y), which the mirror never touches.
import type { EngineInterface } from 'claude-code'

import type { PageInfo } from '../types'
import {
  acceptSuggestion,
  addPoint,
  closePoint,
  deletePoint,
  discussInMain,
  dropSuggestion,
  forkPoint,
  gotoFork,
  linkFork,
  mergePoints,
  movePoint,
  openPoint,
  renamePoint,
  reopenPoint,
  setTopic,
  suggest,
  toggleDone,
} from './actions'
import { claimOwner, getBusy, getMap, getSummaries, loadAll, readPage, refreshMap, setPageUrl, takeNotes, writePage } from './store'

type $ = EngineInterface
type Doc = { id: string; version: number; data: Record<string, unknown> }
type Op = { op: 'set' | 'merge' | 'delete'; path: string; data?: Record<string, unknown>; ifVersion?: number }

const RULES = { db: { rules: [{ path: '', read: 'view', write: 'owner' }] } }

// ---- tool calls ----------------------------------------------------------------

// The pace: every second while the page is open, every 10 seconds otherwise,
// and slow for a minute after the server says we ask too often.
const FAST = 1000
const SLOW = 10000
let viewerAt = -Infinity
let viewerVersion: number | undefined
let lastWork = -Infinity
let slowUntil = -Infinity
const TOO_OFTEN = /rate.?limit|too many|429|throttl/i

async function call($: $, tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = (await $.tool.call({ tool, ...args } as never)) as { text?: string; isError?: boolean; deny?: string }
  if (r.deny) return { text: r.deny, isError: true }
  if (r.isError && TOO_OFTEN.test(r.text ?? '')) slowUntil = (await $.clock.now()) + 60000

  return { text: r.text ?? '', isError: r.isError === true }
}

/** The documents a db_list answered: one JSON object per line inside its tag. */
export function parseDocs(text: string): Doc[] {
  const out: Doc[] = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    try {
      const v = JSON.parse(t) as { id?: unknown; version?: unknown; data?: unknown }
      if (typeof v.id === 'string' && (typeof v.version === 'number' || typeof v.version === 'string')) {
        out.push({ id: v.id, version: v.version as number, data: (v.data ?? {}) as Record<string, unknown> })
      }
    } catch {
      // not a document line
    }
  }

  return out
}

/** The first JSON object of a tool's answer that holds `key`. */
function firstJson(text: string, key: string): Record<string, unknown> | undefined {
  for (const line of text.split('\n')) {
    const at = line.indexOf('{')
    if (at === -1) continue
    try {
      const v = JSON.parse(line.slice(at)) as Record<string, unknown>
      if (key in v) return v
    } catch {
      // not JSON
    }
  }

  return undefined
}

async function list($: $, slug: string, collection: string): Promise<Doc[] | undefined> {
  const r = await call($, 'mcp__claude-artifacts__db_list', { slug, collection, limit: 1000 })

  return r.isError ? undefined : parseDocs(r.text)
}

async function write($: $, slug: string, ops: Op[]): Promise<boolean> {
  for (let i = 0; i < ops.length; i += 40) {
    if (i > 0) await $.clock.sleep(2000)
    const r = await call($, 'mcp__claude-artifacts__db_write', { slug, ops: ops.slice(i, i + 40) })
    if (r.isError) return false
  }

  return true
}

function hashOf(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)

  return (h >>> 0).toString(36)
}

// ---- the page ------------------------------------------------------------------

/** Creates the map's page once per project, and brings it up to date when the mod's page changed. */
export async function ensurePage($: $, topic: string): Promise<PageInfo | string> {
  const html = await $.fs.read(`${$.plugin.root}/page/index.html`)
  const hash = hashOf(html)
  const known = await readPage($)
  if (known) await setPageUrl($, known.url)
  if (known && known.hash === hash) return known

  if (known) {
    const got = firstJson((await call($, 'mcp__claude-artifacts__get_artifact', { slug: known.slug })).text, 'version')
    const base = typeof got?.version === 'string' ? got.version : undefined
    if (base) {
      const r = await call($, 'mcp__claude-artifacts__publish_version', { slug: known.slug, base_version: base, content: html })
      if (!r.isError) {
        const info = { ...known, hash }
        await writePage($, info)

        return info
      }
    }

    return known
  }

  const made = await call($, 'mcp__claude-artifacts__publish_version', {
    title: `Map · ${topic}`.slice(0, 80),
    icon: 'map',
    content: html,
  })
  const j = firstJson(made.text, 'slug')
  const slug = typeof j?.slug === 'string' ? j.slug : undefined
  const version = typeof j?.version === 'string' ? j.version : undefined
  const url = typeof j?.url === 'string' ? j.url : undefined
  if (made.isError || !slug || !version || !url) return `page not created: ${made.text.slice(0, 200)}`

  const declared = await call($, 'mcp__claude-artifacts__declare_capabilities', {
    slug,
    base_version: version,
    capabilities: RULES,
  })
  if (declared.isError) return `database not turned on: ${declared.text.slice(0, 200)}`

  const info = { slug, url, hash }
  await writePage($, info)
  await setPageUrl($, url)

  return info
}

// ---- mirror: .mentis/ → the page's database --------------------------------------

let lastOut = ''
let lastBeat = 0

export function resetMirror(): void {
  lastOut = ''
}

async function mirror($: $, slug: string): Promise<void> {
  const map = await getMap($)
  if (!map) return
  const busy = await getBusy($)
  const summaries = await getSummaries($)
  const snapshot = JSON.stringify({ map, busy, summaries, settled })
  if (snapshot === lastOut) return

  const [points, metas, sugs] = await Promise.all([list($, slug, 'points'), list($, slug, 'meta'), list($, slug, 'suggestions')])
  if (!points || !metas || !sugs) return

  const ops: Op[] = []
  const meta = metas.find(d => d.id === 'map')
  const metaData = { topic: map.topic, seeding: !!map.seeding, current: map.current ?? '', settled: settled.join(' ') }
  if (!meta || (Object.keys(metaData) as (keyof typeof metaData)[]).some(k => meta.data[k] !== metaData[k])) {
    ops.push({ op: 'merge', path: 'meta/map', data: metaData, ...(meta ? { ifVersion: meta.version } : {}) })
  }

  const have = new Map(points.map(d => [d.id, d]))
  for (const p of map.points) {
    const data = {
      id: p.id,
      parent: p.parent,
      num: p.num,
      title: p.title,
      done: p.done,
      closed: p.closed,
      busy: !!busy[p.id],
      summary: summaries[p.id] ?? '',
      forked: !!p.forkSession,
    }
    const was = have.get(p.id)
    have.delete(p.id)
    const same = was && (Object.keys(data) as (keyof typeof data)[]).every(k => was.data[k] === data[k])
    if (!same) ops.push({ op: 'merge', path: `points/${p.id}`, data, ...(was ? { ifVersion: was.version } : {}) })
  }
  for (const gone of have.values()) ops.push({ op: 'delete', path: `points/${gone.id}`, ifVersion: gone.version })

  const sugHave = new Map(sugs.map(d => [d.id, d]))
  for (const s of map.suggestions) {
    if (sugHave.delete(s.id)) continue
    ops.push({ op: 'set', path: `suggestions/${s.id}`, data: { title: s.title, parent: s.parent } })
  }
  for (const gone of sugHave.values()) ops.push({ op: 'delete', path: `suggestions/${gone.id}`, ifVersion: gone.version })

  if (ops.length === 0 || (await write($, slug, ops))) lastOut = snapshot
}

// ---- actions: the page's queue → the session -------------------------------------

const str = (v: unknown) => (typeof v === 'string' ? v : '')

export async function perform($: $, a: Record<string, unknown>): Promise<void> {
  const id = str(a.id)
  switch (str(a.kind)) {
    case 'discuss':
      return discussInMain($, id)
    case 'chat':
      return openPoint($, id)
    case 'fork':
      return forkPoint($, id)
    case 'goto':
      return gotoFork($, id)
    case 'toggle':
      return toggleDone($, id)
    case 'close':
      return closePoint($, id, str(a.talk) || undefined)
    case 'reopen':
      return reopenPoint($, id)
    case 'add':
      return addPoint($, str(a.title), str(a.parent))
    case 'rename':
      return renamePoint($, id, str(a.title))
    case 'topic':
      return setTopic($, str(a.title))
    case 'delete':
      return deletePoint($, id)
    case 'move':
      if (!(await movePoint($, id, str(a.parent), str(a.before)))) $.ui.toast('mentis: a point cannot move under one of its own sub-points.')
      return
    case 'merge':
      if (!(await mergePoints($, id, str(a.into)))) $.ui.toast('mentis: a point cannot merge into one of its own sub-points.')
      return
    case 'accept':
      return acceptSuggestion($, str(a.sid))
    case 'drop':
      return dropSuggestion($, str(a.sid))
    default:
  }
}

async function drain($: $, slug: string): Promise<void> {
  const queued = await list($, slug, 'actions')
  if (!queued) return
  // The open page bumps actions/_viewer now and then: while it does, the pace is fast.
  const viewer = queued.find(d => d.id === VIEWER)
  if (viewer && viewer.version !== viewerVersion) {
    viewerVersion = viewer.version
    viewerAt = await $.clock.now()
  }
  const todo = queued.filter(d => d.id !== VIEWER)
  if (!todo.length) return
  todo.sort((x, y) => Number(x.data.at ?? 0) - Number(y.data.at ?? 0))
  // Taken off the queue first, so an action that fails is not run again and again.
  await write($, slug, todo.map(d => ({ op: 'delete', path: `actions/${d.id}`, ifVersion: d.version })))
  for (const d of todo) {
    try {
      await perform($, d.data)
      settled.push(d.id)
    } catch {
      settled.push(`!${d.id}`)
      $.ui.toast(`mentis: action "${str(d.data.kind)}" failed`)
    }
  }
  // The page shows each action at once; these ids tell it which ones the map now holds.
  settled = settled.slice(-40)
}

const VIEWER = '_viewer'
/** The last actions run, "!id" for one that failed: the page drops its own preview of them. */
let settled: string[] = []

/** Tells the page the session is there, every 30 seconds. */
async function beat($: $, slug: string): Promise<void> {
  const now = Date.now()
  if (now - lastBeat < 30000) return
  const metas = await list($, slug, 'meta')
  if (!metas) return
  const was = metas.find(d => d.id === 'bridge')
  if (await write($, slug, [{ op: 'merge', path: 'meta/bridge', data: { at: now }, ...(was ? { ifVersion: was.version } : {}) }])) {
    lastBeat = now
  }
}

let isRunning = false
let isOwner = false

/** True while this session owns the map: the one that runs the bridge and writes .mentis/. */
export function ownsMap(): boolean {
  return isOwner
}

/** What other sessions on this map (a forked point chat) left in the inbox. */
async function applyNotes($: $): Promise<void> {
  for (const n of await takeNotes($)) {
    if (n.kind === 'link') await linkFork($, n.id, n.sessionId)
    else if (n.kind === 'action') await perform($, n.action)
    else await suggest($, [{ id: `${Date.now()}`, title: n.title, parent: n.parent, why: n.why }])
  }
}

/** One round: run what the page queued, mirror what changed, say we are here. */
export async function tick($: $): Promise<void> {
  if (isRunning) return
  const now = await $.clock.now()
  const isFast = now - viewerAt < 60000 && now >= slowUntil
  if (now - lastWork < (isFast ? FAST : SLOW) - 50) return
  lastWork = now
  isRunning = true
  try {
    const page = await readPage($)
    if (!page) return
    const wasOwner = isOwner
    isOwner = await claimOwner($)
    // A forked chat: follow the map, so its band shows the point as it is.
    if (!isOwner) return await refreshMap($)
    // Taking the map over from another session: what it wrote is on disk.
    if (!wasOwner) await loadAll($)
    await applyNotes($)
    await drain($, page.slug)
    await mirror($, page.slug)
    await beat($, page.slug)
  } catch {
    // the next round tries again
  } finally {
    isRunning = false
  }
}

let isTicking = false

export function startBridge($: $): void {
  if (isTicking) return
  isTicking = true
  $.clock.every(FAST, () => void tick($))
}
