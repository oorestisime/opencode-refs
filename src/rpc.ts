import { Rpc } from "@opencode/plugin/rpc"

// Permissive schemas: the server and the GUI ship in this one package, so the shapes below are the contract.
const anyObject = { type: "object" } as const

export const SessionRefs = Rpc.define({
  id: "refs",
  methods: {
    search: { input: anyObject, output: anyObject },
    all: { input: anyObject, output: anyObject },
    session: { input: anyObject, output: anyObject },
    status: { input: anyObject, output: anyObject },
    reindex: { input: anyObject, output: anyObject },
  },
  events: {},
})

export type SourceName = "you" | "agent" | "created" | "read"

export type SearchInput = {
  query: string
  /** Which sources count. Defaults to you, agent, created. */
  sources?: SourceName[]
  /** Include agent replies that listed many references at once. Default false. */
  lists?: boolean
  limit?: number
}

export type RefView = {
  key: string
  kind: string
  label: string
  url?: string
  sources: SourceName[]
  list: boolean
  last: number
}

export type SearchResult = {
  sessionID: string
  title: string
  directory: string
  /** Project name, as the app's session search shows it. */
  project: string
  updated: number
  /** Why it matched: a reference, or the session title. */
  via: "ref" | "title"
  matched: RefView[]
  /** The session's other references (default sources only). */
  other: RefView[]
}

export type SearchOutput = {
  results: SearchResult[]
  /** Sessions that would match if every source (and lists) were included. */
  hidden: number
  status: StatusOutput
}

export type StatusOutput = {
  sessions: number
  refs: number
  backfill: { state: "idle" | "running" | "done" | "unavailable"; scanned: number; total?: number; error?: string }
}

export type AllOutput = {
  /** Every indexed session, with its mentions (see search.ts). */
  docs: import("./search.js").SessionDoc[]
  linearTeams: string[]
  matchers: import("./refs.js").CustomMatcher[]
  status: StatusOutput
}
