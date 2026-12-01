import * as Tool from "./tool"
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { Cause, Effect, Schema } from "effect"
import { CodeMode, Tool as SandboxTool, toolError } from "@opencode-ai/codemode"
import { MCP } from "@/mcp"
import { McpCatalog } from "@/mcp/catalog"
import { Agent } from "@/agent/agent"
import { Session } from "@/session/session"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { ToolJsonSchema } from "./json-schema"

export const CODE_MODE_TOOL = "execute"

// Code Mode (fork, on by default since 2026-12-01; OPENCODE_EXPERIMENTAL_CODE_MODE=false turns it off).
// The model writes ONE script that calls tools and returns only what it needs, instead of one
// model step per tool call with every intermediate result in context. The catalog covers:
//   * every connected MCP server's tools, as `tools.<server>.<tool>`, and
//   * local tools: `{tool,tools}/*.{ts,js}` files in the config directories and tools that plugins
//     register (for example a downstream plugin's per-project tool folders), as `tools.local.<id>`.
// Those tools are then left out of the model's direct tool list (see ToolRegistry.tools), which is
// where the context saving comes from. Every call a script makes runs through the SAME executor the
// direct call would: the plugin `tool.execute.before/after` hooks, the permission `ask`, the MCP
// client `callTool` or the local tool's own `execute`. So server-side scope checks, approvals and
// audit behind a tool are unchanged; only who sequences the calls changes.
const DESCRIPTION = [
  "Run a confined orchestration script with access to connected MCP tools and local (custom and plugin) tools.",
  "Prefer one script that does all the lookups and returns a short summary over many separate tool calls.",
  "A tool result that is JSON text arrives already parsed (an object or array); other text arrives as a string.",
].join("\n")

/** Namespace for local tools in the Code Mode catalog (`tools.local.<id>`). */
export const LOCAL_NAMESPACE = "local"

export const Parameters = Schema.Struct({
  code: Schema.String.annotate({
    description: "Script body executed by the confined interpreter.",
  }),
})

type CallEntry = { tool: string; status: "running" | "completed" | "error"; input?: Record<string, unknown> }

type Metadata = {
  toolCalls: CallEntry[]
  error?: boolean
}

type Attachment = NonNullable<Tool.ExecuteResult["attachments"]>[number]

type CatalogEntry = {
  path: string
  /** The flat tool id: the MCP catalog key (`<server>_<tool>`) or the local tool's id. */
  key: string
  /** First path segment: the MCP server, or LOCAL_NAMESPACE. */
  server: string
  /** Name inside that namespace. */
  local: string
  description: string
  input: SandboxTool.JsonSchema
  output?: SandboxTool.JsonSchema
  source: { type: "mcp"; tool: MCP.McpTool } | { type: "local"; tool: Tool.Def }
}

/** The namespace local tools use: LOCAL_NAMESPACE unless an MCP server already has that name. */
function localNamespace(servers: readonly string[]) {
  return servers.includes(LOCAL_NAMESPACE) ? `${LOCAL_NAMESPACE}_tools` : LOCAL_NAMESPACE
}

function localEntries(local: readonly Tool.Def[], servers: readonly string[]): CatalogEntry[] {
  const namespace = localNamespace(servers)
  return local
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map((tool) => ({
      path: `${namespace}.${tool.id}`,
      key: tool.id,
      server: namespace,
      local: tool.id,
      description: tool.description ?? "",
      input: ToolJsonSchema.fromTool(tool) as SandboxTool.JsonSchema,
      source: { type: "local", tool },
    }))
}

function groupByServer(mcpTools: Record<string, MCP.McpTool>, servers: readonly string[]): Map<string, CatalogEntry[]> {
  const byLongest = [...servers].sort((a, b) => b.length - a.length)
  const groups = new Map<string, CatalogEntry[]>()
  for (const key of Object.keys(mcpTools).sort((a, b) => a.localeCompare(b))) {
    const server =
      byLongest.find((name) => key.startsWith(name + "_")) ?? (key.includes("_") ? key.slice(0, key.indexOf("_")) : key)
    const local = server && key.startsWith(server + "_") ? key.slice(server.length + 1) : key
    const tool = mcpTools[key]!
    const entry: CatalogEntry = {
      path: `${server}.${local}`,
      key,
      server,
      local,
      description: tool.def.description ?? "",
      input: tool.def.inputSchema as SandboxTool.JsonSchema,
      output: tool.def.outputSchema as SandboxTool.JsonSchema | undefined,
      source: { type: "mcp", tool },
    }
    groups.set(server, [...(groups.get(server) ?? []), entry])
  }
  return groups
}

