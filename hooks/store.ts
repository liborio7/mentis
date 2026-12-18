// Data: the map, each point's history and summary, as files under .mentis/
// in the project, mirrored in $.state atoms so the panes redraw on a write.
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { EngineId, MapData, Msg, PageInfo, Point } from '../types'

type $ = EngineInterface

/** .mentis/ under the session's project root, absolute. */
async function dir($: $): Promise<string> {
  return `${await $.session.root()}/.mentis`
}

async function mapFile($: $): Promise<string> {
  return `${await dir($)}/points.json`
}

async function historyFile($: $, num: string): Promise<string> {
  return `${await dir($)}/history/${num}.json`
}

async function summaryFile($: $, num: string): Promise<string> {
  return `${await dir($)}/summaries/${num}.md`
}

// Change a shape tag when that value's fields change: it declines what an
// earlier version stored, which outlives a reload.
const mapAtom = atom({ plugin: 'mentis', key: 'map' } as const, null, { shape: 'map-2' })
const chatsAtom = atom({ plugin: 'mentis', key: 'chats' } as const, {}, { shape: 'chats-2' })
const summariesAtom = atom({ plugin: 'mentis', key: 'summaries' } as const, {}, {
  shape: 'summaries-2',
})
const busyAtom = atom({ plugin: 'mentis', key: 'busy' } as const, {})
const selectedAtom = atom({ plugin: 'mentis', key: 'selected' } as const, '')
const modesAtom = atom({ plugin: 'mentis', key: 'modes' } as const, {})
const pageUrlAtom = atom({ plugin: 'mentis', key: 'pageUrl' } as const, '')
const ownAtom = atom({ plugin: 'mentis', key: 'own' } as const, '')
const askingAtom = atom({ plugin: 'mentis', key: 'isAsking' } as const, false)

// ---- ids and labels ----------------------------------------------------------

/** A new point's id: it never changes, whatever moves. */
export function newId(): string {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** The points under `parent` ("" for the topic), in the map's order. */
export function kidsOf(map: MapData, parent: string): Point[] {
  return map.points.filter(p => p.parent === parent)
}

/** `id` and every point under it. */
export function subtree(map: MapData, id: string): Set<string> {
  const out = new Set([id])
  for (let grew = true; grew; ) {
    grew = false
    for (const p of map.points) {
      if (!out.has(p.id) && out.has(p.parent)) {
        out.add(p.id)
        grew = true
      }
    }
  }

  return out
}

/** Works out each point's label from the tree: siblings in the map's order. */
export function renumber(points: Point[]): Point[] {
  const ids = new Set(points.map(p => p.id))
  // A point whose parent is gone hangs from the topic.
  const fixed = points.map(p => (p.parent && !ids.has(p.parent) ? { ...p, parent: '' } : p))
  const label = new Map<string, string>()
  const walk = (parent: string, prefix: string) => {
    let i = 0
    for (const p of fixed) {
      if (p.parent !== parent || label.has(p.id)) continue
      i += 1
      const num = prefix ? `${prefix}.${i}` : `${i}`
      label.set(p.id, num)
      walk(p.id, num)
    }
  }
  walk('', '')

  // A cycle (never made here) would leave points unlabelled: they go to the topic.
  return fixed.map(p => (label.has(p.id) ? { ...p, num: label.get(p.id)! } : { ...p, parent: '', num: '?' }))
}

export function find(map: MapData | null | undefined, id: string): Point | undefined {
  return map?.points.find(p => p.id === id)
}

/** The point a person names by its label ("2.4"). */
export function byLabel(map: MapData | null | undefined, num: string): Point | undefined {
  return map?.points.find(p => p.num === num)
}

export function byNum(a: Point, b: Point): number {
  const x = a.num.split('.').map(Number)
  const y = b.num.split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? -1) - (y[i] ?? -1)
    if (d !== 0) return d
  }

  return 0
}

// ---- files -----------------------------------------------------------------

async function readJson<T>($: $, path: string): Promise<T | undefined> {
  if (!(await $.fs.exists(path))) return undefined
  try {
    return JSON.parse(await $.fs.read(path)) as T
  } catch {
    return undefined
  }
}

/** A label of the first version, which named points by number: "2.1" → "2_1". */
const legacyId = (num: string) => num.replace(/\./g, '_')
const legacyParent = (num: string) => (num.includes('.') ? legacyId(num.slice(0, num.lastIndexOf('.'))) : '')

/**
 * The map as the file holds it, made whole. A map of the first version (points
 * named by number) gets ids from those numbers, so the page keeps positions.
 */
