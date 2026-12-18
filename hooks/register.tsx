// mentis: a discussion map beside the chat. Data in ./store, map UI in ./ui,
// chat engines in ./engines; ./actions is the only way a point changes.
import type { EngineInterface, Register } from 'claude-code'

import type { SeedPoint } from '../types'

import { MAP_PANE, POINT_PANE, idOfPane, linkFork, openMap, seedPoints, startDiscussion, suggest } from './actions'
import { isGuest, pointCommand } from './commands'
import { agentTurnEnded, ownAgents } from './engines'
import { ensurePage, startBridge } from './bridge'
import { dropNote, getMap, hasMap, loadAll, ownedElsewhere, readPage, setOwn, setPageUrl } from './store'
import { drawBand } from './band'
import { drawMap, drawPoint } from './ui'

const TOOL = 'mcp__mentis__suggest_point'
const SEED = 'mcp__mentis__seed_points'
const LINK = 'mcp__mentis__link_fork'


async function mentisCommand($: EngineInterface, args: string): Promise<{ text: string }> {
  if (!(await getMap($))) await loadAll($)
  const done = await pointCommand($, args)
  if (done) return done
  // "/mentis da <link, path or name>": the opening points come from a document.
  const from = /^(?:da|from)\s+(.+)$/is.exec(args.trim())
  const source = from?.[1]?.trim()
  const topic = source ?? args.trim()
  let how: 'started' | 'exists' | 'opened' = 'opened'
  if (topic) how = await startDiscussion($, topic, source)
  else await openMap($)
  const map = await getMap($)
  if (!map) return { text: 'Type /mentis <topic> to start a map.' }

  const page = await ensurePage($, map.topic)
  if (typeof page === 'string') return { text: `The map is ready in the pane, but its interactive page was not created (${page}).` }
  startBridge($)
  await $.tool.call({ tool: 'mcp__ccd_view__show_pane', pane: 'artifact' } as never).catch(() => undefined)
  const head =
    how === 'started'
      ? source
        ? `Map from "${source}": Claude reads the document and lays out the opening points.`
        : `Map on "${topic}": Claude lays out the opening points.`
      : how === 'exists'
        ? `There is already a map on "${map.topic}": opened it.`
        : `Map "${map.topic}".`

  return { text: `${head}\nInteractive map: ${page.url}` }
}

