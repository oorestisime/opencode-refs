import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import { branchRefs, classifyTool, extractRefs, inputText, isList, learnTeams, type CustomMatcher, type Options, type Ref, type Source } from "./refs.js"
import { SessionRefs, type AllOutput, type SearchInput, type SearchOutput, type StatusOutput } from "./rpc.js"
import { merge, searchDocs, views, type Mention, type SessionDoc } from "./search.js"

// ---------------------------------------------------------------------------------------------------------------------
// Stored shapes (plugin storage, i.e. the `kv` table in opencode.db under this plugin's prefix)
//
//   s:<rootSessionID>  SessionDoc   one per top-level session; subagent mentions are folded into their root
//   c:<sessionID>      Cursor       last message indexed for that (root or child) session
//   v                  number       bumped on every write so other plugin instances know to reload
//   lock               Lock         which instance runs the backfill
//   backfill           Backfill     backfill progress
// ---------------------------------------------------------------------------------------------------------------------

type Cursor = { last?: string; root: string }
type Lock = { owner: string; at: number }
type Backfill = { done: boolean; scanned: number; total?: number; error?: string }

type Message = {
  id: string
  type: string
  time: { created: number; completed?: number }
  text?: string
  command?: string
  output?: { output?: string }
  content?: Array<{
    type: string
    text?: string
    name?: string
    state?: { status: string; input?: unknown; content?: Array<{ type: string; text?: string }> }
  }>
}

type SessionInfo = {
  id: string
  parentID?: string
  projectID?: string
  title?: string
  location?: { directory?: string }
  time: { created: number; updated: number }
}

const LOCK_TTL = 90_000
const MESSAGE_PAGE = 100
/** Upper bound of messages read per session per pass, so one enormous session can't stall indexing. */
const MESSAGE_CAP = 5_000

