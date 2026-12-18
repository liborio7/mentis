import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type On = Parameters<TestBody>[1]

const pane = (requestId: string) =>
  ({
    plugin: 'mentis',
    component: 'Pane',
    requestId,
    surface: 'desktop',
    props: {
      title: 'Mappa',
      isFocused: false,
      bodyColumns: 60,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: 30 },
      view: {},
    },
  }) as const

const MAP = {
  topic: 'Piano mentis',
  points: [
    { num: '1', title: 'Motore di chat', done: false, closed: false },
    { num: '1.1', title: 'Costi', done: true, closed: false },
    { num: '2', title: 'Dati', done: false, closed: false },
  ],
  suggestions: [],
}

// Stands for the artifact server: one page, its database in memory.
function artifactDb(on: On, seen: Record<string, any>[] = [], isPageOpen = true) {
  const docs = new Map<string, { data: Record<string, unknown>; version: number }>()
  // The open page bumps this doc: the mod then checks every second.
  if (isPageOpen) docs.set('actions/_viewer', { data: { kind: 'viewer' }, version: 1 })
  const reply = (text: string, isError = false) => ({ result: text, text, ...(isError ? { isError } : {}) }) as never
  on('tool.call', (_, e) => {
    const a = e as unknown as Record<string, any>
    seen.push(a)
    switch (a.tool) {
      case 'mcp__claude-artifacts__publish_version':
        return reply(JSON.stringify({ slug: 'S1', version: 'v1', url: 'https://claude.ai/artifact/S1' }))
      case 'mcp__claude-artifacts__declare_capabilities':
        return reply(JSON.stringify({ slug: 'S1', version: 'v2' }))
      case 'mcp__claude-artifacts__get_artifact':
        return reply(JSON.stringify({ slug: 'S1', version: 'v2' }))
      case 'mcp__claude-artifacts__db_list': {
        const lines = [...docs]
          .filter(([path]) => path.startsWith(`${a.collection}/`))
          .map(([path, d]) => JSON.stringify({ data: d.data, id: path.split('/')[1], version: d.version }))

        return reply([JSON.stringify({ count: lines.length }), '<untrusted-document-x>', ...lines, '</untrusted-document-x>'].join('\n'))
      }
      case 'mcp__claude-artifacts__db_write': {
        for (const op of a.ops) {
          const was = docs.get(op.path)
          if (was && op.ifVersion !== was.version) return reply('conflict', true)
          if (op.op === 'delete') docs.delete(op.path)
          else docs.set(op.path, { data: op.op === 'set' ? op.data : { ...(was?.data ?? {}), ...op.data }, version: (was?.version ?? 0) + 1 })
        }

        return reply(JSON.stringify({ results: [] }))
      }
      default:
        return reply('{}')
    }
  })

  return docs
}

// Stands for the project folder: .mentis/ in memory.
function disk(on: On, files: Map<string, string>, sessionId = 'main') {
  on('session.id', () => ({ value: sessionId }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)

    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    const base = `${e.path}/`
    const names = [...files.keys()].filter(k => k.startsWith(base) && !k.slice(base.length).includes('/')).map(k => k.slice(base.length))

    return { value: names.map(name => ({ name, kind: 'file' })) as never }
  })
  on('fs.rename', (_, e) => {
    const from = (e as { from: string }).from
    const to = (e as { to: string }).to
    if (files.has(from)) files.set(to, files.get(from)!)
    files.delete(from)
    // A folder: everything under it moves.
    for (const [k, v] of [...files]) if (k.startsWith(`${from}/`)) { files.delete(k); files.set(to + k.slice(from.length), v) }

    return { value: undefined as never }
  })
  on('fs.remove', (_, e) => {
    files.delete(e.path)

    return { value: undefined as never }
  })
  on('session.root', () => ({ value: '/p' }))
  on('command.register', () => ({ value: { command: 'mentis' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__mentis__suggest_point' } as never }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
}

test('the map draws the tree from .mentis/points.json', async ($, on) => {
  const files = new Map([['/p/.mentis/points.json', JSON.stringify(MAP)]])
  disk(on, files)
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  // Desktop: a mind map of SVG pills, each one a Button, curves between them.
  const ui = await $.ui.mount(pane('mentis'))
  expect(await ui.find({ type: 'Button', key: 'root' })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'open-1_1' })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'done-1_1' })).toBeTruthy()
  expect((await ui.findAll({ type: 'Svg' })).length).toBe(1 + 3 * 2 + 2)
  expect(await ui.find({ type: 'Text', text: /1 of 3 resolved/ })).toBeTruthy()
  await ui.unmount()

  // The terminal draws no SVG: the tree of text.
  const term = await $.ui.mount({ ...pane('mentis'), surface: 'terminal' })
  expect(await term.find({ type: 'Text', text: /1\.1\. Costi/ })).toBeTruthy()
  await term.unmount()
})

