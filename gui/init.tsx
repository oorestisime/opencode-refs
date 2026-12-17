// The OpenCode (Rune) desktop GUI: "Find session by reference" in the command palette opens a search dialog over the
// server half's index (src/rpc.ts `search`).
//
// Psychoscript, not a browser: no DOM and no CSS. JSX here lowers to the host's native `ui.*` nodes (lowercase tags are
// node kinds, not HTML), and modules are CommonJS (`require`, `module.exports`). The host compiles this file itself;
// keep to TypeScript it can erase (no `enum`, `namespace` or `<T>x` casts).

const plugin = require("@opencode/plugin")

// The search RPC's shapes, copied from src/rpc.ts (the server half's contract). Kept as a copy so the GUI folder
// depends on nothing outside itself.
type SourceName = "you" | "agent" | "created" | "read"
type RefView = { key: string; kind: string; label: string; url?: string; sources: SourceName[]; list: boolean; last: number }
type SearchResult = {
  sessionID: string
  title: string
  directory: string
  project: string
  updated: number
  via: "ref" | "title"
  matched: RefView[]
  other: RefView[]
}
type SearchOutput = {
  results: SearchResult[]
  hidden: number
  status: { backfill: { state: "idle" | "running" | "done" | "unavailable"; scanned: number; error?: string } }
}

const RPC = "refs"
const DIALOG = "find"
const SOURCES: SourceName[] = ["you", "agent", "created", "read"]
const LIMIT = 40
const DEBOUNCE_MS = 100
/** Tags shown on the row itself; the highlighted row lists the rest. */
const MATCH_LIMIT = 2
const DETAIL_LIMIT = 8
const ROW_HEIGHT = 40

