// Map UI: the map pane (a tree, root on the left) and one pane per point.
import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import type { MapData, Msg, Point } from '../types'
import {
  acceptSuggestion,
  addPoint,
  ask,
  begin,
  closePoint,
  dropSuggestion,
  openPoint,
  reopenPoint,
  setEngine,
  toggleDone,
} from './actions'
import {
  byNum,
  getBusy,
  getChats,
  getMap,
  getModes,
  getPageUrl,
  getSelected,
  getSummaries,
  setSelected,
} from './store'
import { CHECK_W, EDGE_W, NODE_W, ROOT_W, ROW_H, checkSvg, edgesSvg, pillSvg } from './mindmap'

type $ = EngineInterface

export async function drawMap($: $, e: RenderInput): Promise<RenderElement> {
  const { Box, Text, Button, Input } = $.ui.resolve(e)
  const map = await getMap($)

  if (!map) {
    return (
      <Box flexDirection="column" gap={1}>
        <Text dimColor>No map in this project yet.</Text>
        <Input key="topic" label="Topic" placeholder="What are we discussing?" submitLabel="Start" onSubmit={v => begin($, v)} />
      </Box>
    )
  }

  // Where the interactive page exists, the map lives there: this pane only points to it.
  const pageUrl = await getPageUrl($)
  if (pageUrl && e.surface !== 'terminal') {
    const { Link } = $.ui.resolve(e)
    const done = map.points.filter(p => p.done).length
    const current = map.points.find(p => p.id === map.current)

    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>{map.topic}</Text>
        <Text dimColor>
          {map.seeding && map.points.length === 0
            ? 'Claude is laying out the opening points…'
            : `${map.points.length} points · ${done} resolved${current ? ` · discussing: ${current.num}` : ''}`}
        </Text>
        <Link href={pageUrl} label="Open the interactive map" />
        <Text dimColor>Drag the points where you like; click one for its actions. Actions reach this session in a second or two.</Text>
      </Box>
    )
  }

  const busy = await getBusy($)
  const selected = await getSelected($)
  const points = [...map.points].sort(byNum)
  const ids = new Set(points.map(p => p.id))
  // "0" is the topic; a point's children by its id.
  const kidsOf = (id: string) => points.filter(p => (id === '0' ? p.parent === '' : p.parent === id))

  const table = $.ui.resolve(e)
  // The terminal's table answers Svg with an empty stand-in: go by the surface.
  const Svg = e.surface !== 'terminal' && 'Svg' in table ? table.Svg : undefined
  const isNow = (p: Point) => ({
    num: p.num,
    title: p.title,
    isSelected: p.id === selected,
    isDone: p.done,
    isClosed: p.closed,
    isBusy: !!busy[p.id],
  })

  // A real mind map where the surface draws SVG: root on the left, curves to
  // the children, each node a pill. Each pill and each checkbox is a Button.
  const heightOf = (id: string): number => {
    const kids = kidsOf(id)

    return kids.length ? kids.reduce((sum, k) => sum + heightOf(k.id), 0) : ROW_H
  }
  const branch = (id: string, nodeEl: RenderElement): RenderElement => {
    const kids = kidsOf(id)
    if (!Svg || kids.length === 0) return nodeEl

    return (
      <Box key={`t-${id}`} flexDirection="row" alignItems="center">
        {nodeEl}
        <Svg source={edgesSvg(kids.map(k => heightOf(k.id)))} alt="" width={EDGE_W} height={heightOf(id)} />
        <Box flexDirection="column">{kids.map(k => branch(k.id, pill(k)))}</Box>
      </Box>
    )
  }
  const pill = (p: Point): RenderElement =>
    Svg ? (
      <Box key={`nb-${p.id}`} flexDirection="row" alignItems="center">
        <Button key={`done-${p.id}`} plain label={p.done ? `Reopen ${p.num}` : `Resolve ${p.num}`} onPress={() => toggleDone($, p.id)}>
          <Svg source={checkSvg(p.done)} alt={p.done ? 'risolto' : 'non risolto'} width={CHECK_W} height={ROW_H} />
        </Button>
        <Button key={`open-${p.id}`} plain label={`${p.num}. ${p.title}`} onPress={() => openPoint($, p.id)}>
          <Svg source={pillSvg(isNow(p))} alt={`${p.num}. ${p.title}`} width={NODE_W} height={ROW_H} />
        </Button>
      </Box>
    ) : (
      <Text key={`x-${p.id}`}>{p.num}</Text>
    )

  // The terminal draws no SVG: an indented tree of text there.
  const node = (p: Point): RenderElement => {
    const kids = kidsOf(p.id)

    return (
      <Box key={`n-${p.id}`} flexDirection="row" alignItems="flex-start">
        <Box flexDirection="row" gap={1}>
          <Button key={`done-${p.id}`} plain label={p.done ? '☑' : '☐'} onPress={() => toggleDone($, p.id)} />
          <Button key={`open-${p.id}`} plain dimColor={p.closed} onPress={() => openPoint($, p.id)}>
            <Text bold={p.id === selected} strikethrough={p.done}>
              {`${p.num}. ${p.title}`}
            </Text>
            {busy[p.id] ? <Text dimColor> …</Text> : null}
            {p.closed ? <Text dimColor> (resolved)</Text> : null}
          </Button>
        </Box>
        {kids.length > 0 && (
          <Box flexDirection="column" marginLeft={1}>
            {kids.map(k => (
              <Box key={`b-${k.id}`} flexDirection="row">
                <Text dimColor>─ </Text>
                {node(k)}
              </Box>
            ))}
          </Box>
        )}
      </Box>
    )
  }

  const top = kidsOf('0')
  const rootEl = Svg ? (
    <Button key="root" plain label={map.topic} onPress={() => setSelected($, '')}>
      <Svg source={pillSvg({ title: map.topic, isRoot: true, isSelected: !selected })} alt={map.topic} width={ROOT_W} height={ROW_H} />
    </Button>
  ) : (
    <Text bold>{map.topic}</Text>
  )
  const mapEl = Svg ? (
    branch('0', rootEl)
  ) : (
    <Box flexDirection="row" alignItems="flex-start">
      {rootEl}
      {top.length > 0 && (
        <Box flexDirection="column" marginLeft={1}>
          {top.map(k => (
            <Box key={`b-${k.id}`} flexDirection="row">
              <Text dimColor>─ </Text>
              {node(k)}
            </Box>
          ))}
        </Box>
      )}
    </Box>
  )
  const resolved = points.filter(p => p.done).length

  return (
    <Box flexDirection="column" gap={1}>
      <Box overflowX="scroll">{mapEl}</Box>
      {map.seeding && points.length === 0 ? (
        <Text dimColor>Claude is laying out the opening points…</Text>
      ) : (
        <Text dimColor>{`${resolved} of ${points.length} resolved`}</Text>
      )}
      {suggestions($, e, map)}
      <Box flexDirection="column">
        <Input
          key={`new-${points.length}`}
          placeholder={selected && ids.has(selected) ? `New point under ${points.find(p => p.id === selected)?.num}` : 'New point'}
          submitLabel="Add"
          onSubmit={v => addPoint($, v, selected && ids.has(selected) ? selected : '')}
        />
        {selected && ids.has(selected) ? (
          <Button key="to-root" plain dimColor label="Add at the top" onPress={() => setSelected($, '')} />
        ) : null}
      </Box>
    </Box>
  )
}