function catalogOf(mcpTools: Record<string, MCP.McpTool>, servers: readonly string[], local: readonly Tool.Def[]) {
  return [...[...groupByServer(mcpTools, servers).values()].flat(), ...localEntries(local, servers)]
}

export function describeCatalog(
  mcpTools: Record<string, MCP.McpTool>,
  servers: readonly string[],
  local: readonly Tool.Def[] = [],
): string {
  return CodeMode.make({
    tools: toolTree(catalogOf(mcpTools, servers, local), () => () =>
      Effect.fail(toolError("Tool preview is not executable.")),
    ),
  }).instructions()
}

/**
 * JSON text becomes data, so a script can use `result.items` without a JSON.parse step. Only a
 * whole-text object or array counts: a truncated result (with its notice appended) or plain prose
 * stays a string.
 */
function parseJsonText(text: string): unknown {
  const trimmed = text.trim()
  if (!(trimmed.startsWith("{") && trimmed.endsWith("}")) && !(trimmed.startsWith("[") && trimmed.endsWith("]")))
    return text
  try {
    return JSON.parse(trimmed)
  } catch {
    return text
  }
}

const lastSegment = (uri: string) => {
  const trimmed = uri.split(/[?#]/, 1)[0]!.replace(/\/+$/, "")
  const segment = trimmed.slice(trimmed.lastIndexOf("/") + 1)
  return segment.length > 0 ? segment : undefined
}

const dataUrl = (mime: string, base64: string) => `data:${mime};base64,${base64}`

function projectMcpResult(result: CallToolResult, collect: (attachment: Attachment) => void): unknown {
  const text: string[] = []
  let files = 0
  let images = 0
  const push = (attachment: Attachment) => {
    files += 1
    if (attachment.mime.startsWith("image/")) images += 1
    collect(attachment)
  }
  for (const block of result.content) {
    switch (block.type) {
      case "text":
        text.push(block.text)
        break
      case "image":
      case "audio":
        push({ type: "file", mime: block.mimeType, url: dataUrl(block.mimeType, block.data) })
        break
      case "resource": {
        if ("text" in block.resource) {
          text.push(block.resource.text)
          break
        }
        const mime = block.resource.mimeType ?? "application/octet-stream"
        push({ type: "file", mime, url: dataUrl(mime, block.resource.blob), filename: lastSegment(block.resource.uri) })
        break
      }
      case "resource_link":
        // A link is a reference, not fetchable media; hand it to the program instead of the attachment channel.
        text.push(`${block.name}: ${block.uri}`)
        break
    }
  }

  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent
  if (text.length > 0) return parseJsonText(text.join("\n"))
  if (files > 0) {
    const noun = files === images ? "image" : "file"
    return `[${files} ${noun}${files === 1 ? "" : "s"} attached to the result]`
  }
  return null
}

type Run = (input: unknown) => Effect.Effect<unknown, unknown>

function toolTree(catalog: readonly CatalogEntry[], run: (entry: CatalogEntry) => Run) {
  const tree: Record<string, Record<string, SandboxTool.Definition>> = {}
  for (const entry of catalog) {
    const namespace = (tree[entry.server] ??= {})
    namespace[entry.local] = SandboxTool.make({
      description: entry.description,
      input: entry.input,
      output: entry.output,
      run: run(entry),
    })
  }
  return tree
}

const invokeChildTool = Effect.fn("CodeMode.invokeChildTool")(function* (input: {
  plugin: Plugin.Interface
  entry: CatalogEntry & { source: { type: "mcp"; tool: MCP.McpTool } }
  args: Record<string, unknown>
  callID: string
  ctx: Tool.Context
}) {
  yield* input.plugin.trigger(
    "tool.execute.before",
    { tool: input.entry.key, sessionID: input.ctx.sessionID, callID: input.callID },
    { args: input.args },
  )
  const result: CallToolResult = yield* Effect.gen(function* () {
    yield* input.ctx.ask({ permission: input.entry.key, metadata: {}, patterns: ["*"], always: ["*"] })
    // Deliberately mirrors McpCatalog.convertTool's transport call so the MCP service stays free of tool-loop concerns.
    return yield* Effect.promise(async () => {
      const mcpTool = input.entry.source.tool
      const raw = await mcpTool.client.callTool(
        { name: mcpTool.def.name, arguments: input.args },
        CallToolResultSchema,
        {
          resetTimeoutOnProgress: true,
          signal: input.ctx.abort,
          timeout: mcpTool.timeout,
          // The MCP SDK only sends a progress token when this hook is present, enabling timeout resets.
          onprogress: () => {},
        },
      )
      if (raw.isError)
        throw new Error(
          raw.content
            .flatMap((item) => (item.type === "text" ? [item.text] : []))
            .filter((text) => text.trim())
            .join("\n\n") || "MCP tool returned an error",
        )
      return raw
    })
  }).pipe(
    Effect.withSpan("Tool.execute", {
      attributes: {
        "tool.name": input.entry.key,
        "tool.call_id": input.callID,
        "session.id": input.ctx.sessionID,
        "message.id": input.ctx.messageID,
      },
    }),
  )
  yield* input.plugin.trigger(
    "tool.execute.after",
    { tool: input.entry.key, sessionID: input.ctx.sessionID, callID: input.callID, args: input.args },
    result,
  )
  return result
})

/**
 * One local tool call from a script, through the same steps session/tools.ts runs for a direct
 * call: `tool.execute.before`, the tool's own `execute` (which asks permission itself where it
 * needs to, and for a plugin tool truncates its output), `tool.execute.after`. The child context
 * keeps the session, message, agent, abort signal and `ask` of the `execute` call; its `metadata`
 * is a no-op, because the execute part's metadata is the running list of child calls and a child
 * tool's title must not overwrite it.
 */
const invokeLocalTool = Effect.fn("CodeMode.invokeLocalTool")(function* (input: {
  plugin: Plugin.Interface
  tool: Tool.Def
  args: Record<string, unknown>
  callID: string
  ctx: Tool.Context
}) {
  const child: Tool.Context = { ...input.ctx, callID: input.callID, metadata: () => Effect.void }
  yield* input.plugin.trigger(
    "tool.execute.before",
    { tool: input.tool.id, sessionID: input.ctx.sessionID, callID: input.callID },
    { args: input.args },
  )
  const result = yield* input.tool.execute(input.args, child)
  yield* input.plugin.trigger(
    "tool.execute.after",
    { tool: input.tool.id, sessionID: input.ctx.sessionID, callID: input.callID, args: input.args },
    result,
  )
  return result
})

/** Tools the registry exposes beside MCP: config-directory tool files and plugin tools, read per call. */
export type LocalTools = () => Effect.Effect<readonly Tool.Def[]>

export const make = (localTools: LocalTools) => Tool.define(
  CODE_MODE_TOOL,
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    const agents = yield* Agent.Service
    const sessions = yield* Session.Service
    const plugin = yield* Plugin.Service

    const init: Tool.DefWithoutID<typeof Parameters, Metadata> = {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: Effect.fn("CodeMode.execute")(function* (params, ctx) {
        if (ctx.abort.aborted) {
          return {
            title: CODE_MODE_TOOL,
            metadata: { toolCalls: [], error: true },
            output: "Execution cancelled.",
          } satisfies Tool.ExecuteResult<Metadata>
        }
        const agent = yield* agents.get(ctx.agent)
        const session = yield* sessions.get(ctx.sessionID).pipe(Effect.orDie)
        const ruleset = Permission.merge(agent.permission, session.permission ?? [])
        const mcpTools = Permission.visibleTools(yield* mcp.tools(), ruleset)
        const servers = Object.keys(yield* mcp.clients()).map(McpCatalog.sanitize)
        const local = Object.values(
          Permission.visibleTools(Object.fromEntries((yield* localTools()).map((tool) => [tool.id, tool])), ruleset),
        )
        const catalog = catalogOf(mcpTools, servers, local)

        const calls: CallEntry[] = []
        const attachments: Attachment[] = []
        const publish = () =>
          ctx.metadata({ title: CODE_MODE_TOOL, metadata: { toolCalls: calls.map((c) => ({ ...c })) } })

        let childCalls = 0
        const callTool = (entry: CatalogEntry) => (input: unknown) =>
          Effect.gen(function* () {
            childCalls += 1
            const args = (input ?? {}) as Record<string, unknown>
            const callID = `${ctx.callID ?? entry.key}/${childCalls}`
            if (entry.source.type === "local") {
              const result = yield* invokeLocalTool({ plugin, tool: entry.source.tool, args, callID, ctx })
              for (const attachment of result.attachments ?? []) attachments.push(attachment)
              return parseJsonText(result.output)
            }
            const result = yield* invokeChildTool({
              plugin,
              entry: entry as CatalogEntry & { source: { type: "mcp"; tool: MCP.McpTool } },
              args,
              callID,
              ctx,
            })
            return projectMcpResult(result, (attachment: Attachment) => void attachments.push(attachment))
          }).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
              const error = Cause.squash(cause)
              return Effect.fail(toolError(error instanceof Error ? error.message : String(error), error))
            }),
          )

        const runtime = CodeMode.make({
          tools: toolTree(catalog, callTool),
          onToolCallStart: ({ index, name, input }) =>
            Effect.suspend(() => {
              const shown = (() => {
                if (input === null || input === undefined) return
                if (typeof input === "object" && !Array.isArray(input)) {
                  const value = input as Record<string, unknown>
                  return Object.keys(value).length > 0 ? value : undefined
                }
                return { input }
              })()
              calls[index] = { tool: name, status: "running", ...(shown ? { input: shown } : {}) }
              return publish()
            }),
          onToolCallEnd: ({ index, outcome }) =>
            Effect.suspend(() => {
              const current = calls[index]
              if (current) calls[index] = { ...current, status: outcome === "success" ? "completed" : "error" }
              return publish()
            }),
        })

        const abort = Effect.callback<void>((resume) => {
          if (ctx.abort.aborted) return resume(Effect.void)
          const handler = () => resume(Effect.void)
          ctx.abort.addEventListener("abort", handler, { once: true })
          return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
        })
        const cancelled = (): CodeMode.Result => ({
          ok: false,
          error: { kind: "ExecutionFailure", message: "Execution cancelled." },
          toolCalls: calls.map((call) => ({ name: call.tool })),
        })

        const result = yield* Effect.raceFirst(runtime.execute(params.code), abort.pipe(Effect.map(cancelled)))
        const logs = result.logs ?? []
        const withLogs = (text: string) => {
          if (logs.length === 0) return text
          return text.length > 0 ? `${text}\n\nLogs:\n${logs.join("\n")}` : `Logs:\n${logs.join("\n")}`
        }

        if (!result.ok) {
          if (ctx.abort.aborted) {
            return {
              title: CODE_MODE_TOOL,
              metadata: { toolCalls: calls, error: true },
              output: "Execution cancelled.",
            } satisfies Tool.ExecuteResult<Metadata>
          }
          const hints = (result.error.suggestions ?? []).filter((hint) => !result.error.message.includes(hint))
          return yield* Effect.fail(new Error(withLogs([result.error.message, ...hints].join("\n"))))
        }

        // The interpreter validates returned values as plain JSON, so stringify cannot throw;
        // it yields undefined only for a program that returns undefined.
        const output =
          typeof result.value === "string"
            ? result.value
            : (JSON.stringify(result.value, null, 2) ?? String(result.value))

        return {
          title: CODE_MODE_TOOL,
          metadata: { toolCalls: calls },
          output: withLogs(output),
          ...(attachments.length > 0 ? { attachments } : {}),
        } satisfies Tool.ExecuteResult<Metadata>
      }, Effect.orDie),
    }
    return init
  }),
)

/** Code Mode over MCP tools only (no local tools); the registry uses `make` with its own tool list. */
export const CodeModeTool = make(() => Effect.succeed([]))
