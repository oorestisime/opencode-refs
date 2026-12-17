// Pure reference extraction and source classification. No OpenCode imports, so it can be unit tested on its own.

export type RefKind = "github-pr" | "github-issue" | "linear" | "sentry" | "slack" | "figma" | "posthog" | "branch" | "custom"

export type Source = "you" | "agent" | "created" | "read"

export const SOURCES: readonly Source[] = ["you", "agent", "created", "read"]

/** Sources shown when the user hasn't picked any. */
export const DEFAULT_SOURCES: readonly Source[] = ["you", "agent", "created"]

export type Ref = {
  /** Stable identity, e.g. `github-pr:acme-org/web#1234` or `linear:ENG-123`. Lowercased repo, uppercased Linear ID. */
  readonly key: string
  readonly kind: RefKind
  /** Short display label, e.g. `PR #1234 · acme-org/web`. */
  readonly label: string
  /** A URL to open, when we have or can build one. */
  readonly url?: string
}

export type Options = {
  /** Linear team keys (e.g. ["ENG"]). Bare IDs like ENG-123 are only recognised for these keys. Linear URLs always are. */
  readonly linearTeams?: readonly string[]
  /** Your own matchers from the plugin options; no code change needed. */
  readonly matchers?: readonly CustomMatcher[]
}

/**
 * A matcher from config. Either:
 * - `host`: any link on that domain (or a subdomain) is a reference, keyed by the link without query or fragment;
 * - `pattern`: a regular expression; the first capture group (or the whole match) identifies it. `label` may use $1, $2…
 */
export type CustomMatcher = {
  readonly name: string
  readonly host?: string
  readonly pattern?: string
  readonly label?: string
}

/** More than this many distinct refs of one kind in a single agent text block marks it as a list. */
export const LIST_THRESHOLD = 3

