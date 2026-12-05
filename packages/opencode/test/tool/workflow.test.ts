import { afterEach, describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Deferred, Effect } from "effect"
import { Agent } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { Session } from "@/session/session"
import type { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID } from "../../src/session/schema"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import type { TaskPromptOps } from "../../src/tool/task"
import { WorkflowTool, resultText } from "../../src/tool/workflow"
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})

const ref = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }

const layer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  LayerNode.compile(
    LayerNode.group([
      Agent.node,
      BackgroundJob.node,
      EventV2Bridge.node,
      Config.node,
      CrossSpawnSpawner.node,
      Session.node,
      SessionProjector.node,
      SessionRunState.node,
      SessionStatus.node,
      Truncate.node,
      ToolRegistry.node,
      Database.node,
      RuntimeFlags.node,
      Ripgrep.node,
    ]),
    [[RuntimeFlags.node, RuntimeFlags.layer(flags)]],
  )

const off = testEffect(layer())
const it = testEffect(layer({ experimentalBackgroundSubagents: true }))

const seed = Effect.fn("WorkflowToolTest.seed")(function* () {
  const session = yield* Session.Service
  const chat = yield* session.create({ title: "Parent" })
  const user = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  const assistant = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "assistant",
    parentID: user.id,
    sessionID: chat.id,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
  } satisfies SessionV1.Assistant)
  return { chat, assistant }
})

function reply(input: SessionPrompt.PromptInput, text: string): SessionV1.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role: "assistant",
      parentID: input.messageID ?? MessageID.ascending(),
      sessionID: input.sessionID,
      mode: "general",
      agent: "general",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
      finish: "stop",
    },
    parts: [{ id: PartID.ascending(), messageID: id, sessionID: input.sessionID, type: "text", text }],
  }
}

const promptText = (input: SessionPrompt.PromptInput) =>
  input.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")

/**
 * Children answer with "<prompt> -> ok" after a short delay and the peak number running at once is
 * recorded; the parent's notification resolves `notified`.
 */
const harness = Effect.fn("WorkflowToolTest.harness")(function* () {
  const { chat, assistant } = yield* seed()
  const notified = yield* Deferred.make<string>()
  const stats = { running: 0, peak: 0, calls: 0 }
  const promptOps: TaskPromptOps = {
    cancel: () => Effect.void,
    resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
    prompt: (input) => {
      if (input.sessionID === chat.id)
        return Deferred.succeed(notified, promptText(input)).pipe(Effect.as(reply(input, "noted")))
      return Effect.gen(function* () {
        stats.calls++
        stats.running++
        stats.peak = Math.max(stats.peak, stats.running)
        yield* Effect.sleep("30 millis")
        stats.running--
        const text = promptText(input)
        if (text.includes("FAIL")) return yield* Effect.die(new Error("child broke"))
        return reply(input, `${text} -> ok`)
      })
    },
  }
  const def = yield* (yield* WorkflowTool).init()
  const execute = (params: Parameters<typeof def.execute>[0]) =>
    def.execute(params, {
      sessionID: chat.id,
      messageID: assistant.id,
      agent: "build",
      abort: new AbortController().signal,
      extra: { promptOps },
      messages: [],
      metadata: () => Effect.void,
      ask: () => Effect.void,
    })
  return { chat, notified, stats, execute }
})

describe("tool.workflow", () => {
  it.instance("runs a pipeline of stages in the background and reports the script's result", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, notified, stats, execute } = yield* harness()
      const result = yield* execute({
        description: "review then verify",
        script: [
          'phase("review")',
          "const out = await pipeline(args.files,",
          "  (_, f) => agent(`review ${f}`, { label: `review ${f}` }),",
          "  (prev, f) => agent(`verify ${prev}`, { label: `verify ${f}` }))",
          'log("done")',
          "return out",
        ].join("\n"),
        args: { files: ["a.ts", "b.ts", "c.ts"] },
        concurrency: 2,
      })
      expect(result.output).toContain(`state="running"`)

      const text = yield* Deferred.await(notified)
      expect(text).toContain(`state="completed"`)
      expect(text).toContain("verify review a.ts -> ok -> ok")
      expect(text).toContain("verify review c.ts -> ok -> ok")
      expect(text).toContain("== review ==")
      expect(text).toContain("agent 6 done: verify")
      expect(stats.calls).toBe(6)
      expect(stats.peak).toBe(2)
      expect(yield* sessions.children(chat.id)).toHaveLength(6)
    }),
  )

  it.instance("accepts args sent as a JSON string", () =>
    Effect.gen(function* () {
      const { notified, execute } = yield* harness()
      yield* execute({
        description: "string args",
        script: "return await parallel(args.files.map((f) => () => agent(`read ${f}`)))",
        args: '{"files":["a.ts","b.ts"]}',
      })
      const text = yield* Deferred.await(notified)
      expect(text).toContain(`state="completed"`)
      expect(text).toContain("read b.ts -> ok")
    }),
  )

  it.instance("caps the total number of agents; parallel turns failures into null", () =>
    Effect.gen(function* () {
      const { notified, stats, execute } = yield* harness()
      yield* execute({
        description: "capped",
        script: "return await parallel([1, 2, 3].map((n) => () => agent(`job ${n}`)).concat([() => agent('FAIL')]))",
        max_agents: 3,
      })
      const text = yield* Deferred.await(notified)
      expect(text).toContain(`state="completed"`)
      expect(text).toContain("job 1 -> ok")
      expect(text).toContain("job 3 -> ok")
      expect(text).toContain("null")
      expect(stats.calls).toBe(3)
    }),
  )

  it.instance("a script error ends the workflow with an error notification", () =>
    Effect.gen(function* () {
      const { notified, execute } = yield* harness()
      yield* execute({ description: "broken", script: "const fs = require('fs')\nreturn 1" })
      const text = yield* Deferred.await(notified)
      expect(text).toContain(`state="error"`)
      expect(text).toContain("require")
    }),
  )

  it.instance("is offered only with background subagents on", () =>
    Effect.gen(function* () {
      const build = yield* (yield* Agent.Service).get("build")
      const ids = (yield* (yield* ToolRegistry.Service).tools({ ...ref, agent: build })).map((tool) => tool.id)
      expect(ids).toContain("workflow")
    }),
  )

  off.instance("is not offered without background subagents", () =>
    Effect.gen(function* () {
      const build = yield* (yield* Agent.Service).get("build")
      const ids = (yield* (yield* ToolRegistry.Service).tools({ ...ref, agent: build })).map((tool) => tool.id)
      expect(ids).not.toContain("workflow")
    }),
  )

  it.effect("resultText takes the reply and worktree note out of the task envelope", () =>
    Effect.sync(() => {
      expect(
        resultText(
          '<task id="s" state="completed">\n<task_result>\nhello\n</task_result>\n<worktree removed="true">x</worktree>\n</task>',
        ),
      ).toBe('hello\n<worktree removed="true">x</worktree>')
    }),
  )
})
