import { expect, test } from "bun:test"
import plugin from "../src/index"
import type { SearchInput, SearchOutput } from "../src/rpc"

test("a completed turn is searchable without a backfill or a separate idle event", async () => {
  const session = { id: "ses_checkout", title: "Retry", projectID: "shop", location: { directory: "/shop" }, time: { updated: 1 } }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/api/session/ses_checkout":
          return Response.json({ data: session })
        case "/api/session/ses_checkout/message":
          return Response.json({ data: [{ id: "msg_1", type: "user", text: "Check PR #2291", time: { created: 1 } }], cursor: {} })
        case "/api/vcs":
          return Response.json({ data: { branch: { current: "fix/retry", default: "main" } } })
        case "/api/project":
          return Response.json([{ id: "shop", name: "Storefront" }])
        default:
          return new Response(null, { status: 404 })
      }
    },
  })

  const records = new Map<string, unknown>()
  const indexed = Promise.withResolvers<void>()
  let search!: (input: SearchInput) => Promise<SearchOutput>
  const cleanup = await plugin.setup({
    options: { serverUrl: server.url.href },
    storage: {
      get: (key: string) => records.get(key),
      set: (key: string, value: unknown) => {
        records.set(key, value)
        if (key === `s:${session.id}`) indexed.resolve()
      },
      scan: ({ prefix }: { prefix: string }) => ({
        entries: [...records].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    event: {
      async *subscribe({ types }: { types: string[] }) {
        const type = "session.execution.succeeded"
        if (types.includes(type)) yield { type, data: { sessionID: session.id } }
      },
    },
    rpc: { register: (_: unknown, handlers: { search: typeof search }) => (search = handlers.search) },
  } as unknown as Parameters<typeof plugin.setup>[0])

  try {
    await indexed.promise
    expect((await search({ query: "#2291" })).results[0]).toMatchObject({ sessionID: session.id, project: "Storefront" })
    expect((await search({ query: "fix/retry" })).results[0]?.sessionID).toBe(session.id)
  } finally {
    await cleanup?.()
    server.stop(true)
  }
})