module.exports = plugin.defineWindow((ctx) => {
  const { Server, Dialog, Tabs, I18n } = ctx.services

  const query = ctx.CreateEditor("")
  let output: SearchOutput | undefined
  let shownQuery = ""
  let error: string | undefined
  let active = 0
  // Key the list by answer so a new search starts at the top.
  let answer = 0
  const list = ctx.CreateSignal()

  let timer: number | undefined
  let issued = 0
  let answered = 0
  let submitOnAnswer = 0
  const run = (more = false) => {
    if (more && issued !== answered) return
    clearTimeout(timer)
    const id = ++issued
    timer = setTimeout(async () => {
      const previous = more ? results() : []
      const input = more
        ? { query: query.Text(), sources: SOURCES, lists: true, limit: LIMIT + previous.length }
        : { query: query.Text(), limit: LIMIT }
      // Server.RpcAsync wraps `input` as the route's `{ "input": … }` body itself, and the route answers
      // `{ "output": … }`. Our plugin runs on the app's own server, whatever server this window shows.
      let res: ServerResponse
      try {
        res = await Server.RpcAsync(RPC, "search", input, { server: "local" })
      } catch (e) {
        res = { ok: false, status: 0, text: "", error: String(e) }
      }
      if (id !== issued) return
      answered = id
      if (res.ok && res.json && res.json.output) {
        output = res.json.output as SearchOutput
        shownQuery = input.query
        error = undefined
        // The wider search can rank incidental mentions first. Append new sessions below the direct matches.
        if (previous.length) {
          const seen = new Set(previous.map((r) => r.sessionID))
          output.results = previous.concat(output.results.filter((r) => !seen.has(r.sessionID)))
        }
        active = previous.length < output.results.length ? previous.length : 0
        answer++
        if (submitOnAnswer === id && output.results.length) return open(output.results[active])
      } else {
        output = undefined
        error = (res.json && res.json.message) || res.error || `HTTP ${res.status} ${res.text}`.trim()
      }
      list.Fire()
    }, DEBOUNCE_MS)
  }

  const reset = () => {
    clearTimeout(timer)
    issued++ // drops any answer still on its way
    output = undefined
    shownQuery = ""
    error = undefined
    active = 0
    answer++
    query.SetText("")
  }

  query.Changed.Connect(() => {
    if (Dialog.IsOpen(DIALOG)) run()
  })

  const results = () => (output ? output.results : [])

  const move = (delta: number) => {
    const count = results().length
    if (!count) return
    const next = Math.min(Math.max(active + delta, 0), count - 1)
    if (next === active) return
    active = next
    list.Fire()
  }
  // The field hands Up and Down to us (its `keys`); Enter arrives as its `onSubmit`.
  query.KeyPressed.Connect((key) => {
    if (key === "ArrowDown") move(1)
    if (key === "ArrowUp") move(-1)
  })

  const open = (result: SearchResult | undefined) => {
    if (!result) return
    const tab = Tabs.Open({ server: "local", sessionId: result.sessionID, focus: true })
    if (tab == null) {
      error = I18n.T("dialog.openFailed")
      list.Fire()
      return
    }
    Dialog.Close()
    reset()
  }

  const showMore = () => {
    run(true)
    query.Focus()
  }

  // Where a reference was found, in the source order above.
  const ordered = (item: RefView) => SOURCES.filter((s) => item.sources.includes(s))
  const found = (item: RefView) => {
    const where = I18n.List(ordered(item).map((s) => I18n.T(`source.${s}.label`)))
    return I18n.T(item.list ? "tag.found.list" : "tag.found", { where })
  }

  // ---- Views ---------------------------------------------------------------------------------------------------

  /** A reference as a small tag; a matched one also says, faintly, where it was found. */
  const Tag = (props: { item: RefView; match?: boolean }) => {
    const where = props.match
      ? ordered(props.item)
          .map((s) => I18n.T(`source.${s}`).toLowerCase())
          .concat(props.item.list ? [I18n.T("tag.list")] : [])
          .join(" · ")
      : ""
    return (
      <row
        key={props.item.key}
        h={18}
        px={5}
        gap={6}
        radius={4}
        align="center"
        fill="bg-base"
        border="border-base"
        help={found(props.item)}
      >
        <text size={11} noWrap color={props.match ? "text-chrome" : "text-muted"}>
          {props.item.label}
        </text>
        {where ? (
          <text size={11} noWrap color="text-muted">
            {where}
          </text>
        ) : null}
      </row>
    )
  }

  const More = (props: { count: number }) => (
    <text size={11} noWrap tabular color="text-chrome">
      {`+${props.count}`}
    </text>
  )

  const Row = (props: { result: SearchResult; index: number }) => {
    const r = props.result
    const on = props.index === active
    const meta = on ? "text-chrome" : "text-muted"
    const rest = [...r.matched.slice(MATCH_LIMIT), ...r.other]
    const detail = rest.slice(0, DETAIL_LIMIT)
    return (
      <option
        key={`row-${r.sessionID}`}
        direction="col"
        selected={on}
        fill={on ? "accent-subtle" : undefined}
        label={r.title}
        w="full"
        minH={ROW_HEIGHT}
        pl={8}
        pr={12}
        py={6}
        gap={4}
        radius={6}
        justify="center"
        onHover={(e) => {
          if (e.entered && active !== props.index) {
            active = props.index
            list.Fire()
          }
        }}
        onPress={() => open(r)}
      >
        <row w="full" gap={8} align="center">
          <box w={16} h={16} radius={4} center fill="surface-3" border="avatar-ring">
            <text size={10} weight="semibold" noWrap color="text-chrome">
              {(r.project[0] || "?").toUpperCase()}
            </text>
          </box>
          <text truncate shrink minW={0} color="text-chrome">
            {r.title}
          </text>
          <text noWrap color={meta}>
            {r.project}
          </text>
          <row gap={4} align="center" shrink minW={0} clip>
            {r.matched.slice(0, MATCH_LIMIT).map((item) => (
              <Tag item={item} match />
            ))}
            {r.matched.length > MATCH_LIMIT ? <More count={r.matched.length - MATCH_LIMIT} /> : null}
          </row>
          <spacer />
          <text size={11} noWrap tabular color={meta}>
            {ago(r.updated)}
          </text>
        </row>
        {on && detail.length > 0 ? (
          <row w="full" pl={24} gap={4} wrap align="center">
            {detail.map((item) => (
              <Tag item={item} />
            ))}
            {rest.length > DETAIL_LIMIT ? <More count={rest.length - DETAIL_LIMIT} /> : null}
          </row>
        ) : null}
      </option>
    )
  }

  // The search field is the dialog's header, as in the app's own search dialogs.
  const SearchBar = () => (
    <row key="search" w="full" h={52} px={16} gap={8} align="center">
      <icon size={16} color="icon-weak">
        magnifying-glass
      </icon>
      <field
        key="query"
        editor={query}
        variant="bare"
        placeholder={I18n.T("dialog.placeholder")}
        label={I18n.T("dialog.placeholder")}
        keys={["ArrowUp", "ArrowDown"]}
        onSubmit={() => {
          // A fast paste + Enter can land before the debounced search even starts.
          if (answered !== issued) submitOnAnswer = issued
          else open(results()[active])
        }}
        grow={1}
        shrink
        minW={0}
      />
    </row>
  )

  const Results = () => {
    const rows = results()
    const backfill = output ? output.status.backfill : undefined
    const hidden = output ? output.hidden : 0
    return (
      <col key="results" w="full" grow={1} minH={0}>
        {error ? (
          <text px={12} py={8} color="status-danger">
            {error}
          </text>
        ) : null}
        {rows.length > 0 ? (
          <text size={12} px={18} pt={10} pb={2} color="text-muted">
            {shownQuery.trim() ? I18n.T("dialog.results") : I18n.T("dialog.recent")}
          </text>
        ) : null}
        {rows.length > 0 ? (
          <listbox key={`list-${answer}`} label={I18n.T("dialog.results")} w="full" grow={1} minH={0}>
            <virtualList
              key="session-rows"
              w="full"
              grow={1}
              minH={0}
              px={6}
              pb={8}
              count={rows.length}
              estimatedRowHeight={ROW_HEIGHT}
              version={`${answer}:${active}`}
              rowKey={(i) => rows[i].sessionID}
              renderRow={(i) => <Row result={rows[i]} index={i} />}
              scrollToIndex={active}
            />
          </listbox>
        ) : null}
        {output && rows.length === 0 ? (
          <col w="full" grow={1} minH={120} gap={8} center>
            <text color="text-muted">{I18n.T(hidden ? "dialog.indirect" : "dialog.empty")}</text>
            {hidden ? <button key="show-more" text={I18n.T("dialog.showMatches")} onPress={showMore} /> : null}
          </col>
        ) : null}
        {rows.length > 0 && hidden > 0 ? (
          <row px={12} py={8}>
            <button
              key="show-more"
              variant="outline"
              text={I18n.T("dialog.showMore")}
              help={I18n.T("dialog.showMore.hint")}
              onPress={showMore}
            />
          </row>
        ) : null}
        {backfill && backfill.state === "running" ? (
          <text px={18} py={8} color="text-muted">
            {I18n.T("dialog.indexing", { count: backfill.scanned })}
          </text>
        ) : null}
        {backfill && backfill.error ? (
          <text px={18} py={8} color="status-danger">
            {I18n.T("dialog.broken", { error: backfill.error })}
          </text>
        ) : null}
      </col>
    )
  }

  ctx.AddDialog({
    id: DIALOG,
    title: I18n.T("dialog.title"),
    size: "large",
    render: (view) => (
      <col w="full" h="full">
        {view.Memo("search", query.Version(), () => (
          <SearchBar />
        ))}
        <divider />
        {view.Memo("results", list.Version(), () => (
          <Results />
        ))}
      </col>
    ),
    onDismiss: reset,
  })

  ctx.AddCommand({
    id: "find",
    title: I18n.T("command.find"),
    description: I18n.T("command.find.description"),
    keywords: "pr pull request linear ticket sentry reference link session search find",
    group: "Session",
    run: () => {
      reset()
      Dialog.Open(DIALOG)
      list.Fire()
      run()
    },
  })
})

function ago(time: number) {
  const minutes = Math.round((Date.now() - time) / 60_000)
  if (minutes < 1) return "Just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}