test('a point added by the person is numbered under the selected parent and saved', async ($, on) => {
  const files = new Map([['/p/.mentis/points.json', JSON.stringify(MAP)]])
  disk(on, files)
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount(pane('mentis'))
  await $.ui.press({ plugin: 'mentis', key: 'open-1', requestId: 'mentis', surface: 'desktop' })
  await $.ui.input({ plugin: 'mentis', key: 'new-3', text: 'Latenza', requestId: 'mentis', surface: 'desktop' })

  const saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.points.map((p: { num: string }) => p.num)).toEqual(['1', '1.1', '2', '1.2'])
  await ui.unmount()
})

test('Claude can only suggest a point: it waits on the map', async ($, on) => {
  const files = new Map([['/p/.mentis/points.json', JSON.stringify(MAP)]])
  disk(on, files)
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  await $.tool.call({ tool: 'mcp__mentis__suggest_point', title: 'Sicurezza' } as never)
  const saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.points.length).toBe(3)
  expect(saved.suggestions[0].title).toBe('Sicurezza')

  const ui = await $.ui.mount(pane('mentis'))
  expect(await ui.find({ type: 'Text', text: /Sicurezza/ })).toBeTruthy()
  await ui.unmount()
})

test('a point chat asks the fork, keeps the history and pulls out suggestions', async ($, on) => {
  const files = new Map([['/p/.mentis/points.json', JSON.stringify(MAP)]])
  disk(on, files)
  let asked = ''
  on('model.fork', (_, e) => {
    asked = e.prompt

    return { value: { isAnswered: true, text: 'Parti da model.fork.\nSuggested point: Cache', usage: {} } as never }
  })
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount(pane('mentis-p-1'))
  await $.ui.input({ plugin: 'mentis', key: 'ask-1-0', text: 'Quale motore?', requestId: 'mentis-p-1', surface: 'desktop' })

  expect(asked).toContain('point 1 "Motore di chat"')
  expect(asked).toContain('2 Dati [open]')
  const history = JSON.parse(files.get('/p/.mentis/history/1.json') ?? '[]')
  expect(history.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant'])
  expect(history[1].text).toBe('Parti da model.fork.')
  const saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.suggestions[0]).toMatchObject({ title: 'Cache', parent: '1' })
  await ui.unmount()
})

test('/mentis <topic> starts the map and has Claude lay out the opening points, once', async ($, on) => {
  const files = new Map<string, string>()
  disk(on, files)
  artifactDb(on)
  const clock = mock.clock(on)
  let prompt = ''
  on('prompt.submit', (_, e) => {
    prompt = e.text

    return { text: e.text } as never
  })
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  await $.command.run({ command: 'mentis', args: 'prossimi step del progetto' } as never)
  await clock.advance(10)
  let saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.topic).toBe('prossimi step del progetto')
  expect(saved.seeding).toBe(true)
  expect(prompt).toContain('seed_points')

  await $.tool.call({
    tool: 'mcp__mentis__seed_points',
    points: [{ title: 'Gameplay', children: [{ title: 'Nemici' }, { title: 'Economia' }] }, { title: 'Release' }],
  } as never)
  saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.points.map((p: { num: string }) => p.num)).toEqual(['1', '1.1', '1.2', '2'])
  expect(saved.seeding).toBe(false)

  const again = await $.tool.call({ tool: 'mcp__mentis__seed_points', points: [{ title: 'Altro' }] } as never)
  expect((again as { deny?: string }).deny).toContain('suggest_point')
  saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.points.length).toBe(4)
})

