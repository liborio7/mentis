// What the person's presses and the model's tool do: every change of a point
// goes through here. Only the person opens, resolves, closes or adds a point.
import type { EngineInterface } from 'claude-code'

import type { EngineId, MapData, Point, SeedPoint, Suggestion } from '../types'
import { askWith, briefOf, forkMarker, mergeSummaries, summarize, takeSuggestions } from './engines'
import {
  appendMsg,
  changeMap,
  dropPointFiles,
  find,
  getBusy,
  getChats,
  getMap,
  getModes,
  getSummaries,
  newId,
  saveSummary,
  setBusy,
  setChat,
  setMode,
  setSelected,
  startMap,
  subtree,
} from './store'

type $ = EngineInterface

export const MAP_PANE = 'mentis'
// Pane ids take letters, digits, _ and -, as point ids do.
export const POINT_PANE = 'mentis-p-'
export const paneOf = (id: string) => `${POINT_PANE}${id}`
export const idOfPane = (pane: string) => pane.slice(POINT_PANE.length)

const fresh = (title: string, parent: string): Point => ({ id: newId(), parent, num: '', title, done: false, closed: false })


export async function openMap($: $): Promise<void> {
  await $.ui.open({ id: MAP_PANE, title: 'Map' })
}

function seedPrompt(topic: string, source?: string): string {
  if (source) {
    return [
      `[mentis] The person started a discussion map with /mentis, laid out from a document: "${source}".`,
      'Find and read that document with the tools you have: a Notion page through the Notion connector, a file on disk, a web page, a doc from another connector. A name rather than a link: search for it.',
      'If you cannot find or open it, say so in one line, say what you tried, and do not call mcp__mentis__seed_points.',
      'Otherwise lay out the discussion the document calls for: its open questions, decisions to take and parts to work through, grouped by theme. A handful of top-level points, sub-points under the ones that need them. Each title a few words, in the document\'s language.',
      'Call mcp__mentis__seed_points once with them and with topic: a short title for the discussion. Then reply in one or two lines: what you read, not the points (they are on the map beside the chat). Do not start discussing any of them.',
    ].join('\n')
  }

  return [
    `[mentis] The person started a discussion map with /mentis on: "${topic}".`,
    'Lay out the opening points of that discussion: derive them from the topic, this conversation and, where it helps, a brief look at the project (a few reads at most).',
    'Group them by theme: a handful of top-level points, with sub-points under the ones that need them. Each title a few words.',
    'Call mcp__mentis__seed_points once with them. Then reply in one or two lines in the language of the topic: do not list the points (they are on the map beside the chat) and do not start discussing any of them. The person picks where to start.',
  ].join('\n')
}

/**
 * The entry point: /mentis <topic> creates the map and has Claude lay out its
 * opening points. A map that already has points is opened as it is.
 */
export async function startDiscussion($: $, topic: string, source?: string): Promise<'started' | 'exists'> {
  const clean = topic.trim()
  const map = await getMap($)
  if (map && map.points.length > 0) {
    await openMap($)

    return 'exists'
  }
  await startMap($, clean, source)
  await openMap($)
  // First with the person's consent while their act (the typed /mentis, the
  // Start button) still holds; where the engine refuses that, once the command
  // has ended, as a turn of its own. A refusal says why.
  const text = seedPrompt(clean, source)
  const consent = (source ? `Typed /mentis from ${source}` : `Typed /mentis ${clean}`).slice(0, 4096)
  const why = (err: unknown) => (err instanceof Error ? err.message : String(err))
  await $.prompt.submit({ text, consent }).catch((first: unknown) => {
    $.clock.after(0, () => {
      $.prompt.submit({ text }).catch((second: unknown) =>
        $.ui.toast(`mentis: could not start Claude on the opening points: ${why(second)} (with consent: ${why(first)})`),
      )
    })
  })

  return 'started'
}

export async function begin($: $, topic: string): Promise<void> {
  if (topic.trim()) await startDiscussion($, topic)
}

function plant(map: MapData, parent: string, list: readonly SeedPoint[], depth: number): MapData {
  let next = map
  for (const s of list) {
    const title = (s.title ?? '').trim()
    if (!title) continue
    const point = fresh(title, parent)
    next = { ...next, points: [...next.points, point] }
    if (depth < 3 && s.children?.length) next = plant(next, point.id, s.children, depth + 1)
  }

  return next
}

