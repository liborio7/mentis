/** Which chat engine answers a point: a tool-less fork of the main thread, or a forked subagent with tools. */
export type EngineId = 'fork' | 'agent'

/**
 * One point of the map. `id` names it for good; `parent` is the id of the
 * point it hangs from ("" for the topic). `num` ("2.1") is only a label,
 * worked out from the tree each time it changes.
 */
export type Point = {
  id: string
  parent: string
  num: string
  title: string
  /** Ticked as resolved, by the person alone. */
  done: boolean
  /** Closed by the person: its chat ended and a summary was saved. */
  closed: boolean
  /** The forked subagent that serves "deepen" for this point, once one ran. */
  agentId?: string
  /** The forked session ("Forka in una nuova chat") that discusses this point, once it linked itself. */
  forkSession?: string
}

/** A point Claude suggested: it waits for the person to add or drop it. */
export type Suggestion = { id: string; title: string; /** the id of the point it would hang from, "" for the topic */ parent: string; why?: string }

export type MapData = {
  topic: string
  points: Point[]
  suggestions: Suggestion[]
  /** True from /mentis until Claude has laid out the opening points: the one time it may add points itself. */
  seeding?: boolean
  /** The id of the point being discussed in the main chat, if any. */
  current?: string
  /** The document the map was laid out from (/mentis da …): a link, a path or a name. */
  source?: string
}

/** The map's page: the artifact that draws the interactive map, under .mentis/page.json. */
export type PageInfo = { slug: string; url: string; hash: string }

/** An opening point Claude lays out, with its sub-points. */
export type SeedPoint = { title: string; children?: SeedPoint[] }

export type Msg = { role: 'user' | 'assistant' | 'note'; text: string; engine?: EngineId; at: number }

declare module 'claude-code' {
  interface PluginState {
    mentis: {
      /** The map as `.mentis/points.json` holds it; null before a topic is set. */
      map: Shaped<MapData | null>
      /** Each opened point's chat, as `.mentis/history/<num>.json` holds it. */
      chats: Shaped<Record<string, Msg[]>>
      /** Each closed point's summary, as `.mentis/summaries/<num>.md` holds it. */
      summaries: Shaped<Record<string, string>>
      /** Points waiting on an answer. */
      busy: Record<string, boolean>
      /** The point new points hang from ("" for the root). */
      selected: string
      /** Which engine the next question of each point goes to. */
      modes: Record<string, EngineId>
      /** The map page's link, or "" before it exists. */
      pageUrl: string
      /** In a forked point chat, that point's number; "" elsewhere. */
      own: string
      /** The fork's band asks "risolvo?" before it resolves. */
      isAsking: boolean
    }
  }
}
