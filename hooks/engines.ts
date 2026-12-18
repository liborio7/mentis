// Chat engine: answers one point's question. Swappable behind ChatEngine, so
// version B (a real session working on the code) is another implementation.
import type { EngineInterface } from 'claude-code'

import type { EngineId, MapData, Msg, Point, Suggestion } from '../types'
import { byNum, getChats } from './store'

type $ = EngineInterface

export type AskInput = {
  point: Point
  map: MapData
  history: Msg[]
  summaries: Record<string, string>
  question: string
}

export type AskResult = { text: string; agentId?: string }

/**
 * The one door to the engines: version B adds a case here, nothing else changes.
 * (Function declarations only: the engine follows `$` across files into those.)
 */
export async function askWith($: $, id: EngineId, input: AskInput): Promise<AskResult> {
  switch (id) {
    case 'agent':
      return askAgent($, input)
    default:
      return askFork($, input)
  }
}

// ---- shared context --------------------------------------------------------

const SUGGEST = 'Suggested point:'

/** One or two lines per other point: separate contexts, not isolated ones. */
export function briefOf(p: Point, history: Msg[] | undefined, summary: string | undefined): string {
  const state = p.closed ? 'resolved' : 'open'
  const last = [...(history ?? [])].reverse().find(m => m.role === 'assistant')?.text
  const gist = (summary ?? last ?? '').replace(/\s+/g, ' ').trim().slice(0, 280)

  return `- ${p.num} ${p.title} [${state}]${gist ? `: ${gist}` : ''}`
}