/** Claude's one chance to add points: the opening, right after /mentis. */
export async function seedPoints($: $, list: readonly SeedPoint[], topic = ''): Promise<number | 'closed'> {
  const before = await getMap($)
  if (!before?.seeding) return 'closed'
  // A map laid out from a document gets its topic from Claude, who read it.
  const title = before.source && topic.trim() ? topic.trim() : before.topic
  const after = await changeMap($, map => ({ ...plant(map, '', list, 1), seeding: false, topic: title }))

  return (after?.points.length ?? 0) - before.points.length
}

/** Opens the point's own chat, or brings back the one already open: never a second. */
export async function openPoint($: $, id: string): Promise<void> {
  const point = find(await getMap($), id)
  if (!point) return
  await setSelected($, id)
  await $.ui.open({ id: paneOf(id), title: `${point.num}. ${point.title}` })
}

/** `parent` is a point's id, or "" for the topic. */
export async function addPoint($: $, title: string, parent: string): Promise<void> {
  const clean = title.trim()
  if (!clean) return
  await changeMap($, map => ({
    ...map,
    points: [...map.points, fresh(clean, parent === '0' || !find(map, parent) ? '' : parent)],
  }))
}

/** Resolving and closing are one step: resolve and summarize, or reopen. */
export async function toggleDone($: $, id: string): Promise<void> {
  const point = find(await getMap($), id)
  if (!point) return
  if (point.closed) await reopenPoint($, id)
  else await closePoint($, id)
}

export async function setEngine($: $, id: string, mode: EngineId): Promise<void> {
  await setMode($, id, mode)
}

export async function ask($: $, id: string, question: string): Promise<void> {
  const text = question.trim()
  if (!text || (await getBusy($))[id]) return
  const map = await getMap($)
  const point = find(map, id)
  if (!map || !point || point.closed) return

  await setBusy($, id, true)
  try {
    const history = (await getChats($))[id] ?? []
    const mode = (await getModes($))[id] ?? 'fork'
    await appendMsg($, id, { role: 'user', text, engine: mode, at: Date.now() })
    const summaries = await getSummaries($)
    const answer = await askWith($, mode, { point, map, history, summaries, question: text })
    const { text: reply, found } = takeSuggestions(answer.text, id)
    await appendMsg($, id, { role: 'assistant', text: reply || '(nessuna risposta)', engine: mode, at: Date.now() })
    if (answer.agentId && answer.agentId !== point.agentId) {
      await changeMap($, m => ({
        ...m,
        points: m.points.map(p => (p.id === id ? { ...p, agentId: answer.agentId } : p)),
      }))
    }
    if (found.length) await suggest($, found)
  } catch (err) {
    await appendMsg($, id, { role: 'note', text: `Errore: ${err instanceof Error ? err.message : String(err)}`, at: Date.now() })
  } finally {
    await setBusy($, id, false)
  }
}

/** Resolving saves a summary of a few lines and closes the point's chat. */
export async function closePoint($: $, id: string, talk?: string): Promise<void> {
  const point = find(await getMap($), id)
  if (!point || point.closed || (await getBusy($))[id]) return
  await setBusy($, id, true)
  try {
    const summary = await summarize($, point, (await getChats($))[id] ?? [], talk)
    await saveSummary($, id, summary)
    await changeMap($, map => ({
      ...map,
      points: map.points.map(p => (p.id === id ? { ...p, done: true, closed: true } : p)),
    }))
    await appendMsg($, id, { role: 'note', text: 'Point resolved.', at: Date.now() })
  } finally {
    await setBusy($, id, false)
  }
  await $.ui.close({ id: paneOf(id) })
}

export async function reopenPoint($: $, id: string): Promise<void> {
  await changeMap($, map => ({
    ...map,
    points: map.points.map(p => (p.id === id ? { ...p, done: false, closed: false } : p)),
  }))
  await appendMsg($, id, { role: 'note', text: 'Point reopened.', at: Date.now() })
}

/** Claude may only suggest: the suggestion waits on the map for the person. */
export async function suggest($: $, found: Suggestion[]): Promise<boolean> {
  const map = await changeMap($, m => ({ ...m, suggestions: [...m.suggestions, ...found] }))
  if (!map) return false
  $.ui.toast(`Map: ${found.length === 1 ? 'one point suggested' : `${found.length} points suggested`}`)

  return true
}