function normalize(raw: Partial<MapData> | undefined): MapData | null {
  if (!raw || typeof raw.topic !== 'string') return null
  const rows = (raw.points ?? []).filter(p => p && typeof p.title === 'string' && (typeof p.id === 'string' || typeof p.num === 'string'))
  const isLegacy = rows.some(p => typeof p.id !== 'string')
  const ordered = isLegacy ? [...rows].sort((a, b) => byNum(a, b)) : rows
  const points = ordered.map(p => {
    const id = typeof p.id === 'string' ? p.id : legacyId(p.num)
    const parent = typeof p.parent === 'string' ? p.parent : legacyParent(p.num ?? '')
    const isDone = !!(p.done || p.closed)

    return { ...p, id, parent, num: p.num ?? '', done: isDone, closed: isDone }
  })
  const toId = (v: string) => (isLegacy ? (v === '0' || v === '' ? '' : legacyId(v)) : v === '0' ? '' : v)

  return {
    topic: raw.topic,
    points: renumber(points),
    suggestions: (raw.suggestions ?? []).map(s => ({ ...s, parent: toId(s.parent ?? '') })),
    seeding: raw.seeding === true,
    current: typeof raw.current === 'string' && raw.current ? toId(raw.current) : undefined,
  }
}

/** The project's data from before the rename to Mentis (.mapit/) moves to .mentis/, once. */
async function moveOldData($: $): Promise<void> {
  const root = await $.session.root()
  const old = `${root}/.mapit`
  if ((await $.fs.exists(`${old}/points.json`)) && !(await $.fs.exists(await mapFile($)))) {
    await $.fs.rename(old, await dir($)).catch(() => undefined)
  }
}

/** Reads every file of .mentis/ into the atoms. */
export async function loadAll($: $): Promise<MapData | null> {
  await moveOldData($)
  const raw = await readJson<Partial<MapData>>($, await mapFile($))
  const map = normalize(raw)
  // A map of the first version is written back with its ids, once, and its
  // files, kept by number, take the ids' names: a later point labelled the same never meets them.
  if (map && raw?.points?.some(p => typeof p?.id !== 'string')) {
    for (const p of map.points) {
      if (p.id === p.num) continue
      const pairs: [string, string][] = [
        [await historyFile($, p.num), await historyFile($, p.id)],
        [await summaryFile($, p.num), await summaryFile($, p.id)],
      ]
      for (const [from, to] of pairs) {
        if ((await $.fs.exists(from)) && !(await $.fs.exists(to))) await $.fs.rename(from, to).catch(() => undefined)
      }
    }
    await $.fs.write(await mapFile($), `${JSON.stringify(map, null, 2)}\n`)
  }
  const chats: Record<string, Msg[]> = {}
  const summaries: Record<string, string> = {}
  for (const p of map?.points ?? []) {
    const h = await readJson<Msg[]>($, await historyFile($, p.id))
    if (h) chats[p.id] = h
    const sf = await summaryFile($, p.id)
    if (await $.fs.exists(sf)) summaries[p.id] = await $.fs.read(sf)
  }
  await update($, mapAtom, () => map)
  await update($, chatsAtom, () => chats)
  await update($, summariesAtom, () => summaries)
  await update($, busyAtom, () => ({}))

  return map
}

export async function hasMap($: $): Promise<boolean> {
  await moveOldData($)

  return $.fs.exists(await mapFile($))
}

// ---- writes: atom first, then the file -------------------------------------

/** Every change of the map goes here: the labels are worked out again after it. */
export async function changeMap($: $, fn: (map: MapData) => MapData): Promise<MapData | null> {
  await update($, mapAtom, map => {
    if (!map) return map
    const next = fn(map)

    return next === map ? map : { ...next, points: renumber(next.points) }
  })
  const map = await read($, mapAtom)
  if (map) await $.fs.write(await mapFile($), `${JSON.stringify(map, null, 2)}\n`)

  return map
}

export async function startMap($: $, topic: string, source?: string): Promise<void> {
  const map: MapData = { topic, points: [], suggestions: [], seeding: true, ...(source ? { source } : {}) }
  await update($, mapAtom, () => map)
  await $.fs.write(await mapFile($), `${JSON.stringify(map, null, 2)}\n`)
}

export async function appendMsg($: $, id: string, msg: Msg): Promise<Msg[]> {
  await update($, chatsAtom, all => ({ ...all, [id]: [...(all[id] ?? []), msg] }))
  const list = (await read($, chatsAtom))[id] ?? []
  await $.fs.write(await historyFile($, id), `${JSON.stringify(list, null, 2)}\n`)

  return list
}

/** Puts a whole chat in place: a merge joins two. */
export async function setChat($: $, id: string, list: Msg[]): Promise<void> {
  await update($, chatsAtom, all => ({ ...all, [id]: list }))
  await $.fs.write(await historyFile($, id), `${JSON.stringify(list, null, 2)}\n`)
}

export async function saveSummary($: $, id: string, text: string): Promise<void> {
  await update($, summariesAtom, all => ({ ...all, [id]: text }))
  await $.fs.write(await summaryFile($, id), `${text.trim()}\n`)
}

/** Forgets a point's chat and summary (it was merged into another). */
export async function dropPointFiles($: $, id: string): Promise<void> {
  await update($, chatsAtom, all => Object.fromEntries(Object.entries(all).filter(([k]) => k !== id)))
  await update($, summariesAtom, all => Object.fromEntries(Object.entries(all).filter(([k]) => k !== id)))
  await $.fs.remove(await historyFile($, id)).catch(() => undefined)
  await $.fs.remove(await summaryFile($, id)).catch(() => undefined)
}

