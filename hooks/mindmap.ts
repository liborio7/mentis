// The mind map's drawing: SVG pieces of fixed pixel size, so a node, its
// checkbox and the curves to its children line up whatever the pane does.
// Pure strings: no `$` here.

export const NODE_W = 196
export const ROOT_W = 210
export const CHECK_W = 24
export const ROW_H = 52
export const EDGE_W = 30
const PILL_H = 40

const STYLE = `<style>
.pill{fill:#fff;stroke:#d8d5cc;stroke-width:1.5}
.t{font:12px -apple-system,system-ui,sans-serif;fill:#1f1e1b}
.n{fill:#8a877f}
.root .pill{stroke:#1f1e1b;stroke-width:1.8}.root .t{font-weight:600;font-size:13px}
.sel .pill{stroke:#b8741a;stroke-width:2.6}
.done .pill{stroke:#3b7d3b}.done .t{fill:#8a877f}
.closed .pill{stroke-dasharray:5 3}
.busy{fill:#b8741a}
.edge{fill:none;stroke:#cfccc2;stroke-width:2}
.box{fill:#fff;stroke:#a5a29a;stroke-width:1.5}.tick{fill:none;stroke:#3b7d3b;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
@media (prefers-color-scheme:dark){
.pill{fill:#262522;stroke:#45433d}.t{fill:#eeece5}.n{fill:#a5a29a}
.root .pill{stroke:#eeece5}.sel .pill{stroke:#e0a24a}.done .pill{stroke:#7fc27f}.done .t{fill:#a5a29a}
.busy{fill:#e0a24a}.edge{stroke:#4a4842}.box{fill:#262522;stroke:#6b6963}.tick{stroke:#7fc27f}}
</style>`

const esc = (s: string) =>
  s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c)

/** Up to two lines of about `max` characters, the second cut with an ellipsis. */
function wrap(text: string, max: number): string[] {
  const words = text.split(/\s+/).filter(Boolean)
  const out: string[] = []
  let line = ''
  for (const w of words) {
    if (!line) line = w
    else if ((line + ' ' + w).length <= max) line += ' ' + w
    else {
      out.push(line)
      line = w
      if (out.length === 2) break
    }
  }
  if (line && out.length < 2) out.push(line)
  const cut = out.slice(0, 2)
  const used = cut.join(' ').length
  if (used < text.trim().length || cut.some(l => l.length > max)) {
    const last = cut.length - 1
    cut[last] = `${(cut[last] ?? '').slice(0, max - 1).trimEnd()}…`
  }

  return cut
}

const svg = (w: number, h: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${STYLE}${body}</svg>`

export type PillLook = { num?: string; title: string; isRoot?: boolean; isSelected?: boolean; isDone?: boolean; isClosed?: boolean; isBusy?: boolean }

export function pillSvg(look: PillLook): string {
  const w = look.isRoot ? ROOT_W : NODE_W
  const cls = ['node', look.isRoot && 'root', look.isSelected && 'sel', look.isDone && 'done', look.isClosed && 'closed']
    .filter(Boolean)
    .join(' ')
  const top = (ROW_H - PILL_H) / 2
  const head = look.num ? `${look.num}. ` : ''
  const lines = wrap(`${head}${look.title}`, look.isRoot ? 26 : 27)
  const y0 = lines.length === 1 ? ROW_H / 2 + 4 : ROW_H / 2 - 3
  const text = lines
    .map((l, i) => {
      const body =
        i === 0 && head && l.startsWith(head)
          ? `<tspan class="n">${esc(head)}</tspan>${esc(l.slice(head.length))}`
          : esc(l)

      return `<text class="t" x="16" y="${y0 + i * 15}">${body}</text>`
    })
    .join('')
  const busy = look.isBusy ? `<circle class="busy" cx="${w - 12}" cy="${ROW_H / 2}" r="3.5"/>` : ''

  return svg(
    w,
    ROW_H,
    `<g class="${cls}"><rect class="pill" x="1.5" y="${top}" width="${w - 3}" height="${PILL_H}" rx="${look.isRoot ? 11 : PILL_H / 2}"/>${text}${busy}</g>`,
  )
}

export function checkSvg(isDone: boolean): string {
  const y = ROW_H / 2 - 8
  const tick = isDone ? `<path class="tick" d="M7 ${y + 8.5} L10.5 ${y + 12} L17 ${y + 4.5}"/>` : ''

  return svg(CHECK_W, ROW_H, `<rect class="box" x="4" y="${y}" width="16" height="16" rx="4"/>${tick}`)
}

/** The curves from a parent's middle to each child's middle, children stacked by their heights. */
export function edgesSvg(heights: readonly number[]): string {
  const total = heights.reduce((a, b) => a + b, 0)
  const from = total / 2
  let at = 0
  const paths = heights
    .map(h => {
      const to = at + h / 2
      at += h
      const mid = EDGE_W / 2

      return `<path class="edge" d="M0 ${from} C${mid} ${from} ${mid} ${to} ${EDGE_W} ${to}"/>`
    })
    .join('')

  return svg(EDGE_W, Math.max(total, 1), paths)
}