export async function acceptSuggestion($: $, id: string): Promise<void> {
  await changeMap($, map => {
    const s = map.suggestions.find(x => x.id === id)
    if (!s) return map
    const parent = find(map, s.parent) ? s.parent : ''

    return {
      ...map,
      points: [...map.points, fresh(s.title, parent)],
      suggestions: map.suggestions.filter(x => x.id !== id),
    }
  })
}

export async function dropSuggestion($: $, id: string): Promise<void> {
  await changeMap($, map => ({ ...map, suggestions: map.suggestions.filter(x => x.id !== id) }))
}

export async function renamePoint($: $, id: string, title: string): Promise<void> {
  const clean = title.trim()
  if (!clean) return
  await changeMap($, map => ({ ...map, points: map.points.map(p => (p.id === id ? { ...p, title: clean } : p)) }))
}

export async function setTopic($: $, topic: string): Promise<void> {
  const clean = topic.trim()
  if (clean) await changeMap($, map => ({ ...map, topic: clean }))
}

/** Removes the point and everything under it; their suggestions move to the root. */
export async function deletePoint($: $, id: string): Promise<void> {
  await changeMap($, map => {
    const gone = subtree(map, id)

    return {
      ...map,
      current: map.current && gone.has(map.current) ? undefined : map.current,
      points: map.points.filter(p => !gone.has(p.id)),
      suggestions: map.suggestions.map(s => (gone.has(s.parent) ? { ...s, parent: '' } : s)),
    }
  })
  await $.ui.close({ id: paneOf(id) }).catch(() => undefined)
}

/** "Discuss in the chat": the main chat takes up the point, with what the map knows of it. */
export async function discussInMain($: $, id: string): Promise<void> {
  const map = await getMap($)
  const point = find(map, id)
  if (!map || !point) return
  await changeMap($, m => ({ ...m, current: id }))
  const chats = await getChats($)
  const summaries = await getSummaries($)
  const own = (chats[id] ?? []).filter(m => m.role !== 'note').slice(-6)
  const others = map.points
    .filter(p => p.id !== id)
    .map(p => briefOf(p, chats[p.id], summaries[p.id]))
  const text = [
    `[mentis] On the discussion map ("${map.topic}") the person picked point ${point.num} "${point.title}" to discuss now, here in this chat.`,
    summaries[id] ? `Its summary so far: ${summaries[id]}` : '',
    own.length ? `Its side chat so far:\n${own.map(m => `${m.role === 'user' ? 'Person' : 'Claude'}: ${m.text}`).join('\n')}` : '',
    others.length ? `Other points of the map:\n${others.join('\n')}` : '',
    'Open with one or two lines on where this point stands, then stop and let the person lead. Stay on this point; keep answers short; do not propose next steps they did not ask for.',
    'You cannot add points: if one is worth tracking, call mcp__mentis__suggest_point. Reply in the language of the map.',
  ]
    .filter(Boolean)
    .join('\n\n')
  await $.prompt.submit({ text })
}

/**
 * "Fork into a new chat": a mod cannot start a session, so it asks the main
 * chat to start one, forked from it; the new chat links itself to the point.
 */
export async function forkPoint($: $, id: string): Promise<void> {
  const map = await getMap($)
  const point = find(map, id)
  if (!map || !point) return
  if (point.forkSession) return gotoFork($, id)
  const summary = (await getSummaries($))[id]
  const brief = [
    `${forkMarker(id)} You are the chat for point ${point.num} "${point.title}" of the discussion map "${map.topic}", forked from the main chat so you know everything said there.`,
    summary ? `Its summary so far: ${summary}` : '',
    `First call mcp__mentis__link_fork with id "${id}", then open with one or two lines on where this point stands and stop: let the person lead.`,
    'Stay on this point and keep answers short. You cannot add points: if one is worth tracking, call mcp__mentis__suggest_point. Only the person resolves the point: with the "Resolve and summarize" button above the prompt, or /mentis resolve. Reply in the language of the map.',
  ]
    .filter(Boolean)
    .join(' ')
  const text = [
    `[mentis] On the discussion map ("${map.topic}") the person clicked "Fork into a new chat" on point ${point.num} "${point.title}": they want that point discussed in a new chat of its own, forked from this one.`,
    // The app lets no plugin-started turn start a session: it is proposed, one click for the person.
    `Propose it with mcp__ccd_session__start_session: initiation "own_initiative", context "fork", title "${point.num} · ${point.title}", and this prompt, word for word:`,
    brief,
    'Do not discuss the point here; answer in one line, in the language of the map.',
  ].join('\n\n')
  await $.prompt.submit({ text })
}

