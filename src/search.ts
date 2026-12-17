// Pure matching shared by the server (desktop dialog) and the terminal `/refs` command, so both behave the same.
import { DEFAULT_SOURCES, parseQuery, type Options, type Ref, type Source } from "./refs.js"
import type { RefView, SearchInput, SearchResult } from "./rpc.js"

export type Mention = {
  key: string
  kind: Ref["kind"]
  label: string
  url?: string
  source: Source
  /** Tool name for created/read mentions. */
  tool?: string
  /** Agent text that listed many references at once. */
  list?: boolean
  first: number
  last: number
}

export type SessionDoc = {
  id: string
  title: string
  directory: string
  projectID?: string
  /** Display name of the project; filled in when sent to clients. */
  project?: string
  updated: number
  mentions: Mention[]
}

/** Merges new mentions into existing ones: one entry per (ref, source, tool, list), keeping first/last seen. */
export function merge(existing: Mention[], incoming: Mention[]): Mention[] {
  const byId = new Map<string, Mention>()
  const id = (m: Mention) => `${m.key}|${m.source}|${m.tool ?? ""}|${m.list ? 1 : 0}`
  for (const m of existing) byId.set(id(m), m)
  for (const m of incoming) {
    const previous = byId.get(id(m))
    if (!previous) {
      byId.set(id(m), m)
      continue
    }
    previous.first = Math.min(previous.first, m.first)
    previous.last = Math.max(previous.last, m.last)
    if (!previous.url && m.url) previous.url = m.url
  }
  return [...byId.values()]
}

/** Collapses mentions to one view per reference, listing every source it came from. */
export function views(mentions: readonly Mention[]): RefView[] {
  const byKey = new Map<string, RefView>()
  for (const m of mentions) {
    const view = byKey.get(m.key)
    if (!view) {
      byKey.set(m.key, {
        key: m.key,
        kind: m.kind,
        label: m.label,
        ...(m.url ? { url: m.url } : {}),
        sources: [m.source],
        list: !!m.list,
        last: m.last,
      })
      continue
    }
    if (!view.sources.includes(m.source)) view.sources.push(m.source)
    view.list = view.list && !!m.list
    view.last = Math.max(view.last, m.last)
    if (!view.url && m.url) view.url = m.url
  }

  // Drop a bare "PR #123" when the same session also has the full link for #123.
  const linked = new Set(
    [...byKey.values()].filter((v) => v.kind === "github-pr" && !v.key.includes(":?#")).map((v) => v.key.split("#")[1]),
  )
  for (const [key, view] of byKey) if (view.key.includes(":?#") && linked.has(key.split("#")[1])) byKey.delete(key)

  const order: Record<string, number> = { "github-pr": 0, linear: 1, "github-issue": 2, branch: 3, slack: 4, figma: 5, posthog: 6, sentry: 7, custom: 8 }
  return [...byKey.values()].sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9) || b.last - a.last)
}

/** Finds the sessions matching `input`. `project` names the session's project for display. */
export function searchDocs(
  docs: Iterable<SessionDoc>,
  input: SearchInput,
  options: Options,
  project: (doc: SessionDoc) => string = (doc) => doc.project ?? doc.directory.split("/").filter(Boolean).pop() ?? "",
): { results: SearchResult[]; hidden: number } {
  const sources = new Set<Source>(input.sources?.length ? input.sources : DEFAULT_SOURCES)
  const lists = input.lists ?? false
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 500)
  const query = parseQuery(input.query ?? "", options)

  const matches = (m: Mention) => {
    if (query.type === "refs") return query.keys.includes(m.key)
    if (query.type === "number") return (m.kind === "github-pr" || m.kind === "github-issue") && m.key.endsWith(`#${query.number}`)
    if (query.type === "text") return m.label.toLowerCase().includes(query.text) || m.key.includes(query.text)
    return true
  }
  const visible = (m: Mention) => sources.has(m.source) && (lists || !m.list)
  const defaultVisible = (m: Mention) => DEFAULT_SOURCES.includes(m.source) && !m.list
  const numberInTitle = query.type === "number" ? new RegExp(`(?<!\\d)${query.number}(?!\\d)`) : undefined

  const results: SearchResult[] = []
  let hidden = 0
  for (const doc of docs) {
    const hits = doc.mentions.filter(matches)
    const shown = hits.filter(visible)
    const titleHit =
      (query.type === "text" && doc.title.toLowerCase().includes(query.text)) || !!numberInTitle?.test(doc.title)

    if (shown.length === 0 && !titleHit) {
      if (hits.length > 0) hidden++
      continue
    }
    if (query.type === "empty" && shown.length === 0) continue

    const matchedKeys = new Set(shown.map((m) => m.key))
    results.push({
      sessionID: doc.id,
      title: doc.title || "(untitled)",
      directory: doc.directory,
      project: project(doc),
      updated: doc.updated,
      via: shown.length > 0 ? "ref" : "title",
      matched: views(shown),
      other: views(doc.mentions.filter((m) => defaultVisible(m) && !matchedKeys.has(m.key))),
    })
  }

  const recency = (r: SearchResult) => Math.max(r.updated, ...r.matched.map((m) => m.last))
  results.sort((a, b) => (a.via === b.via ? recency(b) - recency(a) : a.via === "ref" ? -1 : 1))
  return { results: results.slice(0, limit), hidden }
}
