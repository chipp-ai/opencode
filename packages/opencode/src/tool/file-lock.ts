import { Effect, Semaphore } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"

// One permit per resolved path, shared by edit, write and apply_patch, so a whole-file write cannot land
// between an edit's read and its write (or the other way round) and silently drop one of the changes.
// Adapted from upstream 9290af2178 (#67091), which wraps its V2 FileWrite in the edit lock.
const locks = new Map<string, Semaphore.Semaphore>()

function lock(resolved: string) {
  const hit = locks.get(resolved)
  if (hit) return hit
  const next = Semaphore.makeUnsafe(1)
  locks.set(resolved, next)
  return next
}

/** Run `effect` holding the lock for `filePath`. */
export const withFileLock =
  (filePath: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    lock(FSUtil.resolve(filePath)).withPermits(1)(effect)

/**
 * Run `effect` holding the locks for every path. Paths are resolved, deduplicated and taken in sorted order, so two
 * callers that share files cannot each hold one lock while waiting for the other.
 */
export const withFileLocks =
  (filePaths: readonly string[]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    [...new Set(filePaths.map((filePath) => FSUtil.resolve(filePath)))]
      .sort()
      .reduceRight<Effect.Effect<A, E, R>>((inner, resolved) => lock(resolved).withPermits(1)(inner), effect)