export async function setBusy($: $, id: string, isBusy: boolean): Promise<void> {
  await update($, busyAtom, all => ({ ...all, [id]: isBusy }))
}

// ---- reads: every atom is read here, where it is declared -------------------

export async function getMap($: $): Promise<MapData | null> {
  return read($, mapAtom)
}

export async function getChats($: $): Promise<Record<string, Msg[]>> {
  return read($, chatsAtom)
}

export async function getSummaries($: $): Promise<Record<string, string>> {
  return read($, summariesAtom)
}

export async function getBusy($: $): Promise<Record<string, boolean>> {
  return read($, busyAtom)
}

export async function getSelected($: $): Promise<string> {
  return read($, selectedAtom)
}

export async function getModes($: $): Promise<Record<string, EngineId>> {
  return read($, modesAtom)
}

export async function setSelected($: $, num: string): Promise<void> {
  await update($, selectedAtom, () => num)
}

export async function setMode($: $, num: string, mode: EngineId): Promise<void> {
  await update($, modesAtom, all => ({ ...all, [num]: mode }))
}

// ---- the map's page ----------------------------------------------------------

export async function readPage($: $): Promise<PageInfo | undefined> {
  const info = await readJson<PageInfo>($, `${await dir($)}/page.json`)

  return info && typeof info.slug === 'string' && typeof info.url === 'string' ? info : undefined
}

export async function writePage($: $, info: PageInfo): Promise<void> {
  await $.fs.write(`${await dir($)}/page.json`, `${JSON.stringify(info, null, 2)}\n`)
}

export async function getOwn($: $): Promise<string> {
  return read($, ownAtom)
}

export async function setOwn($: $, num: string): Promise<void> {
  await update($, ownAtom, () => num)
}

export async function getAsking($: $): Promise<boolean> {
  return read($, askingAtom)
}

export async function setAsking($: $, isAsking: boolean): Promise<void> {
  await update($, askingAtom, () => isAsking)
}

/** Re-reads .mentis/points.json alone: a forked chat follows the map the main session writes. */
export async function refreshMap($: $): Promise<void> {
  const map = normalize(await readJson<Partial<MapData>>($, await mapFile($)))
  if (JSON.stringify(map) !== JSON.stringify(await read($, mapAtom))) await update($, mapAtom, () => map)
}

export async function getPageUrl($: $): Promise<string> {
  return read($, pageUrlAtom)
}

export async function setPageUrl($: $, url: string): Promise<void> {
  await update($, pageUrlAtom, () => url)
}

// ---- several sessions on one map -------------------------------------------------
// One session owns .mentis/ (it runs the page's bridge and writes the map); a
// forked chat on a point is another session on the same folder: it only drops
// notes in .mentis/inbox/, which the owner applies.

export type InboxNote =
  | { kind: 'suggest'; title: string; parent: string; why?: string }
  | { kind: 'link'; id: string; sessionId: string }
  | { kind: 'action'; action: Record<string, string> }

async function ownerFile($: $): Promise<string> {
  return `${await dir($)}/owner.json`
}

async function inboxDir($: $): Promise<string> {
  return `${await dir($)}/inbox`
}

/** Claims the map for this session unless another one claimed it in the last 20 seconds. */
let claimedAt = 0

export async function claimOwner($: $): Promise<boolean> {
  const me = await $.session.id()
  const was = await readJson<{ sessionId?: string; at?: number }>($, await ownerFile($))
  if (was?.sessionId && was.sessionId !== me && Date.now() - (was.at ?? 0) < 20000) return false
  // Written every 5 seconds at most: a claim lasts 20.
  if (was?.sessionId !== me || Date.now() - claimedAt > 5000) {
    await $.fs.write(await ownerFile($), `${JSON.stringify({ sessionId: me, at: Date.now() })}\n`)
    claimedAt = Date.now()
  }

  return true
}

/** True when another live session owns the map. */
export async function ownedElsewhere($: $): Promise<boolean> {
  const me = await $.session.id()
  const was = await readJson<{ sessionId?: string; at?: number }>($, await ownerFile($))

  return !!was?.sessionId && was.sessionId !== me && Date.now() - (was.at ?? 0) < 20000
}

export async function dropNote($: $, note: InboxNote): Promise<void> {
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
  await $.fs.write(`${await inboxDir($)}/${name}`, `${JSON.stringify(note)}\n`)
}

/** The notes other sessions dropped, oldest first, taken out of the inbox. */
export async function takeNotes($: $): Promise<InboxNote[]> {
  const box = await inboxDir($)
  const entries = await $.fs.list(box).catch(() => [])
  const names = entries.map(e => e.name).filter(n => n.endsWith('.json')).sort()
  const notes: InboxNote[] = []
  for (const n of names) {
    const note = await readJson<InboxNote>($, `${box}/${n}`)
    await $.fs.remove(`${box}/${n}`).catch(() => undefined)
    if (note) notes.push(note)
  }

  return notes
}
