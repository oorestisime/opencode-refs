// Terminal: `/refs [query]` (and a palette command) to find a session by the PRs, tickets and links it touched.
// It fetches the index once per open and matches locally with the same code as the desktop dialog.
import { Plugin } from "@opencode/plugin/tui"
import { DEFAULT_SOURCES, SOURCES, type Source } from "./refs.js"
import { SessionRefs, type AllOutput, type SearchResult } from "./rpc.js"
import { searchDocs } from "./search.js"

const SHORT: Record<Source, string> = { you: "you", agent: "agent", created: "created", read: "read" }

export default Plugin.define({
  id: "refs.tui",
  setup(context) {
    async function find(initial?: string, all = false, jump = true) {
      let index: AllOutput
      try {
        index = (await context.client
          .rpc(SessionRefs)
          .all(all ? { sources: [...SOURCES], lists: true } : {})) as AllOutput
      } catch (error) {
        context.ui.toast.show({ title: "Session references", message: String(error), variant: "error" })
        return
      }

      if (index.status.backfill.error) {
        context.ui.toast.show({
          title: "opencode-refs: indexing isn't working",
          message: `${index.status.backfill.error} Results may be missing. For a remote or standalone server, set serverUrl and password in the plugin options.`,
          variant: "warning",
          duration: 8000,
        })
      }

      const sources: Source[] = all ? [...SOURCES] : [...DEFAULT_SOURCES]
      const options = { linearTeams: index.linearTeams, matchers: index.matchers }
      const run = (query: string) =>
        searchDocs(index.docs, { query, sources, lists: all, limit: 500 }, options).results

      const describe = (result: SearchResult, query: string) => {
        const shown = query.trim() ? result.matched : result.matched.slice(0, 3)
        const tags = shown.map((r) => `${r.label} (${r.sources.map((s) => SHORT[s]).join(", ")})`)
        const more = result.matched.length - shown.length + (query.trim() ? 0 : result.other.length)
        return [result.project, ...tags].join(" · ") + (more > 0 ? ` +${more}` : "")
      }

      // One option per session; the dialog filters them through `search` on every keystroke.
      const option = (result: SearchResult, query: string) => ({
        title: result.title,
        value: result.sessionID,
        description: describe(result, query),
        footer: ago(result.updated),
      })

      const start = run(initial ?? "")
      // `/refs PRO-999` with exactly one hit goes straight there.
      if (jump && initial?.trim() && start.length === 1) return open(start[0].sessionID)

      const byID = new Map(run("").concat(start).map((r) => [r.sessionID, r]))
      const pool = [...byID.values()].map((r) => option(r, ""))
      const poolByID = new Map(pool.map((o) => [o.value, o]))

      let current = initial
      const selection = context.ui.dialog.select({
        title: all ? "Find session by reference · all sources" : "Find session by reference",
        placeholder: initial?.trim() || "PR link, #number, Linear ID, or text",
        options: pool,
        search: (query) => {
          const q = query.trim() ? query : (initial ?? "")
          current = q
          return run(q)
            .map((r) => {
              const base = poolByID.get(r.sessionID)
              return base ? { ...base, description: describe(r, q) } : option(r, q)
            })
        },
        actions: [
          {
            bind: "ctrl+a",
            title: all ? "Default sources" : "All sources",
            selection: "none",
            onTrigger: () => {
              context.ui.dialog.clear()
              void find(current, !all, false)
            },
          },
        ],
      })
      context.ui.dialog.set({ size: "large" })
      const chosen = await selection
      if (chosen) open(chosen)
    }

    function open(sessionID: string) {
      if (context.ui.tabs.enabled()) context.ui.tabs.focus(sessionID)
      else context.ui.router.navigate({ type: "session", sessionID })
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "refs.find",
          title: "Find session by reference",
          group: "Session",
          palette: true,
          slash: { name: "refs", arguments: true },
          run: (input?: string) => void find(input),
        },
      ],
    }))
  },
})

function ago(time: number) {
  const minutes = Math.round((Date.now() - time) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}
