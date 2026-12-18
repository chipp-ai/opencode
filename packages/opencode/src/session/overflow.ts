import type { Config } from "@/config/config"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import type { MessageV2 } from "./message-v2"

const COMPACTION_BUFFER = 20_000

/**
 * The compaction settings for one model: the global block with that model's
 * `compaction.models` entry on top. Every reader of a threshold, guard or
 * tail value goes through here, so they always agree for the running model.
 */
export function settings(input: { cfg: ConfigV1.Info; model: Provider.Model }) {
  const { models, ...base } = input.cfg.compaction ?? {}
  return { ...base, ...models?.[input.model.id] }
}

export function usable(input: { cfg: ConfigV1.Info; model: Provider.Model; outputTokenMax?: number }) {
  const context = input.model.limit.context
  if (context === 0) return 0

  const reserved =
    input.cfg.compaction?.reserved ??
    Math.min(COMPACTION_BUFFER, ProviderTransform.maxOutputTokens(input.model, input.outputTokenMax))
  return input.model.limit.input
    ? Math.max(0, input.model.limit.input - reserved)
    : Math.max(0, context - ProviderTransform.maxOutputTokens(input.model, input.outputTokenMax))
}

/**
 * Tokens at which automatic compaction starts: `compaction.threshold` of the
 * usable window, or the whole usable window when no threshold is set.
 */
export function trigger(input: { cfg: ConfigV1.Info; model: Provider.Model; outputTokenMax?: number }) {
  const room = usable(input)
  const threshold = settings(input).threshold
  return threshold === undefined ? room : Math.floor(room * threshold)
}

export function count(tokens: SessionV1.Assistant["tokens"]) {
  return tokens.total || tokens.input + tokens.output + tokens.cache.read + tokens.cache.write
}

export function isOverflow(input: {
  cfg: ConfigV1.Info
  tokens: SessionV1.Assistant["tokens"]
  model: Provider.Model
  outputTokenMax?: number
}) {
  if (input.cfg.compaction?.auto === false) return false
  if (input.model.limit.context === 0) return false

  return count(input.tokens) >= trigger(input)
}
