import * as Tool from "./tool"
import DESCRIPTION from "./workflow.txt"
import { Effect, Option, Schema, Scope, Semaphore } from "effect"
import { WorkflowSandbox } from "@opencode-ai/core/workflow/sandbox"
import { BackgroundJob } from "@/background/job"
import { Session } from "@/session/session"
import { TaskTool, type TaskPromptOps } from "./task"

export const id = "workflow"

const MAX_CONCURRENCY = 8
const MAX_AGENTS = 100
/** The script's result goes into the parent's context, so it is capped. */
const MAX_RESULT_CHARS = 30_000

export const Parameters = Schema.Struct({
  description: Schema.String.annotate({ description: "A short (3-5 words) description of the workflow" }),
  script: Schema.String.annotate({
    description: "The workflow script: the body of an async function using agent/parallel/pipeline/phase/log/args",
  }),
  args: Schema.optional(Schema.Unknown).annotate({ description: "Any JSON value, available to the script as `args`" }),
  concurrency: Schema.optional(Schema.Number).annotate({
    description: `Most subagents running at once (default 4, max ${MAX_CONCURRENCY})`,
  }),
  max_agents: Schema.optional(Schema.Number).annotate({
    description: `Most subagents the workflow may start in total (default 20, max ${MAX_AGENTS})`,
  }),
})

const AgentOptions = Schema.Struct({
  subagent_type: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  isolation: Schema.optional(Schema.Literal("worktree")),
  repo: Schema.optional(Schema.String),
})