/** A forked chat said which point it serves: the first time, it is shown at once. */
export async function linkFork($: $, id: string, sessionId: string): Promise<void> {
  const was = find(await getMap($), id)?.forkSession
  await changeMap($, map => ({
    ...map,
    points: map.points.map(p => (p.id === id ? { ...p, forkSession: sessionId } : p)),
  }))
  if (was !== sessionId) await gotoFork($, id)
}

/** "Go to the forked chat": shows the point's forked session in the app's main pane. */
export async function gotoFork($: $, id: string): Promise<void> {
  const point = find(await getMap($), id)
  if (!point?.forkSession) {
    $.ui.toast('This point has no chat of its own.')
    return
  }
  const session_id = `local_${point.forkSession}`
  for (const target of ['focus', 'split'] as const) {
    const r = (await $.tool
      .call({ tool: 'mcp__ccd_window__open_session_in', session_id, target } as never)
      .catch(() => ({ isError: true }))) as { isError?: boolean; deny?: string }
    if (!r.isError && !r.deny) return
  }
  $.ui.toast(`Open the chat "${point.num} · ${point.title}" from the sidebar.`)
}

/**
 * Moves a point, with everything under it, under another point ("" for the
 * topic). It goes last among its new siblings. Refused into its own subtree.
 */
export async function movePoint($: $, id: string, parent: string, before = ''): Promise<boolean> {
  const map = await getMap($)
  const point = find(map, id)
  const to = parent === '0' ? '' : parent
  if (!map || !point || (to && !find(map, to)) || subtree(map, id).has(to) || point.parent === to) return false
  await changeMap($, m => {
    // Last among its new siblings, or just before the one named.
    const rest = m.points.filter(p => p.id !== id)
    const at = rest.findIndex(p => p.id === before && p.parent === to)
    const moved = { ...point, parent: to }

    return { ...m, points: at < 0 ? [...rest, moved] : [...rest.slice(0, at), moved, ...rest.slice(at)] }
  })

  return true
}

/**
 * Merges `from` into `into`: its sub-points, chat, fork and suggestions move
 * over, the two summaries become one, and `from` is gone. `into` keeps its
 * title and place. Refused when `into` is under `from`.
 */
export async function mergePoints($: $, from: string, into: string): Promise<boolean> {
  const map = await getMap($)
  const a = find(map, from)
  const b = find(map, into)
  if (!map || !a || !b || from === into || subtree(map, from).has(into)) return false
  if ((await getBusy($))[from] || (await getBusy($))[into]) return false

  const chats = await getChats($)
  const joined = [...(chats[into] ?? []), ...(chats[from] ?? [])].sort((x, y) => x.at - y.at)
  joined.push({ role: 'note', text: `Merged with "${a.title}".`, at: Date.now() })
  await setChat($, into, joined)

  const summaries = await getSummaries($)
  const sa = summaries[from]
  const sb = summaries[into]
  if (sa || sb) {
    await setBusy($, into, true)
    try {
      await saveSummary($, into, sa && sb ? await mergeSummaries($, b, a, sb, sa) : (sb ?? sa ?? ''))
    } finally {
      await setBusy($, into, false)
    }
  }

  await changeMap($, m => ({
    ...m,
    current: m.current === from ? into : m.current,
    points: m.points
      .filter(p => p.id !== from)
      .map(p => (p.parent === from ? { ...p, parent: into } : p))
      .map(p => (p.id === into && !p.forkSession && a.forkSession ? { ...p, forkSession: a.forkSession } : p)),
    suggestions: m.suggestions.map(s => (s.parent === from ? { ...s, parent: into } : s)),
  }))
  await dropPointFiles($, from)
  await $.ui.close({ id: paneOf(from) }).catch(() => undefined)

  return true
}
