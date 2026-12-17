import { describe, expect, test } from "bun:test"
import { classifyTool, extractRefs, isList, learnTeams, parseQuery } from "../src/refs"

const opts = { linearTeams: ["TEAM"] }

describe("extractRefs", () => {
  test("GitHub PRs and issues, deduped, case-insensitive repo", () => {
    const refs = extractRefs(
      "See https://github.com/Acme-Org/Web/pull/1234 and https://github.com/acme-org/web/pull/1234/files and https://github.com/acme-org/web/issues/9",
    )
    expect(refs.map((r) => r.key)).toEqual(["github-pr:acme-org/web#1234", "github-issue:acme-org/web#9"])
    expect(refs[0].label).toBe("PR #1234 · Acme-Org/Web")
  })

  test("Linear URLs always; bare IDs only for configured teams, upper-case only", () => {
    const text = "https://linear.app/acme/issue/ENG-42/some-title, TEAM-123, team-7, UTF-8, SHA-256, feature/TEAM-9-x"
    expect(extractRefs(text).map((r) => r.key)).toEqual(["linear:ENG-42"])
    expect(extractRefs(text, opts).map((r) => r.key)).toEqual(["linear:ENG-42", "linear:TEAM-123"])
  })

  test("PR numbers written without a link", () => {
    expect(extractRefs("rebase PR 11632 and pr #12 onto staging; see pull request #77").map((r) => r.key)).toEqual([
      "github-pr:?#11632",
      "github-pr:?#12",
      "github-pr:?#77",
    ])
    // Not duplicated when the same text also has the link; no match inside words.
    expect(extractRefs("PR #5 https://github.com/a/b/pull/5").map((r) => r.key)).toEqual(["github-pr:a/b#5"])
    expect(extractRefs("SPR 123, upr12, PR 1").map((r) => r.key)).toEqual([])
  })

  test("Slack threads: a reply links to its thread's root", () => {
    const root = extractRefs("https://acme.slack.com/archives/C0123ABCD/p1765900000123456")
    const reply = extractRefs(
      "https://acme.slack.com/archives/C0123ABCD/p1765900999000001?thread_ts=1765900000.123456&cid=C0123ABCD",
    )
    expect(root[0].key).toBe("slack:acme/C0123ABCD/1765900000123456")
    expect(reply[0].key).toBe(root[0].key)
    expect(root[0].label).toBe("Slack thread · acme · 2025-12-16")
  })

  test("Figma files, whatever node the link points at", () => {
    const refs = extractRefs(
      "https://www.figma.com/design/AbCdEfGhIjKlMn/Checkout-Redesign?node-id=1-2 and https://figma.com/file/AbCdEfGhIjKlMn/Checkout-Redesign",
    )
    expect(refs.map((r) => [r.key, r.label])).toEqual([["figma:AbCdEfGhIjKlMn", "Figma · Checkout Redesign"]])
  })

  test("PostHog objects", () => {
    const refs = extractRefs(
      "https://us.posthog.com/project/12345/insights/aBc123XY and https://us.posthog.com/project/12345/feature_flags/42 and https://us.posthog.com/project/12345/insights/new",
    )
    expect(refs.map((r) => [r.key, r.label])).toEqual([
      ["posthog:12345/insights/aBc123XY", "PostHog insight aBc123XY"],
      ["posthog:12345/feature_flags/42", "PostHog flag 42"],
    ])
  })

  test("your own matchers: by host, or by pattern", () => {
    const matchers = [
      { name: "Notion", host: "notion.so" },
      { name: "Project", pattern: "example\\.org/projects/([a-z0-9-]+)", label: "Project $1" },
      { name: "Broken", pattern: "([" },
    ]
    const refs = extractRefs(
      "see https://www.notion.so/acme/Roadmap-abc123?pvs=4, and https://example.org/projects/checkout-flow/ https://example.com/x",
      { matchers },
    )
    expect(refs.map((r) => [r.key, r.label])).toEqual([
      ["custom:Notion:www.notion.so/acme/Roadmap-abc123", "Notion · acme/Roadmap-abc123"],
      ["custom:Project:checkout-flow", "Project checkout-flow"],
    ])
  })

  test("Sentry issues", () => {
    const refs = extractRefs("https://acme.sentry.io/issues/6123456789/?project=1")
    expect(refs[0].key).toBe("sentry:6123456789")
  })

  test("list detection", () => {
    const refs = extractRefs("TEAM-1 TEAM-2 TEAM-3 TEAM-4", opts)
    expect(isList(refs)).toBe(true)
    expect(isList(refs.slice(0, 3))).toBe(false)
  })
})

describe("learnTeams", () => {
  test("from Linear links and tool identifiers, never from prose", () => {
    const text =
      'see https://linear.app/acme/issue/eng-42/x and {"identifier":"PRO-7","title":"UTF-8 bug"} plus SHA-256 and "identifier": "bad"'
    expect(learnTeams(text).sort()).toEqual(["ENG", "PRO"])
  })
})

describe("classifyTool", () => {
  test("shell commands", () => {
    expect(classifyTool("shell", { command: "gh pr create --fill" })).toBe("created")
    expect(classifyTool("shell", { command: "git push -u origin HEAD" })).toBe("created")
    expect(classifyTool("shell", { command: "gh pr list --state open" })).toBe("read")
    expect(classifyTool("bash", { command: "gh pr view 12" })).toBe("read")
  })

  test("Code Mode scripts", () => {
    expect(classifyTool("execute", { code: 'await tools["linear"].list_issues({})' })).toBe("read")
    expect(classifyTool("execute", { code: 'await tools["linear"].save_comment({ issue: "TEAM-1" })' })).toBe("created")
    expect(classifyTool("execute", { code: "await tools.linear.get_issue({ id: 'TEAM-1' })" })).toBe("read")
  })

  test("named tools", () => {
    expect(classifyTool("linear_save_issue", {})).toBe("created")
    expect(classifyTool("linear_get_issue", {})).toBe("read")
    expect(classifyTool("webfetch", { url: "x" })).toBe("read")
    expect(classifyTool("edit", { content: "https://github.com/a/b/pull/1" })).toBe("read")
  })
})

describe("parseQuery", () => {
  test("URL, Linear ID, number, text", () => {
    expect(parseQuery("https://github.com/a/b/pull/5")).toEqual({ type: "refs", keys: ["github-pr:a/b#5"] })
    expect(parseQuery("eng-12")).toEqual({ type: "refs", keys: ["linear:ENG-12"] })
    expect(parseQuery("#1234")).toEqual({ type: "number", number: "1234" })
    expect(parseQuery("payouts")).toEqual({ type: "text", text: "payouts" })
    expect(parseQuery("  ")).toEqual({ type: "empty" })
  })
})
