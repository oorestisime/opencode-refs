import { describe, expect, test } from "bun:test"
import { branchRefs } from "../src/refs"
import { merge, searchDocs, views, type Mention, type SessionDoc } from "../src/search"

const m = (key: string, source: Mention["source"], last: number, extra: Partial<Mention> = {}): Mention => ({
  key,
  kind: key.startsWith("linear:") ? "linear" : "github-pr",
  label: key.startsWith("linear:") ? key.slice(7) : `PR #${key.split("#")[1]}`,
  source,
  first: last,
  last,
  ...extra,
})

const doc = (id: string, title: string, updated: number, mentions: Mention[]): SessionDoc => ({
  id,
  title,
  directory: `/work/${id}`,
  project: "acme",
  updated,
  mentions,
})

const docs = [
  doc("a", "Retry payout webhooks", 300, [m("linear:ENG-1", "you", 300), m("github-pr:acme/api#20", "created", 290)]),
  doc("b", "Why do webhooks time out?", 200, [m("linear:ENG-1", "agent", 200)]),
  doc("c", "Read a changelog", 400, [m("linear:ENG-1", "read", 400)]),
  doc("d", "Ticket triage", 500, [m("linear:ENG-1", "agent", 500, { list: true }), m("linear:ENG-2", "you", 500)]),
  doc("e", "Fix #20 flake", 100, []),
]
const ids = (r: { results: { sessionID: string }[] }) => r.results.map((x) => x.sessionID)

describe("searchDocs", () => {
  test("default sources leave out read-only mentions and bulk lists, and count them as hidden", () => {
    const r = searchDocs(docs, { query: "ENG-1" }, {})
    expect(ids(r)).toEqual(["a", "b"])
    expect(r.hidden).toBe(2)
  })

  test("turning on read and lists brings them back, newest first", () => {
    const r = searchDocs(docs, { query: "eng-1", sources: ["you", "agent", "created", "read"], lists: true }, {})
    expect(ids(r)).toEqual(["d", "c", "a", "b"])
    expect(r.hidden).toBe(0)
  })

  test("a number matches PRs in any repo, then titles containing it", () => {
    const r = searchDocs(docs, { query: "#20" }, {})
    expect(ids(r)).toEqual(["a", "e"])
    expect(r.results[0].via).toBe("ref")
    expect(r.results[1].via).toBe("title")
  })

  test("a pasted link matches exactly that reference", () => {
    expect(ids(searchDocs(docs, { query: "https://github.com/acme/api/pull/20" }, {}))).toEqual(["a"])
    expect(ids(searchDocs(docs, { query: "https://github.com/other/api/pull/20" }, {}))).toEqual([])
  })

  test("text matches reference labels and titles", () => {
    expect(ids(searchDocs(docs, { query: "webhooks" }, {}))).toEqual(["a", "b"])
  })

  test("an empty query lists sessions with visible references, and other refs come separately", () => {
    const r = searchDocs(docs, { query: "" }, {})
    expect(ids(r)).toEqual(["d", "a", "b"])
    const a = r.results.find((x) => x.sessionID === "a")!
    expect(a.matched.map((x) => x.key)).toEqual(["github-pr:acme/api#20", "linear:ENG-1"])
  })
})

describe("merge and views", () => {
  test("merge keeps one entry per ref, source and tool, widening first/last", () => {
    const merged = merge(
      [m("linear:ENG-1", "you", 100)],
      [m("linear:ENG-1", "you", 300), m("linear:ENG-1", "agent", 200)],
    )
    expect(merged).toHaveLength(2)
    expect(merged[0]).toMatchObject({ source: "you", first: 100, last: 300 })
  })

  test("views collapse sources per ref and drop a bare PR number when the link exists", () => {
    const v = views([
      m("github-pr:?#20", "agent", 10),
      m("github-pr:acme/api#20", "created", 20),
      m("linear:ENG-1", "you", 30),
      m("linear:ENG-1", "agent", 40),
    ])
    expect(v.map((x) => [x.key, x.sources])).toEqual([
      ["github-pr:acme/api#20", ["created"]],
      ["linear:ENG-1", ["you", "agent"]],
    ])
  })
})

describe("branchRefs", () => {
  test("the branch, plus Linear tickets in it for known teams", () => {
    const refs = branchRefs("orestis/eng-482-retry-payouts", "api", { linearTeams: ["ENG"] })
    expect(refs.map((r) => r.key)).toEqual(["branch:api:orestis/eng-482-retry-payouts", "linear:ENG-482"])
    expect(branchRefs("feature/utf-8-fix", "api", { linearTeams: ["ENG"] }).map((r) => r.key)).toEqual([
      "branch:api:feature/utf-8-fix",
    ])
  })
})