test('/mentis from <document>: Claude reads it, lays out the points and names the map', async ($, on) => {
  const files = new Map<string, string>()
  disk(on, files)
  artifactDb(on)
  const clock = mock.clock(on)
  let prompt = ''
  on('prompt.submit', (_, e) => {
    prompt = e.text

    return { text: e.text } as never
  })
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  const out = await $.command.run({ command: 'mentis', args: 'from https://www.notion.so/Roadmap-Q1-abc' } as never)
  expect(JSON.stringify(out)).toContain('reads the document')
  await clock.advance(10)
  let saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.source).toBe('https://www.notion.so/Roadmap-Q1-abc')
  expect(prompt).toContain('Notion connector')
  expect(prompt).toContain('do not call mcp__mentis__seed_points')

  await $.tool.call({ tool: 'mcp__mentis__seed_points', topic: 'Roadmap Q1', points: [{ title: 'Prezzi' }, { title: 'Lancio' }] } as never)
  saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.topic).toBe('Roadmap Q1')
  expect(saved.points.map((p: { title: string }) => p.title)).toEqual(['Prezzi', 'Lancio'])
})

test('the page: /mentis creates it, the map is mirrored into its database, its queued actions run', async ($, on) => {
  const files = new Map([['/p/.mentis/points.json', JSON.stringify(MAP)]])
  disk(on, files)
  const docs = artifactDb(on)
  const clock = mock.clock(on)
  let prompt = ''
  on('prompt.submit', (_, e) => {
    prompt = e.text

    return { text: e.text } as never
  })
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  const out = await $.command.run({ command: 'mentis', args: '' } as never)
  expect(JSON.stringify(out)).toContain('https://claude.ai/artifact/S1')
  expect(JSON.parse(files.get('/p/.mentis/page.json') ?? '{}').slug).toBe('S1')

  await clock.advance(3000)
  expect(docs.get('meta/map')?.data.topic).toBe('Piano mentis')
  expect(docs.get('points/1_1')?.data).toMatchObject({ num: '1.1', title: 'Costi', done: true })
  expect(docs.has('meta/bridge')).toBe(true)

  // The page moves a point and queues actions: positions stay, actions run and leave the queue.
  docs.set('points/2', { data: { ...docs.get('points/2')!.data, x: 40, y: 50 }, version: docs.get('points/2')!.version + 1 })
  docs.set('actions/a1', { data: { kind: 'rename', id: '2', title: 'Dati e salvataggi', at: 1 }, version: 1 })
  docs.set('actions/a2', { data: { kind: 'add', parent: '2', title: 'Export', at: 2 }, version: 1 })
  docs.set('actions/a3', { data: { kind: 'discuss', id: '1', at: 3 }, version: 1 })
  await clock.advance(3000)
  await clock.advance(3000)

  const saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.points.find((p: { num: string }) => p.num === '2').title).toBe('Dati e salvataggi')
  expect(saved.points.map((p: { num: string }) => p.num)).toContain('2.1')
  expect(saved.current).toBe('1')
  expect(prompt).toContain('point 1 "Motore di chat"')
  expect([...docs.keys()].filter(k => k.startsWith('actions/'))).toEqual(['actions/_viewer'])
  // The page learns which of its actions the map now holds.
  expect(String(docs.get('meta/map')?.data.settled).split(' ')).toEqual(['a1', 'a2', 'a3'])
  expect(docs.get('points/2')?.data).toMatchObject({ title: 'Dati e salvataggi', x: 40, y: 50 })
  expect([...docs.values()].find(d => d.data.num === '2.1')?.data.title).toBe('Export')
  expect(docs.get('meta/map')?.data.current).toBe('1')
})

