import path from "path"
import { stat } from "fs/promises"
import { Effect, Schema } from "effect"
import { Global } from "@opencode-ai/core/global"
import { Slug } from "@opencode-ai/core/util/slug"
import { InstanceRef } from "@/effect/instance-ref"
import type { InstanceContext } from "@/project/instance-context"

/**
 * A temporary git worktree for one subagent (`isolation: "worktree"` on the task tool and on a
 * workflow's `agent()`). Kept in the child session's metadata so a resumed task runs in it again.
 */
export const Info = Schema.Struct({
  /** The repository's top level the worktree was made from. */
  repo: Schema.String,
  /** The worktree's top level. */
  directory: Schema.String,
  /** Where the subagent runs: the worktree path matching the directory the task was started from. */
  workdir: Schema.String,
  branch: Schema.String,
  base: Schema.String,
})
export type Info = Schema.Schema.Type<typeof Info>

export const fromMetadata = (metadata: Record<string, unknown> | undefined) =>
  Schema.decodeUnknownOption(Info)(metadata?.worktree)

/** Creates a worktree on a new branch from HEAD of the repository that contains `from`. */
export const create = Effect.fn("TaskWorktree.create")(function* (from: string) {
  if (!(yield* isDirectory(from))) return yield* fail(from)
  const top = yield* git(["rev-parse", "--show-toplevel"], from)
  if (top.code !== 0)
    return yield* Effect.fail(
      new Error(
        `isolation: "worktree" needs a git repository, and ${from} is not inside one. Pass \`repo\` with the path of a git repository, or drop isolation.`,
      ),
    )
  const head = yield* git(["rev-parse", "HEAD"], top.stdout)
  if (head.code !== 0)
    return yield* Effect.fail(new Error(`isolation: "worktree" needs a commit to branch from, and ${top.stdout} has none yet.`))
  const slug = Slug.create()
  const info: Info = {
    repo: top.stdout,
    directory: path.join(Global.Path.data, "worktree", "task", `${path.basename(top.stdout)}-${slug}`),
    workdir: "",
    branch: `opencode/task-${slug}`,
    base: head.stdout,
  }
  const added = yield* git(["worktree", "add", "-b", info.branch, info.directory, info.base], info.repo)
  if (added.code !== 0)
    return yield* Effect.fail(new Error(`Could not create a worktree of ${info.repo}: ${added.stderr || added.stdout}`))
  return { ...info, workdir: path.join(info.directory, path.relative(info.repo, from)) }
})

/**
 * Called once the subagent's job has ended. A worktree with no uncommitted changes and no new
 * commits is removed together with its branch; otherwise it stays, and the note says where.
 */
export const finish = Effect.fn("TaskWorktree.finish")(function* (info: Info) {
  if (!(yield* isDirectory(info.directory)))
    return `<worktree removed="true">The worktree ${info.directory} no longer exists.</worktree>`
  const status = yield* git(["status", "--porcelain"], info.directory)
  const ahead = yield* git(["rev-list", "--count", `${info.base}..HEAD`], info.directory)
  const files = status.stdout ? status.stdout.split("\n").length : 0
  const commits = Number(ahead.stdout) || 0
  if (status.code === 0 && files === 0 && commits === 0) {
    yield* git(["worktree", "remove", "--force", info.directory], info.repo)
    yield* git(["branch", "-D", info.branch], info.repo)
    return `<worktree removed="true">The subagent changed nothing, so its worktree was removed.</worktree>`
  }
  return [
    `<worktree path="${info.directory}" branch="${info.branch}" base="${info.base.slice(0, 12)}" uncommitted_files="${files}" commits="${commits}">`,
    `The subagent's changes are in this worktree of ${info.repo}. Review them, then merge the branch or delete it (git worktree remove --force <path>; git branch -D <branch>).`,
    "</worktree>",
  ].join("\n")
})

/**
 * Runs `effect` in the instance of the worktree's directory, so the subagent's tools (shell, edit,
 * read) resolve paths there. The instance is disposed afterwards so its MCP servers and watchers
 * do not outlive the run.
 */
export const within = <A, E, R>(workdir: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const instances = yield* runtime()
    if (!(yield* isDirectory(workdir))) return yield* fail(workdir)
    return yield* Effect.acquireUseRelease(
      Effect.promise(() => instances.load({ directory: workdir })),
      (ctx) => effect.pipe(Effect.provideService(InstanceRef, ctx)),
      (ctx) => Effect.promise(() => instances.disposeInstance(ctx)).pipe(Effect.ignore),
    )
  })

/** Like `within`, without disposing: for a cancel that must reach a run already loaded there. */
export const touching = <A, E, R>(workdir: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const instances = yield* runtime()
    const ctx = yield* Effect.promise(() => instances.load({ directory: workdir }))
    return yield* effect.pipe(Effect.provideService(InstanceRef, ctx))
  })

type Instances = {
  load: (input: { directory: string }) => Promise<InstanceContext>
  disposeInstance: (ctx: InstanceContext) => Promise<void>
}

// Loaded on use: the instance runtime imports the whole app graph, which imports this module.
// The explicit type keeps that cycle out of type inference.
const runtime = (): Effect.Effect<Instances> =>
  Effect.promise(() => import("@/project/instance-runtime").then((mod): Instances => mod.InstanceRuntime))

const isDirectory = (directory: string) =>
  Effect.promise(() => stat(directory).then((info) => info.isDirectory(), () => false))

function fail(directory: string) {
  return Effect.fail(new Error(`The directory ${directory} does not exist.`))
}

const git = (args: string[], cwd: string) =>
  Effect.promise(async () => {
    const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { code, stdout: stdout.trim(), stderr: stderr.trim() }
  })

export * as TaskWorktree from "./task-worktree"
