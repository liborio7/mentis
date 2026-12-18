# Mentis

A discussion map beside the chat, for Claude Code. Start one on a topic or from a document, and Claude lays out the opening points; from then on only you add, move, merge, resolve or delete points, while Claude can only suggest. Each point can be discussed in the main chat or forked into a chat of its own, and resolving a point saves a short summary of what was decided.

The map is an interactive page in the Claude desktop app: drag a point onto another to merge them, next to one to hang it there, zoom into a point to see only its branch. The data lives in `.mentis/` in your project.

## Install

At the prompt of a terminal session:

```
/plugin install mentis --marketplace liborio7/mentis
```

Answer `y` to add the marketplace, then pick a scope.

From a shell:

```bash
claude plugin install mentis --marketplace liborio7/mentis
```

## Use

- `/mentis <topic>`: start a map; Claude lays out the opening points.
- `/mentis from <link, file or name>`: start from a document (a Notion page, a file, a web page).
- `/mentis`: open the map. `/mentis help`: every command for points.
- On a point: `resolve`, `reopen`, `summary`, `add`, `rename`, `delete`, `move`, `merge`, `discuss`, `fork`, `goto`. In the main chat name the point by its number (`/mentis resolve 2.1`); in a point's forked chat the point is that chat's own (`/mentis resolve`).

## License

MIT, see [LICENSE](LICENSE).
