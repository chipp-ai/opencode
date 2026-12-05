import { afterEach, describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Deferred, Effect, Exit } from "effect"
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
import { SessionListTool, SessionSendTool } from "../../src/tool/session-message"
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

const seed = Effect.fn("SessionMessageTest.seed")(function* () {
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


const context = (sessionID: Session.Info["id"], messageID: SessionV1.Assistant["id"], promptOps: TaskPromptOps) => ({
  sessionID,
  messageID,
  agent: "build",
  abort: new AbortController().signal,
  extra: { promptOps },
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

const recordingOps = (seen: SessionPrompt.PromptInput[], gate?: Deferred.Deferred<void>): TaskPromptOps => ({
  cancel: () => Effect.void,
  resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
  prompt: (input) =>
    Effect.gen(function* () {
      seen.push(input)
      if (gate) yield* Deferred.await(gate)
      return reply(input, "ok")
    }),
})

describe("tool.session_list and tool.session_send", () => {
  it.instance("session_list shows other recent top-level sessions, not this one, subagents or archived ones", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const other = yield* sessions.create({ title: "Billing cleanup", agent: "build" })
      const child = yield* sessions.create({ title: "a subagent", parentID: other.id })
      const archived = yield* sessions.create({ title: "Old thing" })
      yield* sessions.setArchived({ sessionID: archived.id, time: Date.now() })
      const def = yield* (yield* SessionListTool).init()
      const result = yield* def.execute({}, context(chat.id, assistant.id, recordingOps([])))
      expect(result.output).toContain(`${other.id} "Billing cleanup" agent=build`)
      expect(result.output).not.toContain(chat.id)
      expect(result.output).not.toContain(child.id)
      expect(result.output).not.toContain(archived.id)
    }),
  )

  it.instance("session_send delivers at the target's next turn, marked with the sender", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const target = yield* sessions.create({ title: "Other person", agent: "build" })
      const seen: SessionPrompt.PromptInput[] = []
      const def = yield* (yield* SessionSendTool).init()
      const result = yield* def.execute(
        { session_id: target.id, message: "The deploy is done." },
        context(chat.id, assistant.id, recordingOps(seen)),
      )
      expect(result.output).toContain("next turn")
      expect(seen).toHaveLength(1)
      expect(seen[0]?.sessionID).toBe(target.id)
      expect(seen[0]?.noReply).toBe(true)
      const part = seen[0]?.parts[0]
      expect(part?.type === "text" && part.synthetic).toBe(true)
      expect(part?.type === "text" && part.text).toContain(`from_session="${chat.id}" from_title="Parent" from_agent="build"`)
      expect(part?.type === "text" && part.text).toContain("The deploy is done.")
    }),
  )

  it.instance("session_send with wake starts a turn and returns without waiting for it", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const target = yield* sessions.create({ title: "Other person" })
      const gate = yield* Deferred.make<void>()
      const seen: SessionPrompt.PromptInput[] = []
      const def = yield* (yield* SessionSendTool).init()
      const result = yield* def.execute(
        { session_id: target.id, message: "Please look at ticket 12.", wake: true },
        context(chat.id, assistant.id, recordingOps(seen, gate)),
      )
      expect(result.metadata.wake).toBe(true)
      expect(seen[0]?.noReply).toBe(false)
      yield* Deferred.succeed(gate, undefined)
    }),
  )

  it.instance("session_send refuses this session and unknown ids", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const def = yield* (yield* SessionSendTool).init()
      const self = yield* def
        .execute({ session_id: chat.id, message: "hi" }, context(chat.id, assistant.id, recordingOps([])))
        .pipe(Effect.exit)
      const unknown = yield* def
        .execute({ session_id: "ses_doesnotexist", message: "hi" }, context(chat.id, assistant.id, recordingOps([])))
        .pipe(Effect.exit)
      expect(Exit.isFailure(self)).toBe(true)
      expect(Exit.isFailure(unknown)).toBe(true)
    }),
  )

  off.instance("the session tools are offered only with background subagents on", () =>
    Effect.gen(function* () {
      const build = yield* (yield* Agent.Service).get("build")
      const ids = (yield* (yield* ToolRegistry.Service).tools({ ...ref, agent: build })).map((tool) => tool.id)
      expect(ids).not.toContain("session_send")
      expect(ids).not.toContain("session_list")
    }),
  )

  it.instance("the session tools are offered with background subagents on", () =>
    Effect.gen(function* () {
      const build = yield* (yield* Agent.Service).get("build")
      const ids = (yield* (yield* ToolRegistry.Service).tools({ ...ref, agent: build })).map((tool) => tool.id)
      expect(ids).toEqual(expect.arrayContaining(["session_send", "session_list"]))
    }),
  )
})
