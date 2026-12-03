import { expect } from "bun:test"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect } from "effect"
import { Config } from "../../src/config/config"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { McpAuth } from "../../src/mcp/auth"
import { MCP } from "../../src/mcp/index"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([MCP.node, McpAuth.node, EventV2Bridge.node, Config.node, CrossSpawnSpawner.node, FSUtil.node]),
  ),
)

const remote = (url: string) => ({ type: "remote" as const, url, oauth: false as const })

/**
 * A server written the way the MCP SDK's own examples keep sessions: a map from session id to transport, and
 * `400 Bad Request: No valid session ID provided` for any non-initialize request whose session is not in the map.
 * `restart()` empties the map, as a process restart does.
 */
function sessionMapServer() {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>()
      const seen = { initializations: 0, calls: 0, refused: 0 }
      const open = async () => {
        const protocol = new Server({ name: "session-map", version: "1.0.0" }, { capabilities: { tools: {} } })
        protocol.setRequestHandler(ListToolsRequestSchema, () =>
          Promise.resolve({ tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] }),
        )
        protocol.setRequestHandler(CallToolRequestSchema, () => {
          seen.calls++
          return Promise.resolve({ content: [{ type: "text", text: "ok" }] })
        })
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (id) => void sessions.set(id, transport),
        })
        await protocol.connect(transport)
        return transport
      }
      const http = Bun.serve({
        port: 0,
        async fetch(request) {
          if (request.method !== "POST") return new Response(null, { status: 405 })
          const session = request.headers.get("mcp-session-id")
          const existing = session ? sessions.get(session) : undefined
          if (existing) return existing.handleRequest(request)
          const body = await request.clone().json()
          if (!session && isInitializeRequest(body)) {
            seen.initializations++
            return (await open()).handleRequest(request, { parsedBody: body })
          }
          seen.refused++
          return Response.json(
            { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: No valid session ID provided" }, id: null },
            { status: 400 },
          )
        },
      })
      return {
        url: http.url.toString(),
        seen,
        restart: () => sessions.clear(),
        close: () => http.stop(true),
      }
    }),
    (server) => Effect.sync(server.close),
  )
}

it.instance("a tool call after a remote server restart reconnects and runs once (400 no valid session)", () =>
  Effect.gen(function* () {
    const server = yield* sessionMapServer()
    const mcp = yield* MCP.Service
    yield* mcp.add("restarting", remote(server.url))
    const tool = (yield* mcp.tools())["restarting_echo"]
    expect(tool).toBeDefined()

    server.restart()
    const result = yield* Effect.promise(() => tool!.client.callTool({ name: "echo", arguments: {} }))

    expect(result.content).toEqual([{ type: "text", text: "ok" }])
    expect(server.seen).toEqual({ initializations: 2, calls: 1, refused: 1 })
  }),
)

it.effect("sessionExpiryFetch leaves other 400s and session-less requests alone", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        fetch: (request) =>
          new Response(request.headers.get("x-body") ?? "", { status: Number(request.headers.get("x-status")) }),
      }),
    ),
    (server) =>
      Effect.promise(async () => {
        const send = (headers: Record<string, string>) =>
          MCP.sessionExpiryFetch(server.url, { method: "POST", headers }).then((response) => response.status)
        const gone = "Bad Request: No valid session ID provided"
        expect(await send({ "x-status": "400", "x-body": gone, "mcp-session-id": "a" })).toBe(404)
        expect(
          await send({ "x-status": "400", "x-body": "Bad Request: Server not initialized", "mcp-session-id": "a" }),
        ).toBe(404)
        expect(await send({ "x-status": "400", "x-body": gone })).toBe(400)
        expect(await send({ "x-status": "400", "x-body": "invalid params", "mcp-session-id": "a" })).toBe(400)
        expect(await send({ "x-status": "500", "x-body": gone, "mcp-session-id": "a" })).toBe(500)
      }),
    (server) => Effect.sync(() => server.stop(true)),
  ),
)

it.instance("a server that refuses a just-refreshed token reports needs_auth, not failed", () =>
  Effect.gen(function* () {
    const seen = { refreshes: 0 }
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          async fetch(request) {
            const url = new URL(request.url)
            const origin = url.origin
            if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
              return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
            if (url.pathname === "/.well-known/oauth-authorization-server")
              return Response.json({
                issuer: origin,
                authorization_endpoint: `${origin}/authorize`,
                token_endpoint: `${origin}/token`,
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                token_endpoint_auth_methods_supported: ["none"],
                code_challenge_methods_supported: ["S256"],
              })
            if (url.pathname === "/token") {
              seen.refreshes++
              return Response.json({ access_token: "refreshed", refresh_token: "refresh-2", token_type: "Bearer" })
            }
            if (request.method !== "POST") return new Response(null, { status: 405 })
            // Every token is refused, the refreshed one included.
            return new Response("Unauthorized", {
              status: 401,
              headers: {
                "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
              },
            })
          },
        }),
      ),
      (server) => Effect.sync(() => server.stop(true)),
    )
    const url = new URL("/mcp", server.url).toString()
    const auth = yield* McpAuth.Service
    yield* auth.updateClientInfo("refused", { clientId: "client" }, url)
    yield* auth.updateTokens("refused", { accessToken: "stale", refreshToken: "refresh-1" }, url)

    const mcp = yield* MCP.Service
    const result = yield* mcp.add("refused", { type: "remote", url })

    expect(seen.refreshes).toBeGreaterThan(0)
    expect((result.status as Record<string, { status: string }>)["refused"]).toEqual({ status: "needs_auth" })
  }),
)
