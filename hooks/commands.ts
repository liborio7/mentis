// /mentis <verb> …: every action of the map as a command the person types.
// In the main chat a command names its point by number; in a forked point
// chat the point is that chat's own. Commands run the same actions the page
// queues (./bridge perform); in a forked chat they go to the main session's inbox.
import type { EngineInterface } from 'claude-code'

import type { MapData, Point } from '../types'
import { ownsMap, perform } from './bridge'
import { forkTalk } from './engines'
import { byLabel, byNum, dropNote, getMap, getSummaries, loadAll, ownedElsewhere, readPage, subtree } from './store'

type $ = EngineInterface
type Out = { text: string }
type Action = Record<string, string>

// English verbs; the Italian ones of the first version still work.
const VERBS = [
  'points',
  'resolve',
  'reopen',
  'summary',
  'add',
  'rename',
  'delete',
  'discuss',
  'fork',
  'goto',
  'move',
  'merge',
  'suggestions',
  'accept',
  'dismiss',
  'help',
] as const
type Verb = (typeof VERBS)[number]

const ALIASES: Record<string, Verb> = {
  punti: 'points',
  risolvi: 'resolve',
  riapri: 'reopen',
  riassunto: 'summary',
  aggiungi: 'add',
  rinomina: 'rename',
  elimina: 'delete',
  discuti: 'discuss',
  forka: 'fork',
  vai: 'goto',
  sposta: 'move',
  unisci: 'merge',
  suggeriti: 'suggestions',
  accetta: 'accept',
  scarta: 'dismiss',
  aiuto: 'help',
}

const NUM = /^\d+(?:\.\d+)*$/
const YES = /^(yes|s[iì])$/i
const ROOT = /^(0|topic|argomento)$/i

export const HELP = [
  '/mentis commands (in the main chat, name the point by its number; in a forked chat the point is that chat\'s own):',
  '/mentis <topic>: start a map · /mentis from <link, file or name>: start from a document (Notion, a file, a web page)',
  '/mentis: open the map · /mentis points: list the points',
  '/mentis resolve <num> · /mentis reopen <num> · /mentis summary <num>',
  '/mentis add [num] <title>: a sub-point of num, or a main point without num',
  '/mentis rename <num> <title> · /mentis delete <num> (asks to confirm)',
  '/mentis discuss <num>: in the main chat · /mentis fork <num>: in a new chat · /mentis goto <num>: opens its fork',
  '/mentis move <num> <under num, or 0 for the topic> · /mentis merge <num> <into num>',
  '/mentis suggestions · /mentis accept <n> · /mentis dismiss <n>',
].join('\n')

function verbOf(word: string): Verb | undefined {
  const w = word.toLowerCase()

  return (VERBS as readonly string[]).includes(w) ? (w as Verb) : ALIASES[w]
}

/** Another session owns the map (this is a forked point chat): it gets a note, not a write. */
export async function isGuest($: $): Promise<boolean> {
  return !ownsMap() && !!(await readPage($)) && (await ownedElsewhere($))
}

export function isVerb(word: string): boolean {
  return !!verbOf(word)
}

const line = (p: Point) => `${p.num} ${p.title}${p.closed ? ' ✓' : ''}`

/** Runs the action here, or leaves it for the session that owns the map. */
async function run($: $, guest: boolean, action: Action): Promise<void> {
  if (guest) await dropNote($, { kind: 'action', action })
  // These send a prompt, which cannot leave from inside command.run: right after it.
  else if (action.kind === 'discuss' || action.kind === 'fork') $.clock.after(0, () => void perform($, action))
  else await perform($, action)
}

/**
 * The point a command is about: the number it starts with, or in a forked
 * chat that chat's own point. Returns the point and the words after it.
 */
function target(map: MapData, own: Point | undefined, words: string[]): { point?: Point; rest: string[]; error?: string } {
  const first = words[0] ?? ''
  if (NUM.test(first)) {
    const point = byLabel(map, first)

    return point ? { point, rest: words.slice(1) } : { rest: [], error: `The map has no point ${first}.` }
  }
  if (own) return { point: own, rest: words }

  return { rest: words, error: 'Which point? Give its number, e.g. /mentis resolve 2.4 (/mentis points lists them).' }
}