export default Plugin.define({
  id: "refs",
  async setup(ctx) {
    const opts = ctx.options as {
      linearTeams?: string[]
      matchers?: CustomMatcher[]
      backfillDays?: number
      serverUrl?: string
      password?: string
    }
    const matchers = (Array.isArray(opts.matchers) ? opts.matchers : []).filter(
      (m) => m && typeof m.name === "string" && (typeof m.host === "string" || typeof m.pattern === "string"),
    )
    // Linear team keys: the ones configured, plus the ones learned from Linear links and tool results.
    const configured = new Set((opts.linearTeams ?? []).map((t) => t.toUpperCase()))
    const learned = new Set<string>(((await ctx.storage.get("teams")) as string[] | undefined) ?? [])
    let teamsChanged = false
    const refOptions: Options = { linearTeams: [...configured, ...learned], matchers }
    // Other plugin instances (one per open project) learn too; pick up what they saved.
    const syncTeams = async () => {
      const saved = ((await ctx.storage.get("teams")) as string[] | undefined) ?? []
      let grew = false
      for (const key of saved) if (!learned.has(key)) (learned.add(key), (grew = true))
      if (grew) (refOptions as { linearTeams: string[] }).linearTeams = [...configured, ...learned]
    }
    const learn = (text: string) => {
      for (const key of learnTeams(text)) {
        if (configured.has(key) || learned.has(key)) continue
        learned.add(key)
        teamsChanged = true
        ;(refOptions as { linearTeams: string[] }).linearTeams = [...configured, ...learned]
      }
    }
    const backfillDays = typeof opts.backfillDays === "number" ? opts.backfillDays : 60
    const instance = Math.random().toString(36).slice(2)
    const controller = new AbortController()
    const signal = controller.signal

    // -- HTTP access to this server, for reading message history (not exposed on the plugin context) --------------
    const http = await connect(opts)

    async function api<T>(path: string): Promise<T> {
      if (!http) throw new Error("server address unknown")
      const response = await fetch(http.base + path, { headers: http.headers, signal })
      if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${path}`)
      return (await response.json()) as T
    }

    // -- Storage helpers ------------------------------------------------------------------------------------------
    const get = async <T>(key: string) => (await ctx.storage.get(key)) as T | undefined
    const set = (key: string, value: unknown) => ctx.storage.set(key, value as never)
    const bump = async () => set("v", ((await get<number>("v")) ?? 0) + 1)

    // In-memory copy of every SessionDoc, reloaded when another instance bumped `v`.
    let cache: { v: number; docs: Map<string, SessionDoc> } | undefined

    async function docs(): Promise<Map<string, SessionDoc>> {
      const v = (await get<number>("v")) ?? 0
      if (cache && cache.v === v) return cache.docs
      const map = new Map<string, SessionDoc>()
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix: "s:", after, limit: 500 })
        for (const entry of page.entries) map.set(entry.key.slice(2), entry.value as unknown as SessionDoc)
        after = page.next
      } while (after)
      cache = { v, docs: map }
      return map
    }

    // -- Root resolution: subagent sessions fold into their top-level session --------------------------------------
    const rootOf = new Map<string, string>()
    const infoCache = new Map<string, SessionInfo>()

    async function info(id: string): Promise<SessionInfo> {
      const hit = infoCache.get(id)
      if (hit) return hit
      const { data } = await api<{ data: SessionInfo }>(`/api/session/${encodeURIComponent(id)}`)
      infoCache.set(id, data)
      return data
    }

    async function root(id: string): Promise<string> {
      const known = rootOf.get(id)
      if (known) return known
      let current = await info(id)
      for (let depth = 0; current.parentID && depth < 20; depth++) current = await info(current.parentID)
      rootOf.set(id, current.id)
      return current.id
    }

    // -- Indexing one session -------------------------------------------------------------------------------------
    const running = new Map<string, Promise<void>>()

    /** The last indexing error, shown in the UIs so a broken setup isn't silent. Cleared by the next success. */
    let indexError: string | undefined

    /** `live`: the session just went idle, so its folder's current branch is the one it worked on. */
    function index(sessionID: string, live = false): Promise<void> {
      // Serialise per session; a call made while one is running waits for it and then runs once more.
      const previous = running.get(sessionID) ?? Promise.resolve()
      const next = previous
        .then(() => indexNow(sessionID, live))
        .then(() => {
          indexError = undefined
        })
        .catch((error) => {
          if (signal.aborted) return
          indexError = String(error)
          console.warn(`[opencode-refs] index ${sessionID} failed:`, indexError)
        })
      running.set(sessionID, next)
      void next.finally(() => running.get(sessionID) === next && running.delete(sessionID))
      return next
    }

    async function indexNow(sessionID: string, live: boolean) {
      if (!http || signal.aborted) return
      await syncTeams()
      const cursor = await get<Cursor>(`c:${sessionID}`)
      const rootID = cursor?.root ?? (await root(sessionID))

      // Read newest-first until we reach the last message indexed before.
      const fresh: Message[] = []
      let next: string | undefined
      let reachedCursor = false
      do {
        const query = next ? `cursor=${encodeURIComponent(next)}&limit=${MESSAGE_PAGE}` : `order=desc&limit=${MESSAGE_PAGE}`
        const page = await api<{ data: Message[]; cursor: { next?: string | null } }>(
          `/api/session/${encodeURIComponent(sessionID)}/message?${query}`,
        )
        for (const message of page.data) {
          if (cursor?.last && message.id <= cursor.last) {
            reachedCursor = true
            break
          }
          fresh.push(message)
        }
        next = page.cursor.next ?? undefined
      } while (next && !reachedCursor && fresh.length < MESSAGE_CAP && !signal.aborted)

      if (fresh.length === 0) return
      fresh.reverse() // oldest first

      // Don't move the cursor past a message that is still being written; it gets picked up next time.
      const pending = fresh.findIndex((m) => !settled(m))
      const done = pending === -1 ? fresh : fresh.slice(0, pending)

      const mentions: Mention[] = []
      for (const message of done) mentions.push(...extract(message))
      if (live && done.length > 0) mentions.push(...(await branch(sessionID)))

      if (mentions.length > 0) {
        const session = await info(rootID).catch(() => undefined)
        const doc: SessionDoc = (await get<SessionDoc>(`s:${rootID}`)) ?? {
          id: rootID,
          title: session?.title ?? "",
          directory: session?.location?.directory ?? "",
          ...(session?.projectID ? { projectID: session.projectID } : {}),
          updated: session?.time.updated ?? Date.now(),
          mentions: [],
        }
        if (session?.title) doc.title = session.title
        if (session?.projectID) doc.projectID = session.projectID
        doc.updated = Math.max(doc.updated, done[done.length - 1]?.time.created ?? 0)
        doc.mentions = merge(doc.mentions, mentions)
        await set(`s:${rootID}`, doc)
        await bump()
      }

      const last = done[done.length - 1]?.id ?? cursor?.last
      await set(`c:${sessionID}`, { last, root: rootID } satisfies Cursor)
      if (teamsChanged) await teamsLearned()
    }

    // A newly learned team makes its bare IDs count, including in sessions already indexed: rescan once, soon.
    let rescanTimer: ReturnType<typeof setTimeout> | undefined
    let rescanAfterBackfill = false
    async function teamsLearned() {
      teamsChanged = false
      await syncTeams()
      await set("teams", [...learned])
      if (backfillState === "running") rescanAfterBackfill = true
      else {
        clearTimeout(rescanTimer)
        rescanTimer = setTimeout(() => void rescan(), 60_000)
      }
    }

    /** Rereads every session with the current matchers and teams. Mentions merge, so nothing duplicates. */
    async function rescan() {
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix: "c:", after, limit: 500 })
        for (const entry of page.entries) await ctx.storage.remove(entry.key)
        after = page.next
      } while (after)
      await set("backfill", { done: false, scanned: 0 } satisfies Backfill)
      await ctx.storage.remove("lock")
      void backfill()
    }

    /** The branch checked out in the session's folder, unless it's the repository's default branch. */
    async function branch(sessionID: string): Promise<Mention[]> {
      const directory = (await info(sessionID).catch(() => undefined))?.location?.directory
      if (!directory) return []
      const vcs = await api<{ data?: { branch?: { current?: string; default?: string } } }>(
        `/api/vcs?${encodeURIComponent("location[directory]")}=${encodeURIComponent(directory)}`,
      ).catch(() => undefined)
      const current = vcs?.data?.branch?.current
      if (!current || current === vcs?.data?.branch?.default || current === "HEAD") return []
      const repo = directory.split("/").filter(Boolean).pop() ?? ""
      const at = Date.now()
      return branchRefs(current, repo, refOptions).map((ref) => mention(ref, "created", at, { tool: "branch" }))
    }

    function settled(message: Message) {
      if (message.type === "shell") return !!message.time.completed
      if (message.type !== "assistant") return true
      if (!message.time.completed) return false
      return (message.content ?? []).every((part) => part.type !== "tool" || part.state?.status === "completed" || part.state?.status === "error")
    }

    function mention(ref: Ref, source: Source, at: number, extra: { tool?: string; list?: boolean } = {}): Mention {
      return {
        key: ref.key,
        kind: ref.kind,
        label: ref.label,
        ...(ref.url ? { url: ref.url } : {}),
        source,
        ...(extra.tool ? { tool: extra.tool } : {}),
        ...(extra.list ? { list: true } : {}),
        first: at,
        last: at,
      }
    }

    function extract(message: Message): Mention[] {
      const at = message.time.created
      const out: Mention[] = []

      if (message.type === "user" && message.text) {
        learn(message.text)
        for (const ref of extractRefs(message.text, refOptions)) out.push(mention(ref, "you", at))
      }

      if (message.type === "shell" && message.command) {
        // A `!` command you ran: what it prints counts like a tool call.
        const source = classifyTool("shell", { command: message.command })
        const text = `${message.command}\n${message.output?.output ?? ""}`
        learn(text)
        for (const ref of extractRefs(text, refOptions)) out.push(mention(ref, source, at, { tool: "shell" }))
      }

      if (message.type === "assistant") {
        for (const part of message.content ?? []) {
          if (part.type === "text" && part.text) {
            learn(part.text)
            const refs = extractRefs(part.text, refOptions)
            const list = isList(refs)
            for (const ref of refs) out.push(mention(ref, "agent", at, { list }))
          }
          if (part.type === "tool" && part.state?.status === "completed" && part.name) {
            const source = classifyTool(part.name, part.state.input)
            const output = (part.state.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n")
            // Inputs only say something for writes (e.g. `save_comment` on ENG-123); a read's input is just a query.
            const text = source === "created" ? `${inputText(part.state.input)}\n${output}` : output
            learn(output)
            for (const ref of extractRefs(text, refOptions)) out.push(mention(ref, source, at, { tool: part.name }))
          }
        }
      }

      return out
    }

    // -- Backfill: one instance walks recent sessions once ---------------------------------------------------------
    let backfillState: StatusOutput["backfill"]["state"] = http ? "idle" : "unavailable"

    async function lead(): Promise<boolean> {
      const lock = await get<Lock>("lock")
      if (lock && lock.owner !== instance && Date.now() - lock.at < LOCK_TTL) return false
      await set("lock", { owner: instance, at: Date.now() } satisfies Lock)
      const check = await get<Lock>("lock")
      return check?.owner === instance
    }

    async function backfill() {
      if (!http) return
      const state = (await get<Backfill>("backfill")) ?? { done: false, scanned: 0 }
      if (state.done) {
        backfillState = "done"
        return
      }
      if (!(await lead())) return
      backfillState = "running"
      const heartbeat = setInterval(() => void set("lock", { owner: instance, at: Date.now() }), LOCK_TTL / 3)
      const since = Date.now() - backfillDays * 86_400_000
      try {
        let next: string | undefined
        let scanned = 0
        do {
          const query = next ? `cursor=${encodeURIComponent(next)}&limit=50` : `order=desc&limit=50`
          const page = await api<{ data: SessionInfo[]; cursor: { next?: unknown } }>(`/api/session?${query}`)
          let older = false
          for (const session of page.data) {
            if (signal.aborted) return
            if (session.time.updated < since) {
              older = true
              break
            }
            infoCache.set(session.id, session)
            const cursor = await get<Cursor>(`c:${session.id}`)
            if (!cursor) {
              await index(session.id)
              // Stay gentle on the shared server while it's serving real sessions.
              await new Promise((resolve) => setTimeout(resolve, 150))
            }
            scanned++
            if (scanned % 25 === 0) await set("backfill", { done: false, scanned } satisfies Backfill)
          }
          next = !older && typeof page.cursor.next === "string" ? page.cursor.next : undefined
        } while (next && !signal.aborted)
        await set("backfill", { done: true, scanned } satisfies Backfill)
        backfillState = "done"
        if (rescanAfterBackfill) {
          rescanAfterBackfill = false
          void rescan()
        }
      } catch (error) {
        backfillState = "idle"
        await set("backfill", { ...state, error: String(error) } satisfies Backfill)
        console.warn("[opencode-refs] backfill failed:", String(error))
      } finally {
        clearInterval(heartbeat)
      }
    }

    // -- Live updates ---------------------------------------------------------------------------------------------
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          // OpenCode 2.6 still types session.idle, but emits execution outcomes instead.
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.shell.ended",
            "session.renamed",
            "session.deleted",
          ],
          signal,
        })) {
          if (event.type === "session.renamed") void rename(event.data.sessionID, event.data.title)
          else if (event.type === "session.deleted") void forget(event.data.sessionID)
          else void index(event.data.sessionID, event.type !== "session.shell.ended")
        }
      } catch (error) {
        if (!signal.aborted) console.warn("[opencode-refs] event stream ended:", String(error))
      }
    })()

    async function rename(sessionID: string, title: string) {
      infoCache.delete(sessionID)
      const doc = await get<SessionDoc>(`s:${sessionID}`)
      if (!doc) return
      doc.title = title
      await set(`s:${sessionID}`, doc)
      await bump()
    }

    async function forget(sessionID: string) {
      if (await get(`s:${sessionID}`)) {
        await ctx.storage.remove(`s:${sessionID}`)
        await bump()
      }
      await ctx.storage.remove(`c:${sessionID}`)
    }

    // Let the server finish starting before the backfill competes with it.
    // Matchers or configured teams changed since the index was built: reread every session so old ones match too.
    const fingerprint = JSON.stringify({ matchers, teams: [...configured].sort() })
    const startTimer = setTimeout(async () => {
      const previous = await get<string>("config")
      if (previous === fingerprint) return void backfill()
      await set("config", fingerprint)
      if (previous === undefined) return void backfill() // first run: the backfill indexes with the current config
      console.warn("[opencode-refs] matchers changed; rescanning all sessions")
      void rescan()
    }, 15_000)

    // -- Project names, as the app's session search shows them ---------------------------------------------------
    let projects: { at: number; names: Map<string, string> } | undefined

    async function projectNames(): Promise<Map<string, string>> {
      if (projects && Date.now() - projects.at < 600_000) return projects.names
      const names = new Map<string, string>()
      try {
        const list = await api<Array<{ id: string; name?: string; canonical?: string }>>("/api/project")
        for (const p of list) names.set(p.id, p.name || (p.canonical ?? "").split("/").filter(Boolean).pop() || p.id.slice(0, 7))
      } catch {}
      projects = { at: Date.now(), names }
      return names
    }

    // Docs written before projectID was stored: fill it in once, in the background.
    let filling = false
    async function fillProjects(all: Map<string, SessionDoc>) {
      if (filling || !http) return
      filling = true
      try {
        for (const doc of all.values()) {
          if (doc.projectID || signal.aborted) continue
          const session = await info(doc.id).catch(() => undefined)
          const fresh = await get<SessionDoc>(`s:${doc.id}`)
          if (!session?.projectID || !fresh) continue
          fresh.projectID = session.projectID
          await set(`s:${doc.id}`, fresh)
        }
        await bump()
      } finally {
        filling = false
      }
    }

    // -- Search ---------------------------------------------------------------------------------------------------
    async function status(): Promise<StatusOutput> {
      const all = await docs()
      const keys = new Set<string>()
      for (const doc of all.values()) for (const m of doc.mentions) keys.add(m.key)
      const stored = (await get<Backfill>("backfill")) ?? { done: false, scanned: 0 }
      return {
        sessions: all.size,
        refs: keys.size,
        backfill: {
          state: !http ? "unavailable" : stored.done ? "done" : backfillState,
          scanned: stored.scanned,
          ...(!http
            ? { error: "Can't find the OpenCode server to read message history from (no service.json)." }
            : (indexError ?? stored.error)
              ? { error: indexError ?? stored.error }
              : {}),
        },
      }
    }

    async function named(): Promise<{ all: Map<string, SessionDoc>; project: (doc: SessionDoc) => string }> {
      const all = await docs()
      const names = await projectNames()
      if ([...all.values()].some((d) => !d.projectID)) void fillProjects(all)
      const project = (doc: SessionDoc) =>
        (doc.projectID && names.get(doc.projectID)) || doc.directory.split("/").filter(Boolean).pop() || ""
      return { all, project }
    }

    async function search(input: SearchInput): Promise<SearchOutput> {
      const { all, project } = await named()
      const { results, hidden } = searchDocs(all.values(), { ...input, limit: Math.min(input.limit ?? 30, 200) }, refOptions, project)
      return { results, hidden, status: await status() }
    }

    /** The whole index, trimmed, for clients that match locally (the terminal's /refs dialog). */
    async function everything(input: { sources?: Source[]; lists?: boolean }): Promise<AllOutput> {
      await syncTeams()
      const { all, project } = await named()
      const wanted = new Set<Source>(input.sources?.length ? input.sources : ["you", "agent", "created"])
      const keep = (m: Mention) => wanted.has(m.source) && (input.lists || !m.list)
      const docs: SessionDoc[] = []
      for (const doc of all.values()) {
        const mentions = doc.mentions.filter(keep)
        if (mentions.length === 0) continue
        docs.push({
          id: doc.id,
          title: doc.title,
          directory: doc.directory,
          project: project(doc),
          updated: doc.updated,
          // Clients only need what matching and display read.
          mentions: mentions.map(({ tool: _tool, url: _url, first: _first, ...m }) => ({ ...m, first: m.last })),
        })
      }
      return { docs, linearTeams: [...(refOptions.linearTeams ?? [])], matchers: [...matchers], status: await status() }
    }

    await ctx.rpc.register(SessionRefs, {
      search: async (input) => search(input as SearchInput),
      all: async (input) => everything(input as { sources?: Source[]; lists?: boolean }),
      session: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const all = await docs()
        const id = rootOf.get(sessionID) ?? sessionID
        const doc = all.get(id)
        return { sessionID: id, refs: doc ? views(doc.mentions) : [] }
      },
      status: async () => status(),
      reindex: async (input) => {
        const { sessionID, all } = input as { sessionID?: string; all?: boolean }
        if (sessionID) {
          await ctx.storage.remove(`c:${sessionID}`)
          await index(sessionID)
        } else if (all) {
          await rescan()
        }
        return await status()
      },
    })

    return () => {
      clearTimeout(startTimer)
      clearTimeout(rescanTimer)
      controller.abort()
    }
  },
})

/** Finds this server's address and password: plugin options first, then the background service's config. */
async function connect(opts: { serverUrl?: string; password?: string }) {
  const auth = (password?: string): Record<string, string> =>
    password ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } : {}
  if (opts.serverUrl) return { base: opts.serverUrl.replace(/\/$/, ""), headers: auth(opts.password) }
  try {
    const config = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
    const service = JSON.parse(await readFile(join(config, "opencode", "service.json"), "utf8")) as {
      hostname?: string
      port?: number
      password?: string
    }
    if (!service.port) return undefined
    const host = !service.hostname || service.hostname === "0.0.0.0" ? "127.0.0.1" : service.hostname
    return { base: `http://${host}:${service.port}`, headers: auth(service.password) }
  } catch {
    return undefined
  }
}