/** Claude names a parent by its label ("2"): the map keeps its id ("" for the topic). */
async function parentId($: EngineInterface, label?: string): Promise<string> {
  const key = (label ?? '').trim()
  if (!key || key === '0') return ''
  const map = (await getMap($)) ?? (await loadAll($))

  return map?.points.find(p => p.num === key)?.id ?? map?.points.find(p => p.id === key)?.id ?? ''
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // A session that started while another /mentis existed keeps that name:
    // the map then opens on its own when .mentis/ exists, and next session has /mentis.
    await $.command
      .register({
        name: 'mentis',
        description:
          'Discussion map: /mentis <topic> starts one, /mentis alone opens it, ' +
          '/mentis help lists the commands for points (resolve, reopen, add, rename, delete, move, merge, fork…).',
        argumentHint: '<topic> | from <document> | help | resolve <num> | …',
      })
      .catch(() => $.ui.toast('mentis: /mentis is taken in this session; it will be free from the next one.'))
    await $.tool.register({
      name: 'suggest_point',
      description:
        'Suggest a new point for the discussion map the person keeps beside the chat. ' +
        'The suggestion waits on the map: only the person adds, opens, resolves or closes points. ' +
        'Use it sparingly, for a topic worth its own thread; never to steer the discussion.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'A few words naming the point.' },
          parent: { type: 'string', description: 'Number of the point it hangs from, e.g. "2"; "0" or absent for the root.' },
          why: { type: 'string', description: 'One short line on why it is worth tracking.' },
        },
        required: ['title'],
      },
    })
    await $.tool.register({
      name: 'seed_points',
      description:
        'Lay out the opening points of a discussion map, once, right after the person ran /mentis <topic>. ' +
        'Top-level points with optional sub-points (children). Refused at any other time: then only suggest_point.',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'Only for a map laid out from a document: a short title for the discussion.' },
          points: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                children: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
              },
              required: ['title'],
            },
          },
        },
        required: ['points'],
      },
    })
    await $.tool.register({
      name: 'link_fork',
      description:
        'Only when your brief says so: tells the discussion map that this chat is the forked chat of one of its points, ' +
        'so the point\'s summary includes what is said here.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'The point\'s id, as your brief gives it.' } },
        required: ['id'],
      },
    })
    if (await hasMap($)) {
      const loaded = await loadAll($)
      const me = await $.session.id()
      await setOwn($, loaded?.points.find(p => p.forkSession === me)?.id ?? '')
      const page = await readPage($)
      const isForkChat = !!page && (await ownedElsewhere($))
      if (page) {
        await setPageUrl($, page.url)
        startBridge($)
      }
      if (!isForkChat) void openMap($)
    }

    return next(e)
  })

  on('command.run', { command: 'mentis' }, ($, e) => mentisCommand($, e.args ?? ''))

  // Claude may suggest a point, never add one.
  on('tool.call', { tool: TOOL }, async ($, e) => {
    const input = e as unknown as { title?: string; parent?: string; why?: string }
    const title = (input.title ?? '').trim()
    if (!title) return { deny: 'A suggestion needs a title.' }
    if (await isGuest($)) {
      await dropNote($, { kind: 'suggest', title, parent: await parentId($, input.parent), why: input.why })

      return { result: 'Suggested on the map. The person decides whether to add it; do not treat it as added.' }
    }
    const isOn = await suggest($, [
      { id: `${Date.now()}`, title, parent: await parentId($, input.parent), why: input.why },
    ])
    const text = isOn
      ? 'Suggested on the map. The person decides whether to add it; do not treat it as added.'
      : 'No discussion map is open in this project: the person can start one with /mentis.'

    return { result: text }
  }).catch(() => ({ deny: 'mentis: the suggestion could not be saved.' }))

  // A forked point chat says which point it serves.
  on('tool.call', { tool: LINK }, async ($, e) => {
    const asked = e as unknown as { id?: unknown; num?: unknown }
    const key = String(asked.id ?? asked.num ?? '').trim()
    if (!(await hasMap($))) return { deny: 'No discussion map in this project.' }
    const map = (await getMap($)) ?? (await loadAll($))
    // By id, as the brief gives it; a number still works.
    const point = map?.points.find(p => p.id === key) ?? map?.points.find(p => p.num === key)
    if (!point) return { deny: `The map has no point ${key}.` }
    const sessionId = await $.session.id()
    await setOwn($, point.id)
    if (await isGuest($)) await dropNote($, { kind: 'link', id: point.id, sessionId })
    else await linkFork($, point.id, sessionId)

    return { result: `Linked to point ${point.num}.` }
  }).catch(() => ({ deny: 'mentis: the link could not be saved.' }))

  // The opening: the one time Claude adds points itself.
  on('tool.call', { tool: SEED }, async ($, e) => {
    const input = e as unknown as { points?: SeedPoint[]; topic?: string }
    const added = await seedPoints($, input.points ?? [], input.topic ?? '')
    if (added === 'closed') {
      return { deny: 'The opening points are already laid out: only the person adds points now. Use suggest_point.' }
    }
    const text = `${added} points are on the map. Do not list them in the chat.`

    return { result: text }
  }).catch(() => ({ deny: 'mentis: the points could not be saved.' }))

  // The "with tools" engine: each subagent turn's answer resolves its question.
  on('turn.complete', ($, e, next) => {
    if (e.agentId) agentTurnEnded(e.agentId, e.answer)

    return next(e)
  })

  // A point's subagent answers in its own pane, never in the main chat.
  on('agent.report', async ($, e, next) => {
    const map = await getMap($)
    if (ownAgents.has(e.agentId) || map?.points.some(p => p.agentId === e.agentId)) {
      return { consumed: 'mentis: answered in the point chat' }
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  // A forked point chat: its point and the button that resolves it.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    return (await drawBand($, e)) ?? next(e)
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId === MAP_PANE) return drawMap($, e)
    if (e.requestId.startsWith(POINT_PANE)) return drawPoint($, e, idOfPane(e.requestId))

    return next(e)
  })
}
