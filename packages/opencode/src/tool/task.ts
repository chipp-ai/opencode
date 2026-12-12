import * as Tool from "./tool"
import DESCRIPTION from "./task.txt"
import { ToolJsonSchema } from "./json-schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { BackgroundJob } from "@/background/job"
import { Session } from "@/session/session"
import { SessionID, MessageID } from "../session/schema"
import { MessageV2 } from "../session/message-v2"
import { Agent } from "../agent/agent"
import { deriveSubagentSessionPermission } from "../agent/subagent-permissions"
import type { SessionPrompt } from "../session/prompt"
import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { Effect, Exit, Option, Schema, Scope } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Database } from "@opencode-ai/core/database/database"
import { InstanceState } from "@/effect/instance-state"
import { TaskWorktree } from "./task-worktree"
import path from "path"

export interface TaskPromptOps {
  cancel(sessionID: SessionID): Effect.Effect<void>
  resolvePromptParts(template: string): Effect.Effect<SessionPrompt.PromptInput["parts"]>
  prompt(input: SessionPrompt.PromptInput): Effect.Effect<SessionV1.WithParts>
}

const id = "task"
/** `subagent_type: "fork"`: a background copy of the calling agent with its conversation so far. */
export const FORK = "fork"
/** The workflow tool's id; subagents are denied it the same way as `task`. */
const WORKFLOW_TOOL_ID = "workflow"
const BACKGROUND_DESCRIPTION = [
  "Background mode: background=true launches the subagent asynchronously and returns immediately.",
  "Foreground is the default; use it when you need the result before continuing.",
  "Use background only for independent work that can run while you continue elsewhere.",
  "You will be notified automatically when it finishes.",
  "",
  `Fork: subagent_type="${FORK}" starts a copy of you that inherits this conversation so far and your model, and always runs in the background.`,
  "Use it for a side task that needs what you already know, so the prompt can be a short directive instead of a full briefing; its tool output stays out of your context and you get only its final report.",
  "Use a fresh agent type instead when the task is self-contained or should not be anchored on your reasoning. A fork cannot start subagents of its own.",
].join("\n")
const FORK_DIRECTIVE = [
  "<fork>",
  "You are a fork: a copy of the agent above, started by it as a background subagent. The conversation above is context you inherited; nobody is watching this fork.",
  "Do the task below directly with your tools. Do not start subagents or workflows.",
  "When you finish, reply with a concise report (what you did, what you found, file paths). That reply is the only thing the parent agent sees.",
  "</fork>",
].join("\n")
const BACKGROUND_STARTED = [
  "The task is working in the background. You will be notified automatically when it finishes.",
  "DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
  "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
].join("\n")
const BACKGROUND_UPDATED = [
  "Additional context sent to the running background task.",
  "The task is still working in the background. You will be notified automatically when it finishes.",
  "DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
  "Work on non-overlapping tasks, or briefly tell the user what you sent and end your response.",
].join("\n")

const BaseParameterFields = {
  description: Schema.String.annotate({ description: "A short (3-5 words) description of the task" }),
  prompt: Schema.String.annotate({ description: "The task for the agent to perform" }),
  subagent_type: Schema.String.annotate({ description: "The type of specialized agent to use for this task" }),
  task_id: Schema.optional(Schema.String).annotate({
    description:
      "This should only be set if you mean to resume a previous task (you can pass a prior task_id and the task will continue the same subagent session as before instead of creating a fresh one)",
  }),
  command: Schema.optional(Schema.String).annotate({ description: "The command that triggered this task" }),
  model: Schema.optional(Schema.String).annotate({
    description:
      'Override the subagent model for this invocation only (format: "provider/model-id", e.g. "anthropic/claude-sonnet-4"). Takes priority over the subagent\'s configured model. Requires the model_override permission.',
  }),
  variant: Schema.optional(Schema.String).annotate({
    description:
      'Model variant (model-specific reasoning/effort preset, e.g. "high") for this invocation only. Takes priority over the parent turn\'s variant.',
  }),
  isolation: Schema.optional(Schema.Literal("worktree")).annotate({
    description:
      'Set to "worktree" ONLY when the subagent will edit code inside a git repository, so its file changes stay apart from your checkout. Omit for read-only tasks or non-git directories. The result says where the changes are; a worktree with no changes is removed.',
  }),
  repo: Schema.optional(Schema.String).annotate({
    description:
      'With isolation "worktree": the git repository (or a directory inside it) to make the worktree from. Defaults to the session directory.',
  }),
}