test('fork: the main chat is asked to start it, the forked chat links itself, the summary reads it', async ($, on) => {
  const files = new Map([
    ['/p/.mentis/points.json', JSON.stringify(MAP)],
    ['/p/.mentis/page.json', JSON.stringify({ slug: 'S1', url: 'https://claude.ai/artifact/S1', hash: 'h' })],
  ])
  disk(on, files)
  const seen: Record<string, any>[] = []
  const docs = artifactDb(on, seen)
  const clock = mock.clock(on)
  let prompt = ''
  on('prompt.submit', (_, e) => {
    prompt = e.text

    return { text: e.text } as never
  })
  let summaryAsked = ''
  on('model.fork', () => ({ value: { isAnswered: true, text: 'NONE', usage: {} } as never }))
  on('model.complete', (_, e) => {
    summaryAsked = (e as { prompt?: string }).prompt ?? ''

    return { value: { isAnswered: true, text: 'Deciso: model.fork.', usage: {} } as never }
  })
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'vecchia chat', toolUses: [] },
      { role: 'user', text: '[mentis fork 1] You are the chat for point 1', toolUses: [] },
      { role: 'assistant', text: 'Usiamo model.fork, costa meno.', toolUses: [] },
    ] as never,
  }))
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })
  await clock.advance(3000)

  docs.set('actions/f1', { data: { kind: 'fork', id: '1', at: 1 }, version: 1 })
  await clock.advance(3000)
  expect(prompt).toContain('mcp__ccd_session__start_session')
  expect(prompt).toContain('[mentis fork 1]')
  expect(prompt).toContain('link_fork')

  // Another session (the forked chat) owns nothing: its link goes through the inbox.
  files.set('/p/.mentis/inbox/1-a.json', JSON.stringify({ kind: 'link', id: '1', sessionId: 'forked' }))
  await clock.advance(3000)
  let saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.points[0].forkSession).toBe('forked')
  expect(files.has('/p/.mentis/inbox/1-a.json')).toBe(false)
  await clock.advance(3000)
  expect(docs.get('points/1')?.data.forked).toBe(true)

  // "Vai alla chat del fork" shows that session in the app.
  docs.set('actions/g1', { data: { kind: 'goto', id: '1', at: 2 }, version: 1 })
  await clock.advance(3000)
  expect(seen.find(a => a.tool === 'mcp__ccd_window__open_session_in')).toMatchObject({ session_id: 'local_forked', target: 'focus' })

  docs.set('actions/f2', { data: { kind: 'close', id: '1', at: 2 }, version: 1 })
  await clock.advance(3000)
  await clock.advance(3000)
  expect(summaryAsked).toContain('Usiamo model.fork')
  expect(summaryAsked).not.toContain('vecchia chat')
  saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.points[0]).toMatchObject({ done: true, closed: true })
  expect(files.get('/p/.mentis/summaries/1.md')).toContain('Deciso')
})

test('a forked chat is a guest: its suggestions and link go to the inbox', async ($, on) => {
  const files = new Map([
    ['/p/.mentis/points.json', JSON.stringify(MAP)],
    ['/p/.mentis/page.json', JSON.stringify({ slug: 'S1', url: 'https://claude.ai/artifact/S1', hash: 'h' })],
    ['/p/.mentis/owner.json', JSON.stringify({ sessionId: 'main', at: Date.now() })],
  ])
  disk(on, files, 'forked')
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  await $.tool.call({ tool: 'mcp__mentis__link_fork', id: '1' } as never)
  await $.tool.call({ tool: 'mcp__mentis__suggest_point', title: 'Cache' } as never)
  const notes = [...files.keys()].filter(k => k.startsWith('/p/.mentis/inbox/')).map(k => JSON.parse(files.get(k)!))
  expect(notes).toEqual(expect.arrayContaining([
    { kind: 'link', id: '1', sessionId: 'forked' },
    expect.objectContaining({ kind: 'suggest', title: 'Cache' }),
  ]))
  const saved = JSON.parse(files.get('/p/.mentis/points.json') ?? '{}')
  expect(saved.points[0].forkSession).toBeUndefined()
  expect(saved.suggestions.length).toBe(0)
})

