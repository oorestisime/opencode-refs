# opencode-refs

Find the OpenCode session where you worked on a PR, discussed a ticket or shared a link, even if you forgot its title.

In OpenCode Desktop (Rune), open the command palette with **Ctrl+K** (**Cmd+K** on macOS) and choose
**Find session by reference**. Paste a GitHub URL, type `#2291`, `ENG-482` or part of a branch name, then
use the arrow keys and Enter to open a session.

![Rune showing sessions that mention PR #2291 across three projects](docs/desktop.png)

In the terminal, run `/refs` or `/refs ENG-482`. A command with a single match opens the session directly.

![Terminal search for ENG-482 with the project and source of each match](docs/terminal.png)

## Install

Tested with OpenCode 2.6.0. The desktop plugin requires Rune.

```sh
opencode plugin add github:oorestisime/opencode-refs#main
```

This installs the plugin globally and tracks `main`. In Desktop, enable **Session references** when prompted.
Rune requires `server-write` to call the plugin's search RPC.

## What gets indexed

The plugin scans the last 60 days of sessions in the background, then updates the index as you work.
It recognizes GitHub PRs and issues, Linear tickets, Sentry issues, Slack threads, Figma files and PostHog links.
It records the current Git branch when a live session goes idle, skipping the default branch. References from
subagents appear under the parent session.

By default, search includes your prompts, agent replies and references from tools that create or change
something. Choose **Show more** below the results to include read-only tool output and bulk lists in replies.
If those are the only matches, choose **Show matches**. In the terminal, press **Ctrl+A** to include all sources.

The index lives in OpenCode's database. It stores session metadata, reference labels and links, sources and
timestamps. The plugin reads history from your OpenCode server and never contacts the linked services.

## Optional configuration

Linear team keys are learned from links and tool results. To provide keys up front or recognize your own links
and IDs, replace the plugin's entry in `~/.config/opencode/opencode.json` with an object like this:

```jsonc
{
  "plugins": [
    {
      "package": "github:oorestisime/opencode-refs#main",
      "options": {
        "linearTeams": ["ENG"],
        "matchers": [
          { "name": "Notion", "host": "notion.so" },
          { "name": "Incident", "pattern": "INC-(\\d+)", "label": "Incident $1" }
        ]
      }
    }
  ]
}
```

Changes to `matchers` or `linearTeams` trigger a rescan. `backfillDays` sets the initial history window.
The plugin finds the local OpenCode service through `service.json`. For a standalone or remote server, set
`serverUrl` and, if required, `password` in the plugin options.

## Development

Run `npm ci`, `bun test`, `npx tsc -p .` and `npm run typecheck:gui`. OpenCode loads the source directly.