function suggestions($: $, e: RenderInput, map: MapData): RenderElement | null {
  const { Box, Text, Button } = $.ui.resolve(e)
  if (map.suggestions.length === 0) return null

  return (
    <Box flexDirection="column">
      <Text dimColor>Suggested by Claude</Text>
      {map.suggestions.map(s => (
        <Box key={`s-${s.id}`} flexDirection="row" gap={1}>
          <Text>{`${s.title}${s.parent ? ` (under ${map.points.find(p => p.id === s.parent)?.num ?? '?'})` : ''}`}</Text>
          <Button key={`ok-${s.id}`} label="Add" onPress={() => acceptSuggestion($, s.id)} />
          <Button key={`no-${s.id}`} plain dimColor label="Dismiss" onPress={() => dropSuggestion($, s.id)} />
        </Box>
      ))}
    </Box>
  )
}

function row(m: Msg): string {
  if (m.role === 'user') return `**You:** ${m.text}`
  if (m.role === 'assistant') return `**Claude**${m.engine === 'agent' ? ' _(with tools)_' : ''}: ${m.text}`

  return `_${m.text}_`
}

export async function drawPoint($: $, e: RenderInput, id: string): Promise<RenderElement> {
  const { Box, Text, Button, Input, Markdown } = $.ui.resolve(e)
  const point = (await getMap($))?.points.find(p => p.id === id)
  if (!point) return <Text dimColor>This point is gone.</Text>

  const history = (await getChats($))[id] ?? []
  const summary = (await getSummaries($))[id]
  const isBusy = !!(await getBusy($))[id]
  const mode = (await getModes($))[id] ?? 'fork'

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="row" gap={1} flexWrap="wrap">
        {!point.closed && (
          <Button
            key="mode"
            plain
            label={mode === 'fork' ? 'Quick' : 'With tools'}
            onPress={() => setEngine($, id, mode === 'fork' ? 'agent' : 'fork')}
          />
        )}
        {point.closed ? (
          <Button key="reopen" label="Reopen" onPress={() => reopenPoint($, id)} />
        ) : (
          <Button key="close" label="Resolve and summarize" onPress={() => void closePoint($, id)} />
        )}
      </Box>
      {summary ? (
        <Box flexDirection="column" borderStyle="round" paddingX={1}>
          <Text dimColor>Summary</Text>
          <Markdown text={summary} />
        </Box>
      ) : null}
      {history.length === 0 && !point.closed ? (
        <Text dimColor>
          {mode === 'fork'
            ? 'Point chat: a fork of the main chat answers, without tools.'
            : 'With tools: a subagent that can read files answers.'}
        </Text>
      ) : null}
      {history.slice(-40).map((m, i) => (
        <Markdown key={`m-${i}`} text={row(m)} dimColor={m.role === 'note'} />
      ))}
      {isBusy ? <Text dimColor>Claude is answering…</Text> : null}
      {!point.closed && (
        <Input
          key={`ask-${id}-${history.length}`}
          placeholder={mode === 'fork' ? 'Ask about this point' : 'Ask, with tools'}
          submitLabel="Send"
          rows={2}
          autoFocus
          // The quick fork answers in seconds: its press awaits it. A subagent may
          // take minutes, past a handler's budget, so its press does not wait.
          onSubmit={v => (mode === 'fork' ? ask($, id, v) : void ask($, id, v))}
        />
      )}
    </Box>
  )
}
