import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js"
import { Effect } from "effect"
import { closeMcpClient } from "@/mcp"

// Upstream 155bc7df75 (#52414): closing a streamable-HTTP client must end the server session
// (DELETE with the session id) before the local close, or the server keeps it until it expires.
function fakeServer(deleteStatus: number) {
  const seen: Array<{ method: string; session: string | null }> = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const session = request.headers.get("mcp-session-id")
      if (request.method === "GET") return new Response(null, { status: 405 })
      if (request.method === "DELETE") {
        seen.push({ method: "DELETE", session })
        return new Response(null, { status: deleteStatus })
      }
      const message = (await request.json()) as { id?: number; method: string }
      seen.push({ method: message.method, session })
      if (message.method === "initialize")
        return Response.json(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, serverInfo: { name: "t", version: "1" } },
          },
          { headers: { "mcp-session-id": "s1" } },
        )
      return new Response(null, { status: 202 })
    },
  })
  return { server, seen }
}

describe("mcp close", () => {
  test("terminates the streamable-HTTP session before closing", async () => {
    const { server, seen } = fakeServer(200)
    try {
      const client = new Client({ name: "test", version: "1" })
      await client.connect(new StreamableHTTPClientTransport(server.url))
      await Effect.runPromise(closeMcpClient(client))
      expect(seen.at(-1)).toEqual({ method: "DELETE", session: "s1" })
    } finally {
      server.stop(true)
    }
  })

  test("a server that refuses termination (405) still closes cleanly", async () => {
    const { server, seen } = fakeServer(405)
    try {
      const client = new Client({ name: "test", version: "1" })
      await client.connect(new StreamableHTTPClientTransport(server.url))
      await Effect.runPromise(closeMcpClient(client))
      expect(seen.some((entry) => entry.method === "DELETE")).toBe(true)
    } finally {
      server.stop(true)
    }
  })
})