test('/mentis resolve and reopen, Italian verbs too: typed in a forked chat they reach the main session through the inbox', async ($, on) => {
  const linked = { ...MAP, points: MAP.points.map(p => (p.num === '2' ? { ...p, forkSession: 'forked' } : p)) }
  const files = new Map([
    ['/p/.mentis/points.json', JSON.stringify(linked)],
    ['/p/.mentis/page.json', JSON.stringify({ slug: 'S1', url: 'https://claude.ai/artifact/S1', hash: 'h' })],
    ['/p/.mentis/owner.json', JSON.stringify({ sessionId: 'main', at: Date.now() })],
  ])
  disk(on, files, 'forked')
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  const out = await $.command.run({ command: 'mentis', args: 'risolvi' } as never)
  // The Italian verbs of the first version still work.
  expect(JSON.stringify(out)).toContain('Resolving 2')
  await $.command.run({ command: 'mentis', args: 'aggiungi Formato dei file' } as never)
  await $.command.run({ command: 'mentis', args: 'rinomina Dati e salvataggi' } as never)
  const notes = [...files.keys()].filter(k => k.startsWith('/p/.mentis/inbox/')).sort().map(k => JSON.parse(files.get(k)!).action)
  expect(notes).toEqual(expect.arrayContaining([
    { kind: 'close', id: '2' },
    { kind: 'add', parent: '2', title: 'Formato dei file' },
    { kind: 'rename', id: '2', title: 'Dati e salvataggi' },
  ]))
  expect(JSON.parse(files.get('/p/.mentis/points.json')!).points[2].closed).toBe(false)
})

test('in the main session commands name the point by number', async ($, on) => {
  const files = new Map([['/p/.mentis/points.json', JSON.stringify({ ...MAP, current: '1' })]])
  disk(on, files)
  const clock = mock.clock(on)
  on('model.fork', () => ({ value: { isAnswered: true, text: 'NONE', usage: {} } as never }))
  on('session.messages', () => ({ value: [] as never }))
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  expect(JSON.stringify(await $.command.run({ command: 'mentis', args: 'resolve' } as never))).toContain('Which point?')
  expect(JSON.stringify(await $.command.run({ command: 'mentis', args: 'resolve 1' } as never))).toContain('Resolving 1')
  await clock.advance(10)
  let saved = JSON.parse(files.get('/p/.mentis/points.json')!)
  expect(saved.points[0]).toMatchObject({ done: true, closed: true })
  expect(files.get('/p/.mentis/summaries/1.md')).toContain('senza discussione')

  expect(JSON.stringify(await $.command.run({ command: 'mentis', args: 'reopen 1' } as never))).toContain('Reopening 1')
  saved = JSON.parse(files.get('/p/.mentis/points.json')!)
  expect(saved.points[0]).toMatchObject({ done: false, closed: false })
  expect(JSON.stringify(await $.command.run({ command: 'mentis', args: 'resolve 9' } as never))).toContain('has no point 9')

  await $.command.run({ command: 'mentis', args: 'add 2 Formato dei file' } as never)
  await $.command.run({ command: 'mentis', args: 'add Rilascio' } as never)
  await $.command.run({ command: 'mentis', args: 'rename 1.1 Costi e cache' } as never)
  saved = JSON.parse(files.get('/p/.mentis/points.json')!)
  expect(saved.points.map((p: { num: string; title: string }) => `${p.num} ${p.title}`)).toEqual(
    expect.arrayContaining(['2.1 Formato dei file', '3 Rilascio', '1.1 Costi e cache']),
  )

  const ask = await $.command.run({ command: 'mentis', args: 'delete 2' } as never)
  expect(JSON.stringify(ask)).toContain('/mentis delete 2 yes')
  expect(JSON.parse(files.get('/p/.mentis/points.json')!).points.some((p: { num: string }) => p.num === '2')).toBe(true)
  await $.command.run({ command: 'mentis', args: 'delete 2 yes' } as never)
  saved = JSON.parse(files.get('/p/.mentis/points.json')!)
  // Gone with its sub-point; the labels close the gap: "Rilascio" is now 2.
  expect(saved.points.map((p: { num: string; title: string }) => `${p.num} ${p.title}`)).toEqual(['1 Motore di chat', '1.1 Costi e cache', '2 Rilascio'])

  const list = await $.command.run({ command: 'mentis', args: 'points' } as never)
  expect(JSON.stringify(list)).toContain('1.1 Costi e cache')
})

