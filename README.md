# FreshRSS Bridge

An Obsidian plugin that bridges your [FreshRSS](https://freshrss.org/) instance into your notes using template variables. Designed around the **star = "I actually read this"** workflow used with mobile clients like [Capy Reader](https://capyreader.com/): since swiping articles away also marks them read, the star is the one deliberate gesture that proves you truly read a piece.

Companion to [obsidian-ttrss](https://github.com/alexanderjfink/obsidian-ttrss), reimagined for FreshRSS via its Google Reader-compatible API.

## Features

- `{{freshrss:starred}}` — everything currently starred
- `{{freshrss:starred-yesterday}}` — articles starred yesterday (the daily "actually read" log)
- `{{freshrss:starred-today}}` — articles starred today
- `{{freshrss:starred-week}}` — articles starred in the last 7 days
- `{{freshrss:starred-month}}` — articles starred in the last 30 days
- `{{freshrss:unread}}` — all currently unread articles

Optional **unstar-after-pull**: after inserting starred articles, the star is removed from FreshRSS, turning the star into a one-shot "log this to Obsidian" gesture in Capy Reader.

## Requirements

- A FreshRSS instance with the Google Reader API enabled and an API password set
  (FreshRSS → your user → Settings → API; use the `/api/greader.php` address with your username and **API password**)
- For mobile reading: any Google Reader-compatible client (Capy Reader, ReadYou, …)

## Installation

### Manual Install

1. Run `npm install && npm run build`
2. Copy `main.js`, `manifest.json`, and (optionally) `styles.css` into `<vault>/.obsidian/plugins/obsidian-freshrss/`
3. Enable the plugin in Obsidian settings

## Configuration

Open **Settings → FreshRSS Bridge** and configure:

- **FreshRSS URL** — e.g. `https://freshrss.inhibitor.cloud`
- **Username** and **API password** — from the FreshRSS API settings page (not your web login password)
- **Article template** — e.g. `- [{{title}}]({{url}})`
- **Periodic Notes folder** — e.g. `Daily Notes/`, if you want template variables auto-processed when daily notes are created

### Template Variables

Use these in your Core Templates or Periodic Notes templates:

| Variable | Meaning |
| --- | --- |
| `{{freshrss:starred}}` | All currently starred articles |
| `{{freshrss:starred-yesterday}}` | Articles starred yesterday |
| `{{freshrss:starred-today}}` | Articles starred today |
| `{{freshrss:starred-week}}` | Starred in the last 7 days |
| `{{freshrss:starred-month}}` | Starred in the last 30 days |
| `{{freshrss:unread}}` | All unread articles |

### Article Template Variables

Use these in the article template setting:

| Variable | Meaning |
| --- | --- |
| `{{title}}` | Article title |
| `{{url}}` | Article URL |
| `{{feedTitle}}` | Feed name |
| `{{publishedDate}}` | Publication date (YYYY-MM-DD) |
| `{{starredDate}}` | Date you starred (i.e. read) the article (YYYY-MM-DD) |
| `{{excerpt}}` | Short plain-text excerpt |

### Example Daily Note Template

```markdown
## What I actually read yesterday

{{freshrss:starred-yesterday}}

## Still unread

{{freshrss:unread}}
```

## Commands

Open the Command Palette (`Cmd/Ctrl+P`) and type "FreshRSS":

- Insert starred articles
- Insert articles starred yesterday / today / last week / last month
- Insert unread articles
- Test FreshRSS connection

## How it works

The plugin talks to FreshRSS's Google Reader-compatible API (`/api/greader.php`) with the `GoogleLogin` auth header, fetches the `user/-/state/com.google/starred` stream, and filters by the `timestampUsec` each item carries — which, for the starred stream, reflects **when the star was applied**, not when the article was published. That timestamp drives the yesterday/today/week/month windows.

The "unstar after pull" option uses `edit-tag` with `r=user/-/state/com.google/starred` to remove the star after the articles are inserted, so your starred queue doubles as the "to be logged to Obsidian" inbox.

## Notes

- All requests use Obsidian's `requestUrl` (bypasses CORS restrictions).
- The API password is stored in Obsidian's plugin data on this device — treat it like any local credential.

## Security

The plugin only makes requests to your configured FreshRSS URL with your API credentials. Nothing else is sent anywhere.

## License

MIT
