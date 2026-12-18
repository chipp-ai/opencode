import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Provider } from "@/provider/provider"
import { count, settings, trigger } from "./overflow"

/**
 * Loop guards for automatic compaction. Pure: reads the session's messages,
 * no I/O.
 *
 * A compaction cannot remove the system prompt, the tool schemas, its own
 * summary or the turns it keeps. When those already read close to the
 * trigger, the next step overflows again, compacts again and continues
 * again, in a loop (one production session compacted 150 times in 45
 * minutes with a trigger about 6K tokens above that floor). Two checks stop
 * it:
 *
 * - `compaction.min_steps_between`: an automatic compaction needs at least
 *   this many finished model steps since the previous compaction.
 * - `compaction.floor_margin`: the first step after a compaction reads the
 *   floor. When the floor is at least `trigger x (1 - floor_margin)`, a
 *   compaction does not make enough room, so automatic compaction stays off
 *   until a compaction lowers the floor (a manual one, for example).
 *
 * A refusal never compacts. The session goes on and stops at the model's
 * real limit, as with `compaction.auto: false`.
 */

export type Verdict =
  | { allow: true }
  | { allow: false; reason: "min_steps"; steps: number; required: number }
  | { allow: false; reason: "floor"; floor: number; limit: number; trigger: number }

type Info = SessionV1.WithParts["info"]

function isCompactionSummary(info: Info) {
  return info.role === "assistant" && info.summary === true && !!info.finish && !info.error
}

export function guard(input: {
  cfg: ConfigV1.Info
  model: Provider.Model
  outputTokenMax?: number
  /** The session's messages, oldest first. */
  messages: readonly Info[]
  /** A finished step not yet in `messages` (the one that asked to compact). */
  current?: Info
}): Verdict {
  const { min_steps_between: minSteps, floor_margin: margin } = settings(input)
  if (minSteps === undefined && margin === undefined) return { allow: true }

  const all = input.current ? [...input.messages.filter((m) => m.id !== input.current!.id), input.current] : input.messages
  // By id, not by place in the list: `filterCompacted` puts the turns the
  // compaction kept AFTER its summary, so "what follows the summary" starts
  // with steps that ran before it. Reading those as the floor gave the full
  // pre-compaction size, and the guard then refused every later compaction
  // (2026-12-18: floor read 47K, really 31K; the session ran past its 64K
  // window). Message ids ascend with time.
  const last = all.filter(isCompactionSummary).reduce<Info | undefined>((a, m) => (!a || m.id > a.id ? m : a), undefined)
  if (!last) return { allow: true }

  const steps = all
    .filter(
      (m): m is SessionV1.Assistant =>
        m.role === "assistant" && m.summary !== true && !!m.finish && m.id > last.id,
    )
    .sort((a, b) => (a.id < b.id ? -1 : 1))

  if (minSteps !== undefined && steps.length < minSteps) {
    return { allow: false, reason: "min_steps", steps: steps.length, required: minSteps }
  }

  if (margin !== undefined && steps.length > 0) {
    const at = trigger(input)
    const floor = count(steps[0].tokens)
    const limit = Math.floor(at * (1 - margin))
    if (floor >= limit) return { allow: false, reason: "floor", floor, limit, trigger: at }
  }
  return { allow: true }
}

export * as CompactionGuard from "./compaction-guard"