/** A /mentis verb, or undefined when the words are a topic. */
export async function pointCommand($: $, args: string): Promise<Out | undefined> {
  const words = args.trim().split(/\s+/).filter(Boolean)
  const verb = verbOf(words[0] ?? '')
  if (!verb) return undefined
  if (verb === 'help') return { text: HELP }

  const guest = await isGuest($)
  // A forked chat reads the map fresh: the main session writes it.
  const map = guest ? await loadAll($) : ((await getMap($)) ?? (await loadAll($)))
  if (!map) return { text: 'No map in this project yet: /mentis <topic> starts one.' }
  const me = await $.session.id()
  const own = map.points.find(p => p.forkSession === me)
  const rest = words.slice(1)

  switch (verb) {
    case 'points': {
      const list = [...map.points].sort(byNum).map(line)

      return { text: list.length ? `${map.topic}\n${list.join('\n')}` : `${map.topic}: no points yet.` }
    }
    case 'suggestions': {
      const list = map.suggestions.map((s, i) => {
        const at = s.parent ? map.points.find(p => p.id === s.parent) : undefined

        return `${i + 1}. ${s.title}${at ? ` (under ${at.num})` : ''}`
      })

      return { text: list.length ? `Suggested by Claude:\n${list.join('\n')}\n/mentis accept <n> or /mentis dismiss <n>` : 'No suggestions for now.' }
    }
    case 'accept':
    case 'dismiss': {
      const n = Number(rest[0])
      const s = Number.isInteger(n) ? map.suggestions[n - 1] : undefined
      if (!s) return { text: 'Which suggestion? /mentis suggestions lists them with their number.' }
      await run($, guest, { kind: verb === 'accept' ? 'accept' : 'drop', sid: s.id })

      return { text: verb === 'accept' ? `Added "${s.title}" to the map.` : `Dismissed "${s.title}".` }
    }
    case 'add': {
      // A number first: under that point; in a fork: under its point; else a main point.
      const hasNum = NUM.test(rest[0] ?? '')
      const at = hasNum ? target(map, own, rest) : { point: own, rest }
      if (at.error) return { text: at.error }
      const title = at.rest.join(' ').trim()
      if (!title) return { text: 'The title is missing: /mentis add [num] <title>.' }
      await run($, guest, { kind: 'add', parent: at.point?.id ?? '', title })

      return { text: at.point ? `Adding "${title}" under ${at.point.num}.` : `Adding "${title}" as a main point.` }
    }
    default:
  }

  // In a fork, "move 3" moves its own point under 3.
  const at = verb === 'move' && own && rest.length === 1 ? { point: own, rest, error: undefined } : target(map, own, rest)
  if (at.error || !at.point) return { text: at.error ?? 'Which point?' }
  const point = at.point
  const num = point.num

  switch (verb) {
    case 'summary': {
      const summary = (await getSummaries($))[point.id]

      return { text: summary ? `Point ${num} "${point.title}":\n${summary}` : `Point ${num} has no summary yet: /mentis resolve writes it.` }
    }
    case 'resolve':
      if (point.closed) return { text: `Point ${num} is already resolved.` }
      if (guest && own?.id === point.id) {
        // This forked chat sends what it said: the session may be gone before the summary runs.
        const rows = await $.session.messages({ last: 200 }).catch(() => [])
        const talk = Array.isArray(rows) ? forkTalk(rows, point.id) : ''
        await run($, guest, talk ? { kind: 'close', id: point.id, talk } : { kind: 'close', id: point.id })
      } else {
        // Not awaited: the summary takes a few seconds, the map shows it working.
        void run($, guest, { kind: 'close', id: point.id })
      }

      return { text: `Resolving ${num} "${point.title}": its summary shows on the map in a few seconds.` }
    case 'reopen':
      if (!point.closed) return { text: `Point ${num} is already open.` }
      await run($, guest, { kind: 'reopen', id: point.id })

      return { text: `Reopening ${num} "${point.title}".` }
    case 'rename': {
      const title = at.rest.join(' ').trim()
      if (!title) return { text: 'The new title is missing: /mentis rename <num> <title>.' }
      await run($, guest, { kind: 'rename', id: point.id, title })

      return { text: `Renaming ${num} to "${title}".` }
    }
    case 'delete': {
      const below = subtree(map, point.id).size - 1
      if (!YES.test(at.rest[0] ?? '')) {
        const sub = below ? ` and its ${below} sub-point${below > 1 ? 's' : ''}` : ''

        return { text: `Delete ${num} "${point.title}"${sub}? To confirm: /mentis delete ${num} yes` }
      }
      await run($, guest, { kind: 'delete', id: point.id })

      return { text: `Deleted ${num} "${point.title}"${below ? ` with ${below} sub-point${below > 1 ? 's' : ''}` : ''}.` }
    }
    case 'discuss':
      await run($, guest, { kind: 'discuss', id: point.id })

      return { text: guest ? `Point ${num} goes to the main chat.` : `Let's discuss ${num} "${point.title}".` }
    case 'move': {
      // In the main chat: move <num> <where>; in a fork: move <where>, its own point.
      const where = (at.rest[0] ?? '').toLowerCase()
      if (!where) return { text: 'Where to? /mentis move <num> <under num>, or 0 to put it under the topic.' }
      const isRoot = ROOT.test(where)
      const to = isRoot ? undefined : byLabel(map, where)
      if (!isRoot && !to) return { text: `The map has no point ${where}.` }
      if (to && subtree(map, point.id).has(to.id)) return { text: `${num} cannot move under one of its own sub-points.` }
      await run($, guest, { kind: 'move', id: point.id, parent: to?.id ?? '' })

      return { text: to ? `Moving ${num} "${point.title}" under ${to.num}.` : `Moving ${num} "${point.title}" under the topic.` }
    }
    case 'merge': {
      // merge <num> <into num>; in a fork: merge <num>, into its own point.
      const second = at.rest[0] ?? ''
      const into = second ? byLabel(map, second) : own && own.id !== point.id ? own : undefined
      const from = point
      if (!into) return { text: second ? `The map has no point ${second}.` : 'Into which point? /mentis merge <num> <into num>.' }
      if (into.id === from.id) return { text: 'A point cannot merge with itself.' }
      if (subtree(map, from.id).has(into.id)) return { text: `${from.num} cannot merge into one of its own sub-points.` }
      await run($, guest, { kind: 'merge', id: from.id, into: into.id })

      return { text: `Merging ${from.num} "${from.title}" into ${into.num} "${into.title}".` }
    }
    case 'goto':
      if (!point.forkSession) return { text: `Point ${num} has no chat of its own: /mentis fork ${num} opens one.` }
      await run($, guest, { kind: 'goto', id: point.id })

      return { text: `Opening the forked chat of ${num}.` }
    case 'fork':
      await run($, guest, { kind: 'fork', id: point.id })

      return { text: `Opening a new chat for ${num} "${point.title}".` }
    default:
      return { text: HELP }
  }
}
