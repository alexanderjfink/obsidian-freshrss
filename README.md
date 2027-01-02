# FreshRSS Bridge

An Obsidian plugin that bridges your [FreshRSS](https://freshrss.org/) instance into your notes using template variables. Designed around the **star = "I actually read this"** workflow used with mobile clients like [Capy Reader](https://capyreader.com/): since swiping articles away also marks them read, the star is the one deliberate gesture that proves you truly read a piece.

Companion to [obsidian-ttrss](https://github.com/alexanderjfink/obsidian-ttrss), reimagined for FreshRSS via its Google Reader-compatible API.

## Features

- `{{freshrss:starred}}` — everything currently starred
- `{{freshrss:starred-new}}` — starred since the last pull (the daily "actually read" log)
- `{{freshrss:starred-backlog}}` — backlog of starred articles not yet pulled since the last pull
- `{{freshrss:unread}}` — all currently unread articles
- Optional **unstar-after-pull**: after pulling, the star is removed from FreshRSS, turning the star into a one-shot "log this to Obsidian" gesture in Capy Reader.
- Test-connection button right in the settings tab, with actionable error messages.

## How "starred since last pull" works

FreshRSS does not store *when* you starred an article (its Google Reader API only exposes crawl and publication dates), so date-window filters like "starred yesterday" aren't reliably possible. Instead, this plugin keeps a local ledger of every starred article it has pulled (stored in the plugin's `data.json`). `{{freshrss:starred-new}}` and `{{freshrss:starred-backlog}}` return starred articles not yet in that ledger — i.e. the backlog of what you starred since the last successful pull. In a daily-note cadence, that is effectively "what I actually read yesterday." The ledger survives restarts. The starred feed is ordered by FreshRSS crawl time rather than star time, so the plugin scans up to 1000 starred items before filtering to unpulled ones (then caps the list at the configured article limit). `{{freshrss:starred}}` is a read-only view and does not mark anything as pulled; only `starred-new`/`starred-backlog` update the ledger. If you need to pull old starred articles again, run the **Reset pulled-stars ledger** command. All variables in a note are evaluated against the same ledger snapshot, then the ledger is updated once, so including both does not double-consume the ledger.

Template files are never expanded automatically: the core Templates folder, Templater's template folder, the core Daily Notes template file, and any folders listed under **Protected folders** in settings are skipped.

## Requirements

- A FreshRSS instance with the Google Reader API enabled and an API password set
  (FreshRSS → your user → Settings → API; use the `/api/greader.php` address with your username and **API password**)
- For mobile reading: any Google Reader-compatible client (Capy Reader, ReadYou, …)

## Installation

### Manual Install

1. Run `npm install && npm run build`
2. Copy `main.js`, `manifest.json` into `<vault>/.obsidian/plugins/obsidian-freshrss/`
3. Enable the plugin in Obsidian settings

### Via BRAT

Add `alexanderjfink/obsidian-freshrss` as a beta plugin.

## Configuration

Open **Settings → FreshRSS Bridge** and configure:

- **FreshRSS URL** — e.g. `https://freshrss.inhibitor.cloud`
- **Username** and **API password** — from the FreshRSS API settings page (not your web login password)
- **Article template** — e.g. `- [{{title}}]({{url}})`
- **Unstar after pull** — optional; consumes stars so the starred queue doubles as your "to log" inbox
- **Periodic Notes folder** — e.g. `Daily Notes/`, if you want template variables auto-processed when daily notes are created
- **Protected folders** — template folders to leave untouched by automatic expansion (one path per line)

Use the **test button** next to the API password field to verify connectivity with detailed diagnostics.

### Template Variables

Use these in your Core Templates or Periodic Notes templates:

| Variable | Meaning |
| --- | --- |
| `{{freshrss:starred}}` | All currently starred articles |
| `{{freshrss:starred-new}}` | Starred since the last pull |
| `{{freshrss:starred-backlog}}` | Backlog of starred articles since the last pull |
| `{{freshrss:unread}}` | All unread articles |

### Article Template Variables

Use these in the article template setting:

| Variable | Meaning |
| --- | --- |
| `{{title}}` | Article title |
| `{{url}}` | Article URL |
| `{{feedTitle}}` | Feed name |
| `{{publishedDate}}` | Publication date (YYYY-MM-DD) |
| `{{crawledDate}}` | Date FreshRSS fetched the article (YYYY-MM-DD) |
| `{{excerpt}}` | Short plain-text excerpt |

### Example Daily Note Template

```markdown
## What I actually read

{{freshrss:starred-new}}
```

## Commands

Open the Command Palette (`Cmd/Ctrl+P`) and type "FreshRSS":

- Insert starred articles
- Insert newly starred articles (since last pull)
- Insert starred backlog
- Insert unread articles
- Test FreshRSS connection
- Reset pulled-stars ledger (re-allow starred articles)

## Notes

- All requests use Obsidian's `requestUrl` (bypasses CORS restrictions).
- The API password and the seen-IDs ledger are stored locally in your vault's plugin data.
- Endpoint paths (`subscription/list`, `stream/contents`, `edit-tag`, `token`) were verified against FreshRSS's `greader.php` source.

## License

MIT