test('a forked chat shows its point above the prompt, and resolves it after a confirmation', async ($, on) => {
  const linked = { ...MAP, points: MAP.points.map(p => (p.num === '2' ? { ...p, forkSession: 'forked' } : p)) }
  const files = new Map([
    ['/p/.mentis/points.json', JSON.stringify(linked)],
    ['/p/.mentis/page.json', JSON.stringify({ slug: 'S1', url: 'https://claude.ai/artifact/S1', hash: 'h' })],
    ['/p/.mentis/owner.json', JSON.stringify({ sessionId: 'main', at: Date.now() })],
  ])
  disk(on, files, 'forked')
  on('session.messages', () => ({
    value: [
      { role: 'user', text: '[mentis fork 2] You are the chat for point 2', toolUses: [] },
      { role: 'assistant', text: 'Salviamo in JSON.', toolUses: [] },
    ] as never,
  }))
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  const band = { plugin: 'mentis', component: 'AbovePrompt', surface: 'desktop', props: { hasSurvey: false } } as never
  const ui = await $.ui.mount(band)
  expect(await ui.find({ type: 'Text', text: /Point 2 · Dati/ })).toBeTruthy()
  await $.ui.press({ plugin: 'mentis', key: 'resolve', component: 'AbovePrompt', surface: 'desktop' } as never)
  expect(await ui.find({ type: 'Button', key: 'yes' })).toBeTruthy()
  expect([...files.keys()].some(k => k.startsWith('/p/.mentis/inbox/'))).toBe(false)
  await $.ui.press({ plugin: 'mentis', key: 'yes', component: 'AbovePrompt', surface: 'desktop' } as never)
  const notes = [...files.keys()].filter(k => k.startsWith('/p/.mentis/inbox/')).map(k => JSON.parse(files.get(k)!).action)
  expect(notes).toEqual([{ kind: 'close', id: '2', talk: expect.stringContaining('Salviamo in JSON') }])
  await ui.unmount()
})