const GITHUB = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/(pull|issues)\/(\d{1,10})/g
const LINEAR_URL = /https?:\/\/linear\.app\/[A-Za-z0-9_-]+\/issue\/([A-Za-z][A-Za-z0-9]{0,9}-\d{1,7})/g
const SLACK = /https?:\/\/([a-z0-9-]+)\.slack\.com\/archives\/([A-Z0-9]{6,})\/p(\d{16})(?:\?[^\s<>"'`)\]]*)?/g
const FIGMA = /https?:\/\/(?:www\.)?figma\.com\/(?:file|design|board|proto|slides|deck)\/([A-Za-z0-9]{10,})(?:\/([^\s?#<>"'`)\]]*))?/g
const POSTHOG =
  /https?:\/\/((?:us|eu|app)\.posthog\.com)\/project\/(\d+)\/(insights|dashboard|feature_flags|experiments|notebooks|replay|surveys|cohorts|actions|data-warehouse)\/([A-Za-z0-9_-]+)/g
const URL_ANY = /https?:\/\/[^\s<>"'`)\]]+/g
const POSTHOG_NAMES: Record<string, string> = {
  insights: "insight",
  dashboard: "dashboard",
  feature_flags: "flag",
  experiments: "experiment",
  notebooks: "notebook",
  replay: "replay",
  surveys: "survey",
  cohorts: "cohort",
  actions: "action",
  "data-warehouse": "warehouse",
}
const PR_TEXT = /(?<![A-Za-z0-9_/])(?:PR|pr|Pr|pull request)\s?#?(\d{2,7})(?![\d])/g
const SENTRY = /https?:\/\/([a-z0-9-]+)\.sentry\.io\/(?:organizations\/[a-z0-9-]+\/)?issues\/(\d{1,20})/g
const SENTRY_ORG_PATH = /https?:\/\/sentry\.io\/organizations\/([a-z0-9-]+)\/issues\/(\d{1,20})/g

function linearRef(id: string): Ref {
  const upper = id.toUpperCase()
  return { key: `linear:${upper}`, kind: "linear", label: upper }
}

/** Extracts every distinct reference in `text`, in first-seen order. */
export function extractRefs(text: string, options: Options = {}): Ref[] {
  if (!text) return []
  const found = new Map<string, Ref>()
  const add = (ref: Ref) => {
    const previous = found.get(ref.key)
    // Prefer an entry that carries a URL.
    if (!previous || (!previous.url && ref.url)) found.set(ref.key, ref)
  }

  for (const m of text.matchAll(GITHUB)) {
    const [, owner, repoRaw, type, number] = m
    const repo = repoRaw.replace(/\.git$/, "")
    const slug = `${owner}/${repo}`.toLowerCase()
    const kind: RefKind = type === "pull" ? "github-pr" : "github-issue"
    add({
      key: `${kind}:${slug}#${number}`,
      kind,
      label: `${kind === "github-pr" ? "PR" : "Issue"} #${number} · ${owner}/${repo}`,
      url: `https://github.com/${owner}/${repo}/${type}/${number}`,
    })
  }

  for (const m of text.matchAll(LINEAR_URL)) {
    add({ ...linearRef(m[1]), url: m[0] })
  }

  const teams = (options.linearTeams ?? []).map((t) => t.toUpperCase()).filter((t) => /^[A-Z][A-Z0-9]{0,9}$/.test(t))
  if (teams.length > 0) {
    // Case-sensitive on purpose: Linear IDs are written upper-case; `eng-123` in a branch name is usually something else.
    const bare = new RegExp(`(?<![A-Za-z0-9_/-])(${teams.join("|")})-(\\d{1,7})(?![A-Za-z0-9_])`, "g")
    for (const m of text.matchAll(bare)) add(linearRef(`${m[1]}-${m[2]}`))
  }

  // "PR 11632", "PR #11632", "pull request #11632" written without a link: the repo is unknown.
  const linkedNumbers = new Set(
    [...found.values()].filter((r) => r.kind === "github-pr").map((r) => r.key.slice(r.key.indexOf("#") + 1)),
  )
  for (const m of text.matchAll(PR_TEXT)) {
    const number = m[1]
    if (linkedNumbers.has(number)) continue
    add({ key: `github-pr:?#${number}`, kind: "github-pr", label: `PR #${number}` })
  }

  for (const re of [SENTRY, SENTRY_ORG_PATH]) {
    for (const m of text.matchAll(re)) {
      const [, org, id] = m
      add({ key: `sentry:${id}`, kind: "sentry", label: `Sentry ${id} · ${org}`, url: m[0] })
    }
  }

  // Slack: one reference per thread. A reply's link carries the thread's root in `thread_ts`.
  for (const m of text.matchAll(SLACK)) {
    const [url, workspace, channel, p] = m
    const thread = /[?&]thread_ts=(\d+)\.(\d+)/.exec(url)
    const ts = thread ? `${thread[1]}${thread[2]}` : p
    const date = new Date(Number(ts.slice(0, 10)) * 1000)
    const day = Number.isNaN(date.getTime()) ? "" : ` · ${date.toISOString().slice(0, 10)}`
    add({ key: `slack:${workspace}/${channel}/${ts}`, kind: "slack", label: `Slack thread · ${workspace}${day}`, url })
  }

  // Figma: one reference per file; the node in the link doesn't matter for finding the session.
  for (const m of text.matchAll(FIGMA)) {
    const [url, file, slug] = m
    const name = slug ? decodeURIComponent(slug.replace(/\+/g, " ")).replace(/-/g, " ").trim() : ""
    add({ key: `figma:${file}`, kind: "figma", label: `Figma · ${name || file}`, url })
  }

  for (const m of text.matchAll(POSTHOG)) {
    const [url, , project, type, id] = m
    if (id === "new") continue
    add({ key: `posthog:${project}/${type}/${id}`, kind: "posthog", label: `PostHog ${POSTHOG_NAMES[type] ?? type} ${id}`, url })
  }

  for (const matcher of options.matchers ?? []) for (const ref of custom(matcher, text)) add(ref)

  return [...found.values()]
}

const compiled = new Map<string, RegExp | null>()

function custom(matcher: CustomMatcher, text: string): Ref[] {
  const name = matcher.name?.trim()
  if (!name) return []
  const out: Ref[] = []

  if (matcher.host) {
    const host = matcher.host.toLowerCase().replace(/^\*?\./, "")
    for (const [raw] of text.matchAll(URL_ANY)) {
      const cleaned = raw.replace(/[.,;:!?]+$/, "")
      if (!URL.canParse(cleaned)) continue
      const url = new URL(cleaned)
      const hostname = url.hostname.toLowerCase()
      if (hostname !== host && !hostname.endsWith(`.${host}`)) continue
      const path = url.pathname.replace(/\/+$/, "")
      const tail = path.split("/").filter(Boolean).slice(-2).join("/")
      out.push({
        key: `custom:${name}:${hostname}${path}`,
        kind: "custom",
        label: `${name} · ${decodeURIComponent(tail) || hostname}`,
        url: `${url.origin}${url.pathname}`,
      })
    }
  }

  if (matcher.pattern) {
    if (!compiled.has(matcher.pattern)) {
      try {
        compiled.set(matcher.pattern, new RegExp(matcher.pattern, "g"))
      } catch {
        compiled.set(matcher.pattern, null) // invalid pattern: ignored rather than breaking indexing
      }
    }
    const re = compiled.get(matcher.pattern)
    if (re) {
      for (const m of text.matchAll(re)) {
        if (!m[0]) continue
        const id = m[1] ?? m[0]
        const label = matcher.label ? matcher.label.replace(/\$(\d)/g, (_, n) => m[Number(n)] ?? "") : `${name} ${id}`
        out.push({
          key: `custom:${name}:${id}`,
          kind: "custom",
          label,
          ...(/^https?:\/\//.test(m[0]) ? { url: m[0] } : {}),
        })
      }
    }
  }

  return out
}

/**
 * The session's git branch as a reference, plus Linear tickets named in it (`me/eng-123-retry-payouts` → ENG-123).
 * Branch names are lower-case and slash-separated, so Linear IDs are matched case-insensitively here, for known teams.
 */
export function branchRefs(branch: string, repo: string, options: Options = {}): Ref[] {
  const name = branch.trim()
  if (!name) return []
  const out: Ref[] = [{ key: `branch:${repo.toLowerCase()}:${name}`, kind: "branch", label: `branch ${name}` }]
  const teams = (options.linearTeams ?? []).map((t) => t.toUpperCase()).filter((t) => /^[A-Z][A-Z0-9]{0,9}$/.test(t))
  if (teams.length > 0) {
    const re = new RegExp(`(?:^|[/_.-])(${teams.join("|")})-(\\d{1,7})(?=$|[/_.-])`, "gi")
    for (const m of name.matchAll(re)) out.push(linearRef(`${m[1]}-${m[2]}`))
  }
  return out
}

/**
 * Linear team keys this text proves exist: from Linear links, and from `identifier` fields in Linear tool results.
 * Learning them means bare IDs (`ENG-123`) work without configuring teams, while `UTF-8` and friends stay out.
 */
export function learnTeams(text: string): string[] {
  if (!text) return []
  const keys = new Set<string>()
  for (const m of text.matchAll(LINEAR_URL)) keys.add(m[1].split("-")[0].toUpperCase())
  for (const m of text.matchAll(/"(?:identifier|issueIdentifier)"\s*:\s*"([A-Z][A-Z0-9]{0,9})-\d{1,7}"/g)) keys.add(m[1])
  return [...keys]
}

/** True when one agent text block lists many refs of the same kind ("here are your open tickets"). */
export function isList(refs: readonly Ref[]): boolean {
  const counts = new Map<RefKind, number>()
  for (const ref of refs) counts.set(ref.kind, (counts.get(ref.kind) ?? 0) + 1)
  return [...counts.values()].some((n) => n > LIST_THRESHOLD)
}

// Shell commands that create or change a PR, issue or ticket, or that print a PR link (git push).
const WRITE_COMMAND =
  /\b(gh\s+(pr|issue)\s+(create|merge|comment|edit|ready|close|reopen|review)|gh\s+api\b[^\n]*-X\s*(POST|PATCH|PUT)|git\s+push)\b/
// Tool names (or Code Mode calls) that create or change something.
const WRITE_TOOL = /(^|[._\-\s])(save|create|update|comment|merge|edit|post|send|close|resolve|assign)[_\-a-z]*/i

const FILE_TOOLS = new Set(["read", "write", "edit", "multiedit", "apply_patch", "patch", "glob", "grep", "list", "ls"])

function commandOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined
  const record = input as Record<string, unknown>
  for (const key of ["command", "cmd", "script"]) {
    if (typeof record[key] === "string") return record[key] as string
  }
  return undefined
}

function codeOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined
  const code = (input as Record<string, unknown>).code
  return typeof code === "string" ? code : undefined
}

/**
 * Decides whether a completed tool call created/changed something ("created") or only read ("read").
 * - Shell tools: by the command line.
 * - Code Mode (`execute`): by the calls in the script; any write call makes the whole script count as `created`.
 * - Other tools: by the tool name.
 */
export function classifyTool(name: string, input: unknown): "created" | "read" {
  // Writing a file that contains a link doesn't create the PR or ticket it links to.
  if (FILE_TOOLS.has(name.toLowerCase())) return "read"

  const command = commandOf(input)
  if (command !== undefined) return WRITE_COMMAND.test(command) ? "created" : "read"

  const code = codeOf(input)
  if (code !== undefined) {
    if (WRITE_COMMAND.test(code)) return "created"
    // Look at tools.<ns>.<method>( and tools["ns"].method( calls.
    const calls = [...code.matchAll(/tools(?:\.[A-Za-z_$][\w$]*|\[["'][^"']+["']\])*\.([A-Za-z_$][\w$-]*)\s*\(/g)]
    if (calls.some((m) => WRITE_TOOL.test(m[1]))) return "created"
    return "read"
  }

  return WRITE_TOOL.test(name) ? "created" : "read"
}

/** Stringifies a tool input for scanning, without blowing up on cycles or huge blobs. */
export function inputText(input: unknown, max = 20_000): string {
  if (input === undefined || input === null) return ""
  if (typeof input === "string") return input.slice(0, max)
  try {
    return JSON.stringify(input).slice(0, max)
  } catch {
    return ""
  }
}

export type Query =
  | { readonly type: "refs"; readonly keys: readonly string[] }
  | { readonly type: "number"; readonly number: string }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "empty" }

/** Interprets what the user typed: a pasted URL, a Linear ID, a PR number, or free text. */
export function parseQuery(raw: string, options: Options = {}): Query {
  const text = raw.trim()
  if (!text) return { type: "empty" }

  const refs = extractRefs(text, options)
  if (refs.length > 0) return { type: "refs", keys: refs.map((r) => r.key) }

  // Any Linear-shaped ID, even for a team key not configured yet.
  const linear = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,7})$/.exec(text)
  if (linear) return { type: "refs", keys: [`linear:${text.toUpperCase()}`] }

  const number = /^#?(\d{1,10})$/.exec(text)
  if (number) return { type: "number", number: number[1] }

  return { type: "text", text: text.toLowerCase() }
}