const BaseParameters = Schema.Struct(BaseParameterFields)

export const Parameters = Schema.Struct({
  ...BaseParameterFields,
  background: Schema.optional(Schema.Boolean).annotate({
    description:
      "Run the agent in the background. You will be notified when it completes. DO NOT sleep, poll, or proactively check on its progress",
  }),
})

function renderOutput(input: {
  sessionID: SessionID
  state: "running" | "completed" | "error"
  summary?: string
  text: string
  worktree?: string
}) {
  const tag = input.state === "error" ? "task_error" : "task_result"
  return [
    `<task id="${input.sessionID}" state="${input.state}">`,
    ...(input.summary ? [`<summary>${input.summary}</summary>`] : []),
    `<${tag}>`,
    input.text,
    `</${tag}>`,
    ...(input.worktree ? [input.worktree] : []),
    "</task>",
  ].join("\n")
}

function optionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function parseModelOverride(model: string) {
  const pattern = model.trim()
  const slash = pattern.indexOf("/")
  if (slash <= 0 || slash === pattern.length - 1)
    return Effect.fail(new Error(`Invalid model format: "${model}". Expected "provider/model-id".`))
  return Effect.succeed({ pattern, ref: Provider.parseModel(pattern) })
}

export const TaskTool = Tool.define(
  id,
  Effect.gen(function* () {
    const agent = yield* Agent.Service
    const background = yield* BackgroundJob.Service
    const config = yield* Config.Service
    const sessions = yield* Session.Service
    const scope = yield* Scope.Scope
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service

    const run = Effect.fn("TaskTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      const cfg = yield* config.get()
      // OpenAI/GPT tool calls frequently emit "" for unused optional string fields; treat blank as unset.
      const modelParam = optionalText(params.model)
      const variantParam = optionalText(params.variant)
      const repoParam = optionalText(params.repo)
      const taskIdParam = optionalText(params.task_id)
      const forking = params.subagent_type === FORK
      const runInBackground = params.background === true || forking
      if (runInBackground && !flags.experimentalBackgroundSubagents) {
        return yield* Effect.fail(
          new Error(
            `${forking ? "A fork runs in the background, and background" : "Background"} subagents require OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true`,
          ),
        )
      }
      if (forking && (modelParam !== undefined || variantParam !== undefined)) {
        return yield* Effect.fail(new Error("A fork runs on your own model; drop `model` and `variant`."))
      }
      if (repoParam !== undefined && params.isolation !== "worktree") {
        return yield* Effect.fail(new Error('`repo` only applies with isolation: "worktree".'))
      }

      const parent = yield* sessions.get(ctx.sessionID)
      let current = parent
      let depth = 0
      while (current.parentID) {
        depth++
        current = yield* sessions.get(current.parentID)
      }
      if (depth >= (cfg.subagent_depth ?? 1)) {
        return yield* Effect.fail(
          new Error(
            `Subagent depth limit reached (${cfg.subagent_depth ?? 1}). Increase "subagent_depth" to allow nested subagents.`,
          ),
        )
      }

      const overrideModel = modelParam === undefined ? undefined : yield* parseModelOverride(modelParam)
      if (overrideModel) {
        yield* ctx.ask({
          permission: "model_override",
          patterns: [overrideModel.pattern],
          always: [overrideModel.pattern],
          metadata: {
            description: params.description,
            subagent_type: params.subagent_type,
            model: overrideModel.pattern,
          },
        })
      }

      if (!ctx.extra?.bypassAgentCheck) {
        yield* ctx.ask({
          permission: id,
          patterns: [params.subagent_type],
          always: ["*"],
          metadata: {
            description: params.description,
            subagent_type: params.subagent_type,
          },
        })
      }

      const session = taskIdParam
        ? yield* sessions.get(SessionID.make(taskIdParam)).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
        : undefined
      // A fork runs as the calling agent; resuming one keeps the agent it was started with.
      const agentName = forking ? (session?.agent ?? ctx.agent) : params.subagent_type
      const next = yield* agent.get(agentName)
      if (!next) {
        return yield* Effect.fail(new Error(`Unknown agent type: ${agentName} is not a valid agent type`))
      }

      const childPermission = forking
        ? (parent.permission ?? [])
        : deriveSubagentSessionPermission({
            parentSessionPermission: parent.permission ?? [],
            subagent: next,
          })
      // A fork never delegates further. Other subagents may only when their agent allows it.
      const delegation = [id, WORKFLOW_TOOL_ID].flatMap((permission) =>
        !forking && next.permission.some((rule) => rule.permission === permission)
          ? []
          : [{ permission, pattern: "*" as const, action: "deny" as const }],
      )
      const childToolDenies = [
        ...(forking || next.permission.some((rule) => rule.permission === "todowrite")
          ? []
          : [{ permission: "todowrite" as const, pattern: "*" as const, action: "deny" as const }]),
        ...delegation,
        ...(forking
          ? []
          : (cfg.experimental?.primary_tools?.map((permission) => ({
              permission,
              pattern: "*" as const,
              action: "deny" as const,
            })) ?? [])),
      ]
      const permission = [
        ...childPermission,
        ...childToolDenies.filter(
          (deny) =>
            !childPermission.some(
              (rule) =>
                rule.permission === deny.permission && rule.pattern === deny.pattern && rule.action === deny.action,
            ),
        ),
      ]

      // Isolation: a new session gets its own worktree; a resumed one runs in the worktree it was
      // started in, if it had one.
      const worktree = session
        ? Option.getOrUndefined(TaskWorktree.fromMetadata(session.metadata))
        : params.isolation === "worktree"
          ? yield* Effect.gen(function* () {
              const here = yield* InstanceState.directory
              return yield* TaskWorktree.create(repoParam ? path.resolve(here, repoParam) : here)
            })
          : undefined
      const inChild = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        worktree ? TaskWorktree.within(worktree.workdir, effect) : effect

      const nextSession =
        session ??
        (forking
          ? yield* inChild(
              sessions.fork({
                sessionID: ctx.sessionID,
                messageID: ctx.messageID,
                parentID: ctx.sessionID,
                title: `${params.description} (fork)`,
                agent: next.name,
                permission,
                metadata: worktree ? { worktree } : undefined,
                visibleOnly: true,
              }),
            )
          : yield* inChild(
              sessions.create({
                parentID: ctx.sessionID,
                title: params.description + ` (@${next.name} subagent)`,
                agent: next.name,
                permission,
                metadata: worktree ? { worktree } : undefined,
              }),
            ))

      const msg = yield* MessageV2.get({ sessionID: ctx.sessionID, messageID: ctx.messageID }).pipe(
        Effect.provideService(Database.Service, database),
        Effect.orDie,
      )
      if (msg.info.role !== "assistant") return yield* Effect.fail(new Error("Not an assistant message"))
      const variant = msg.info.variant

      const parentModel = { modelID: msg.info.modelID, providerID: msg.info.providerID }
      const model = forking ? parentModel : (overrideModel?.ref ?? next.model ?? parentModel)
      // Variants are model-specific, so the parent turn's variant only carries over when the
      // child inherits the parent's model; an overridden or configured model starts from its default.
      const childVariant = forking ? variant : (variantParam ?? (overrideModel || next.model ? undefined : variant))
      const metadata = {
        parentSessionId: ctx.sessionID,
        sessionId: nextSession.id,
        model,
        ...(runInBackground ? { background: true } : {}),
        ...(forking ? { fork: true } : {}),
        ...(worktree ? { worktree: worktree.directory, branch: worktree.branch } : {}),
      }

      yield* ctx.metadata({
        title: params.description,
        metadata,
      })

      const ops = ctx.extra?.promptOps as TaskPromptOps
      if (!ops) return yield* Effect.fail(new Error("TaskTool requires promptOps in ctx.extra"))
      const cancel = worktree
        ? TaskWorktree.touching(worktree.workdir, ops.cancel(nextSession.id))
        : ops.cancel(nextSession.id)
      // Runs once the whole job (with any context added through task_id) has ended.
      const settleWorktree = worktree ? TaskWorktree.finish(worktree) : Effect.succeed(undefined)

      const runTask = Effect.fn("TaskTool.runTask")(function* () {
        const resolved = yield* ops.resolvePromptParts(params.prompt)
        // The directive goes with the first prompt only; a resumed fork already has it.
        const parts = forking && !session ? [{ type: "text" as const, text: FORK_DIRECTIVE }, ...resolved] : resolved
        const result = yield* inChild(ops.prompt({
          messageID: MessageID.ascending(),
          sessionID: nextSession.id,
          model: {
            modelID: model.modelID,
            providerID: model.providerID,
          },
          variant: childVariant,
          agent: next.name,
          parts,
        }))
        if (result.info.role === "assistant" && result.info.error) {
          const message =
            "message" in result.info.error.data && typeof result.info.error.data.message === "string"
              ? result.info.error.data.message
              : result.info.error.name
          return yield* Effect.fail(new Error(`Subagent failed (task_id: ${nextSession.id}): ${message}`))
        }
        const failed = result.parts.findLast((item) => item.type === "tool" && item.state.status === "error")
        if (failed?.type === "tool" && failed.state.status === "error") {
          return yield* Effect.fail(new Error(`Subagent failed (task_id: ${nextSession.id}): ${failed.state.error}`))
        }
        return result.parts.findLast((item) => item.type === "text")?.text ?? ""
      })

      const inject = Effect.fn("TaskTool.injectBackgroundResult")(function* (
        state: "completed" | "error",
        text: string,
      ) {
        const note = yield* settleWorktree
        const currentParent = yield* sessions.get(ctx.sessionID)
        yield* ops
          .prompt({
            sessionID: ctx.sessionID,
            agent: currentParent.agent ?? ctx.agent,
            variant,
            parts: [
              {
                type: "text",
                synthetic: true,
                text: renderOutput({
                  sessionID: nextSession.id,
                  state,
                  summary:
                    state === "completed"
                      ? `Background task completed: ${params.description}`
                      : `Background task failed: ${params.description}`,
                  text,
                  worktree: note,
                }),
              },
            ],
          })
          .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }))
      })

      const notify = Effect.fn("TaskTool.notifyBackgroundResult")(function* (jobID: string) {
        yield* background.wait({ id: jobID }).pipe(
          Effect.flatMap((result) => {
            if (result.info?.status === "completed") return inject("completed", result.info.output ?? "")
            if (result.info?.status === "error") return inject("error", result.info.error ?? "")
            return settleWorktree.pipe(Effect.asVoid)
          }),
          Effect.forkIn(scope, { startImmediately: true }),
        )
      })

      if (yield* background.extend({ id: nextSession.id, run: runTask() })) {
        return {
          title: params.description,
          metadata: {
            ...metadata,
            background: true,
            jobId: nextSession.id,
          },
          output: renderOutput({
            sessionID: nextSession.id,
            state: "running",
            summary: "Background task updated",
            text: BACKGROUND_UPDATED,
          }),
        }
      }

      const info = yield* background.start({
        id: nextSession.id,
        type: id,
        title: params.description,
        metadata,
        onPromote: Effect.all([
          ctx.metadata({
            title: params.description,
            metadata: { ...metadata, background: true, jobId: nextSession.id },
          }),
          notify(nextSession.id),
        ]),
        run: runTask().pipe(Effect.onInterrupt(() => cancel)),
      })

      function backgroundResult() {
        return {
          title: params.description,
          metadata: {
            ...metadata,
            background: true,
            jobId: info.id,
          },
          output: renderOutput({
            sessionID: nextSession.id,
            state: "running",
            summary: "Background task started",
            text: BACKGROUND_STARTED,
          }),
        }
      }

      if (runInBackground) {
        yield* notify(info.id)
        return backgroundResult()
      }

      const runCancel = yield* EffectBridge.make()

      function onAbort() {
        runCancel.fork(cancel)
      }

      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          ctx.abort.addEventListener("abort", onAbort)
        }),
        () =>
          Effect.gen(function* () {
            const result = yield* Effect.raceFirst(
              background.wait({ id: nextSession.id }).pipe(Effect.map((waited) => waited.info)),
              background.waitForPromotion(nextSession.id),
            )
            if (result?.metadata?.background === true) return backgroundResult()
            const note = yield* settleWorktree
            if (result?.status === "error")
              return yield* Effect.fail(new Error([result.error ?? "Task failed", note].filter(Boolean).join("\n")))
            if (result?.status === "cancelled") return yield* Effect.fail(new Error("Task cancelled"))
            return {
              title: params.description,
              metadata,
              output: renderOutput({
                sessionID: nextSession.id,
                state: "completed",
                text: result?.output ?? "",
                worktree: note,
              }),
            }
          }),
        (_, exit) =>
          Effect.gen(function* () {
            if (Exit.hasInterrupts(exit))
              yield* Effect.all([cancel, background.cancel(nextSession.id), settleWorktree], { discard: true })
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                ctx.abort.removeEventListener("abort", onAbort)
              }),
            ),
          ),
      )
    })

    return {
      description: flags.experimentalBackgroundSubagents
        ? [DESCRIPTION, BACKGROUND_DESCRIPTION].join("\n\n")
        : DESCRIPTION,
      parameters: Parameters,
      jsonSchema: flags.experimentalBackgroundSubagents ? undefined : ToolJsonSchema.fromSchema(BaseParameters),
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        run(params, ctx).pipe(Effect.orDie),
    }
  }),
)