function context(input: AskInput, chats: Record<string, Msg[]>, hasTools: boolean): string {
  const { point, map, summaries } = input
  const others = map.points
    .filter(p => p.id !== point.id)
    .sort(byNum)
    .map(p => briefOf(p, chats[p.id], summaries[p.id]))

  return [
    `[mentis] You are answering in the side chat of point ${point.num} "${point.title}" of the discussion map, not in the main chat.`,
    `Discussion topic: ${map.topic}`,
    hasTools
      ? 'You may read files and use tools for this point. Do not change files unless the person asks you to here.'
      : 'You have no tools here: answer straight away from what you know, without thinking it over at length.',
    'Rules: keep answers short (a few lines) unless the person asks for more. Do not lead the person or propose next steps they did not ask for. Stay on this point.',
    `You cannot add, open, resolve or close points. If a new point is worth tracking, end with one line per suggestion: "${SUGGEST} <title>". The person decides.`,
    'Reply in the language the person writes in.',
    others.length ? `Other points of the map (short summaries):\n${others.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** The marker that opens a forked point chat's brief: the summary reads that chat from it on. */
export function forkMarker(id: string): string {
  return `[mentis fork ${id}]`
}

/** The forked chat of a point ("Fork into a new chat"), from its brief on. */
async function fromFork($: $, point: Point): Promise<string> {
  if (!point.forkSession) return ''
  const rows = await $.session.messages({ id: point.forkSession }).catch(() => undefined)

  return Array.isArray(rows) ? forkTalk(rows, point.id) : ''
}

/** A forked point chat's rows, from its brief on, as text for the summary. */
export function forkTalk(rows: readonly unknown[], id: string): string {
  const list = rows as { role?: string; text?: string }[]
  // Forks started before the rename carry the old marker.
  const from = list.findIndex(r => (r.text ?? '').includes(forkMarker(id)) || (r.text ?? '').includes(`[mapit fork ${id}]`))
  const talk = list
    .slice(from < 0 ? 0 : from + 1)
    .filter(r => (r.role === 'user' || r.role === 'assistant') && (r.text ?? '').trim())
    .map(r => `${r.role === 'user' ? 'Person' : 'Claude'}: ${(r.text ?? '').trim().slice(0, 1500)}`)
    .slice(-30)

  return talk.length ? `This point's own chat:\n${talk.join('\n\n')}` : ''
}

/**
 * What the main chat decided about a point ("Discuss in the main chat" talks there),
 * read by a fork of the main thread, so its cached transcript is reused.
 */
async function fromMainChat($: $, point: Point): Promise<string> {
  const r = await $.model.fork({
    effort: 'low',
    prompt: `Side job, not a reply to the person: in this conversation, what was said or decided about discussion point ${point.num} "${point.title}"? At most 5 short lines, in the conversation's language. Only content: decisions, proposals, open questions. If nothing of substance was said about it here, answer exactly NONE, with nothing else.`,
  })
  const text = r.isAnswered ? r.text.trim() : ''

  return !text || /^NONE\.?$/i.test(text) ? '' : text
}

function transcript(history: Msg[]): string {
  const rows = history
    .filter(m => m.role !== 'note')
    .map(m => `${m.role === 'user' ? 'Person' : 'Claude'}: ${m.text}`)

  return rows.length ? `This point's chat so far:\n${rows.join('\n\n')}` : ''
}

/** Pulls "Suggested point:" lines out of an answer. */
export function takeSuggestions(text: string, parent: string): { text: string; found: Suggestion[] } {
  const found: Suggestion[] = []
  const kept = text
    .split('\n')
    .filter(line => {
      const at = line.indexOf(SUGGEST)
      if (at === -1) return true
      const title = line.slice(at + SUGGEST.length).trim()
      if (title) found.push({ id: `${Date.now()}-${found.length}`, title, parent })

      return false
    })
    .join('\n')
    .trim()

  return { text: kept, found }
}

// ---- engine 1: a tool-less fork of the main thread (the default) ------------

async function askFork($: $, input: AskInput): Promise<AskResult> {
  const chats = await getChats($)
  const prompt = [context(input, chats, false), transcript(input.history), `Person: ${input.question}`]
    .filter(Boolean)
    .join('\n\n')
  const r = await $.model.fork({ prompt })
  if (r.isAnswered) return { text: r.text }
  if (r.reason === 'nothing-to-fork') {
    throw new Error('The main chat has no finished turn yet: write there first, then ask here.')
  }
  throw new Error(`No answer (${r.reason}).`)
}

// ---- engine 2: a forked subagent with tools ("deepen") ----------------------

const waiting = new Map<string, (answer: string) => void>()
const early = new Map<string, string>()
/** Subagents this mod started: their reports stay out of the main chat. */
export const ownAgents = new Set<string>()

/** Called from the `turn.complete` hook for every subagent turn. */
export function agentTurnEnded(agentId: string, answer: string): boolean {
  const resolve = waiting.get(agentId)
  if (resolve) {
    waiting.delete(agentId)
    resolve(answer)

    return true
  }
  early.set(agentId, answer)

  return false
}

function answerOf(agentId: string): Promise<string> {
  const got = early.get(agentId)
  if (got !== undefined) {
    early.delete(agentId)

    return Promise.resolve(got)
  }

  return new Promise(resolve => waiting.set(agentId, resolve))
}

async function askAgent($: $, input: AskInput): Promise<AskResult> {
      const known = input.point.agentId
      if (known) {
        const answer = answerOf(known)
        const sent = await $.session.send({ to: { agentId: known }, text: input.question })
        if (sent.isDelivered) return { text: await answer, agentId: known }
        waiting.delete(known)
      }
      // A new fork: it carries the main conversation, so add this point's own.
      const chats = await getChats($)
      const prompt = [context(input, chats, true), transcript(input.history), `Person: ${input.question}`]
        .filter(Boolean)
        .join('\n\n')
      const r = await $.agent.spawn({ prompt, subagentType: 'fork', description: `mentis ${input.point.num}` })
      if ('deny' in r && r.deny !== undefined) throw new Error(r.deny)
      if (!('agentId' in r) || !r.agentId) throw new Error('The subagent did not start.')
      ownAgents.add(r.agentId)

      return { text: await answerOf(r.agentId), agentId: r.agentId }
}

// ---- closing summary ---------------------------------------------------------

export async function summarize($: $, point: Point, history: Msg[], talk?: string): Promise<string> {
  const side = transcript(history)
  const main = await fromMainChat($, point)
  // The fork sends its own chat with the request: it may be gone by the time it runs.
  const fork = talk || (await fromFork($, point))
  const body = [main ? `What the main chat said about it:\n${main}` : '', fork, side].filter(Boolean).join('\n\n')
  if (!body) return `${point.title}: chiuso senza discussione.`
  const r = await $.model.complete({
    model: 'haiku',
    maxTokens: 400,
    prompt: `Summarize this discussion point in at most 4 short lines: what was decided and what is left open. No preamble. Only the content: never say where or in which chat it was discussed, or that a source had nothing. Write in the language the person used.\n\nPoint ${point.num}: ${point.title}\n\n${body}`,
  })

  return r.isAnswered ? r.text.trim() : `${point.title}: closed (summary unavailable: ${r.reason}).`
}

/** Two points merged: their summaries as one, in a few lines. */
export async function mergeSummaries($: $, into: Point, from: Point, a: string, b: string): Promise<string> {
  const r = await $.model.complete({
    model: 'haiku',
    maxTokens: 400,
    prompt: `Two discussion points were merged into one, "${into.title}". Join their summaries into one of at most 5 short lines: what was decided and what is left open. No preamble, nothing about the merge. Keep the language they are written in.\n\n"${into.title}":\n${a}\n\n"${from.title}":\n${b}`,
  })

  return r.isAnswered ? r.text.trim() : `${a.trim()}\n${b.trim()}`
}