export const WorkflowTool = Tool.define(
  id,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const sessions = yield* Session.Service
    const scope = yield* Scope.Scope
    const taskInfo = yield* TaskTool

    const run = Effect.fn("WorkflowTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      const ops = ctx.extra?.promptOps as TaskPromptOps
      if (!ops) return yield* Effect.fail(new Error("WorkflowTool requires promptOps in ctx.extra"))
      yield* ctx.ask({
        permission: id,
        patterns: ["*"],
        always: ["*"],
        metadata: { description: params.description },
      })

      const task = yield* taskInfo.init()
      const concurrency = clamp(params.concurrency, 4, MAX_CONCURRENCY)
      const maxAgents = clamp(params.max_agents, 20, MAX_AGENTS)
      const semaphore = yield* Semaphore.make(concurrency)
      const context = yield* Effect.context<never>()
      const abort = new AbortController()
      const progress: string[] = []
      const note = (line: string) => progress.push(line)
      let started = 0

      // One subagent through the task tool's own foreground path: same child sessions,
      // permissions, depth limit, worktree isolation and cancellation as a direct task call.
      const agent = (prompt: string, raw?: unknown) => {
        const opts = Schema.decodeUnknownSync(AgentOptions)(raw ?? {})
        if (started >= maxAgents)
          return Promise.reject(new Error(`This workflow already started its ${maxAgents} agents (max_agents).`))
        started++
        const number = started
        const label = opts.label ?? prompt.slice(0, 60)
        const dispatch = semaphore.withPermits(1)(
          Effect.gen(function* () {
            note(`agent ${number} started: ${label}`)
            const result = yield* task.execute(
              {
                description: label.slice(0, 60),
                prompt,
                subagent_type: opts.subagent_type ?? "general",
                isolation: opts.isolation,
                repo: opts.repo,
              },
              {
                ...ctx,
                abort: abort.signal,
                extra: { ...ctx.extra, bypassAgentCheck: true },
                metadata: () => Effect.void,
              },
            )
            note(`agent ${number} done: ${label}`)
            return resultText(result.output)
          }).pipe(
            Effect.tapCause(() => Effect.sync(() => note(`agent ${number} failed: ${label}`))),
          ),
        )
        return Effect.runPromiseWith(context)(dispatch, { signal: abort.signal })
      }

      const parallel = (thunks: ReadonlyArray<() => Promise<unknown>>) =>
        Promise.all(thunks.map((thunk) => Promise.resolve().then(thunk).catch(() => null)))

      const pipeline = (
        items: ReadonlyArray<unknown>,
        ...stages: ReadonlyArray<(prev: unknown, item: unknown, index: number) => Promise<unknown>>
      ) =>
        Promise.all(
          items.map((item, index) =>
            stages.reduce<Promise<unknown>>(
              (prev, stage) => prev.then((value) => (value === null && stage !== stages[0] ? null : stage(value, item, index))),
              Promise.resolve(undefined),
            ).catch(() => null),
          ),
        )

      const script = Effect.tryPromise({
        try: () =>
          WorkflowSandbox.run(params.script, {
            agent,
            parallel,
            pipeline,
            phase: (title) => note(`== ${title} ==`),
            log: (message) => note(String(message)),
            budget: { total: null },
            args: parseArgs(params.args),
          }),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }).pipe(
        Effect.map((value) => render(params.description, progress, value === undefined ? "" : JSON.stringify(value, null, 2))),
        Effect.onInterrupt(() => Effect.sync(() => abort.abort())),
      )

      const jobID = `wf_${crypto.randomUUID()}`
      const metadata = { parentSessionId: ctx.sessionID, workflow: true }
      yield* background.start({ id: jobID, type: id, title: params.description, metadata, run: script })

      const inject = (state: "completed" | "error", text: string) =>
        Effect.gen(function* () {
          const parent = yield* sessions.get(ctx.sessionID)
          yield* ops.prompt({
            sessionID: ctx.sessionID,
            agent: parent.agent ?? ctx.agent,
            parts: [
              {
                type: "text",
                synthetic: true,
                text: [
                  `<workflow id="${jobID}" state="${state}">`,
                  state === "completed" ? text : render(params.description, progress, `Error: ${text}`),
                  "</workflow>",
                ].join("\n"),
              },
            ],
          })
        }).pipe(Effect.ignore)

      yield* background.wait({ id: jobID }).pipe(
        Effect.flatMap((result) => {
          if (result.info?.status === "completed") return inject("completed", result.info.output ?? "")
          if (result.info?.status === "error") return inject("error", result.info.error ?? "")
          return Effect.void
        }),
        Effect.forkIn(scope, { startImmediately: true }),
      )

      return {
        title: params.description,
        metadata: { ...metadata, jobId: jobID, concurrency, maxAgents },
        output: [
          `<workflow id="${jobID}" state="running">`,
          `Workflow started in the background (up to ${concurrency} agents at once, ${maxAgents} in total). You will be notified with its result when it ends.`,
          "Do not poll it or redo its work. Continue with other work, or tell the user what you started and end your response.",
          "</workflow>",
        ].join("\n"),
      }
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        run(params, ctx).pipe(Effect.orDie),
    }
  }),
)

/** Models often send a JSON value for an untyped parameter as a string; the script wants the value. */
function parseArgs(args: unknown) {
  if (typeof args !== "string") return args
  const trimmed = args.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return args
  return Option.getOrElse(Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(trimmed), () => args)
}

function clamp(value: number | undefined, fallback: number, max: number) {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(1, Math.floor(value)))
}

/** The subagent's reply out of the task tool's `<task>` envelope, plus any worktree note. */
export function resultText(output: string) {
  const match = /<task_result>\n([\s\S]*)\n<\/task_result>(?:\n(<worktree[\s\S]*<\/worktree>))?/.exec(output)
  if (!match) return output
  return [match[1], match[2]].filter(Boolean).join("\n")
}

function render(description: string, progress: string[], result: string) {
  const capped =
    result.length > MAX_RESULT_CHARS
      ? `${result.slice(0, MAX_RESULT_CHARS)}\n[result cut at ${MAX_RESULT_CHARS} characters; return less from the script]`
      : result
  return [
    `<summary>Workflow: ${description}</summary>`,
    `<progress>\n${progress.slice(-60).join("\n")}\n</progress>`,
    `<result>\n${capped}\n</result>`,
  ].join("\n")
}
