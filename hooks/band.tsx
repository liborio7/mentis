// The band above the prompt of a forked point chat: the point, and a button
// to resolve it (with a confirmation) or reopen it. Clicked by the person, so
// a point is still resolved by them alone.
import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import { pointCommand } from './commands'
import { getAsking, getMap, getOwn, getSummaries, setAsking } from './store'

type $ = EngineInterface

async function say($: $, args: string): Promise<void> {
  await setAsking($, false)
  const out = await pointCommand($, args)
  if (out) $.ui.toast(out.text)
}

/** The band, or undefined outside a forked point chat. */
export async function drawBand($: $, e: RenderInput): Promise<RenderElement | undefined> {
  const id = await getOwn($)
  if (!id) return undefined
  const point = (await getMap($))?.points.find(p => p.id === id)
  if (!point) return undefined
  const { Box, Button, Text } = $.ui.resolve(e)
  const name = `${point.num} · ${point.title}`

  if (point.closed) {
    const hasSummary = !!(await getSummaries($))[id]

    return (
      <Box flexDirection="row" gap={1} alignItems="center">
        <Text dimColor>{`✓ ${name}: resolved${hasSummary ? ', the summary is on the map' : ''}`}</Text>
        <Button key="reopen" plain label="Reopen" onPress={() => void say($, 'reopen')} />
      </Box>
    )
  }
  if (await getAsking($)) {
    return (
      <Box flexDirection="row" gap={1} alignItems="center">
        <Text>{`Resolve ${name} and save its summary?`}</Text>
        <Button key="yes" label="Yes, resolve" onPress={() => void say($, 'resolve')} />
        <Button key="no" plain label="Cancel" onPress={() => void setAsking($, false)} />
      </Box>
    )
  }

  return (
    <Box flexDirection="row" gap={1} alignItems="center">
      <Text dimColor>{`Point ${name}`}</Text>
      <Button key="resolve" plain label="Resolve and summarize" onPress={() => void setAsking($, true)} />
    </Box>
  )
}