test('move and merge: a point keeps its id, the labels follow the tree', async ($, on) => {
  const files = new Map([
    ['/p/.mentis/points.json', JSON.stringify({ ...MAP, points: [...MAP.points, { num: '2.1', title: 'Formato', done: false, closed: false }] })],
    ['/p/.mentis/summaries/1.md', 'Si usa model.fork.'],
    ['/p/.mentis/summaries/2.md', 'Dati in JSON.'],
    ['/p/.mentis/summaries/1.1.md', 'Costi bassi.'],
  ])
  disk(on, files)
  on('model.complete', () => ({ value: { isAnswered: true, text: 'model.fork, dati in JSON.', usage: {} } as never }))
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  // Ids come from the old numbers, so the page keeps its positions.
  let saved = JSON.parse(files.get('/p/.mentis/points.json')!)
  expect(saved.points.map((p: { id: string; parent: string }) => `${p.id}<${p.parent}`)).toEqual(['1<', '1_1<1', '2<', '2_1<2'])
  expect(files.get('/p/.mentis/summaries/1_1.md')).toBe('Costi bassi.')
  expect(files.has('/p/.mentis/summaries/1.1.md')).toBe(false)

  // 2.1 under 1: it keeps its id, its label becomes 1.2.
  expect(JSON.stringify(await $.command.run({ command: 'mentis', args: 'move 2.1 1' } as never))).toContain('under 1')
  saved = JSON.parse(files.get('/p/.mentis/points.json')!)
  expect(saved.points.find((p: { id: string }) => p.id === '2_1')).toMatchObject({ parent: '1', num: '1.2' })
  expect(JSON.stringify(await $.command.run({ command: 'mentis', args: 'move 1 1.2' } as never))).toContain('sub-points')

  // 2 into 1: one point, the summaries joined, 2 gone.
  await $.command.run({ command: 'mentis', args: 'merge 2 1' } as never)
  saved = JSON.parse(files.get('/p/.mentis/points.json')!)
  expect(saved.points.map((p: { num: string; title: string }) => `${p.num} ${p.title}`)).toEqual(['1 Motore di chat', '1.1 Costi', '1.2 Formato'])
  expect(files.get('/p/.mentis/summaries/1.md')).toContain('dati in JSON')
  expect(files.has('/p/.mentis/summaries/2.md')).toBe(false)
})

test('the pace: with no page open the mod checks every 10 seconds, every second once the page shows up', async ($, on) => {
  const files = new Map([
    ['/p/.mentis/points.json', JSON.stringify(MAP)],
    ['/p/.mentis/page.json', JSON.stringify({ slug: 'S1', url: 'https://claude.ai/artifact/S1', hash: 'h' })],
  ])
  disk(on, files)
  const seen: Record<string, any>[] = []
  const docs = artifactDb(on, seen, false)
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })
  const lists = () => seen.filter(a => a.tool === 'mcp__claude-artifacts__db_list' && a.collection === 'actions').length

  await clock.advance(1000)
  const first = lists()
  await clock.advance(5000)
  expect(lists()).toBe(first)
  await clock.advance(5000)
  expect(lists()).toBe(first + 1)

  docs.set('actions/_viewer', { data: { kind: 'viewer' }, version: 1 })
  await clock.advance(10000)
  const fast = lists()
  await clock.advance(3000)
  expect(lists()).toBeGreaterThanOrEqual(fast + 2)
})

test('a point dropped where the page opened a gap lands there', async ($, on) => {
  const files = new Map([
    ['/p/.mentis/points.json', JSON.stringify({ ...MAP, points: [...MAP.points, { num: '2.1', title: 'Formato', done: false, closed: false }] })],
    ['/p/.mentis/page.json', JSON.stringify({ slug: 'S1', url: 'https://claude.ai/artifact/S1', hash: 'h' })],
  ])
  disk(on, files)
  const docs = artifactDb(on)
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })
  await clock.advance(2000)

  // 2.1 dropped under 1, before 1.1: it becomes 1.1.
  docs.set('actions/m1', { data: { kind: 'move', id: '2_1', parent: '1', before: '1_1', at: 1 }, version: 1 })
  await clock.advance(2000)
  const saved = JSON.parse(files.get('/p/.mentis/points.json')!)
  expect(saved.points.map((p: { num: string; title: string }) => `${p.num} ${p.title}`)).toEqual(['1 Motore di chat', '1.1 Formato', '1.2 Costi', '2 Dati'])
})

test('a project mapped before the rename: .mapit/ moves to .mentis/ on load', async ($, on) => {
  const files = new Map([
    ['/p/.mapit/points.json', JSON.stringify(MAP)],
    ['/p/.mapit/summaries/1_1.md', 'Costi bassi.'],
  ])
  disk(on, files)
  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })

  expect(files.has('/p/.mentis/points.json')).toBe(true)
  expect(files.has('/p/.mapit/points.json')).toBe(false)
  expect(JSON.parse(files.get('/p/.mentis/points.json')!).topic).toBe('Piano mentis')
})
