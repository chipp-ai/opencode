import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

if (process.argv.includes("--hang")) {
  const pidFile = process.env.MCP_LIFECYCLE_PID_FILE
  if (!pidFile) throw new Error("MCP_LIFECYCLE_PID_FILE is required")
  await Bun.write(pidFile, String(process.pid))
  await new Promise(() => {})
}

if (process.argv.includes("--noisy-stderr")) {
  // Write far more than a pipe buffer holds to stderr before serving, waiting for the reader as
  // a real chatty server would. If nobody drains stderr this never finishes and the server never
  // answers initialize.
  const chunk = "x".repeat(4095) + "\n"
  const fs = await import("node:fs")
  for (let i = 0; i < 4096; i++) {
    for (;;) {
      try {
        fs.writeSync(2, chunk)
        break
      } catch (error) {
        // The pipe can be non-blocking: EAGAIN means it is full, so wait for the reader.
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error
        await Bun.sleep(5)
      }
    }
  }
}

const server = new Server({ name: "mcp-lifecycle-stdio", version: "1.0.0" }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, () =>
  Promise.resolve({
    tools: [
      {
        name: "current_directory",
        description: process.cwd(),
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }),
)

await server.connect(new StdioServerTransport())
