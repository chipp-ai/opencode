/**
 * Send a permission or question reply and handle the answer, instead of firing it and forgetting it. The prompt only
 * clears when the server publishes the "replied" event, so if the request is already gone (a server restart, an abort,
 * a missed event) a fire-and-forget reply did nothing visible and the prompt stayed forever. A 404 means the server no
 * longer has the request: drop it locally. Any other failure is shown. Adapted from upstream 047d434aa2 (#40960).
 */
export async function sendReply(
  call: () => Promise<{ error?: unknown; response?: Response }>,
  handlers: { gone: () => void; failed: (message: string) => void },
) {
  const result = await call().catch((error: unknown) => ({ error, response: undefined }))
  if (result.error === undefined) return
  if (result.response?.status === 404) return handlers.gone()
  handlers.failed(errorMessage(result.error))
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === "object") {
    const record = error as { message?: unknown; data?: { message?: unknown } }
    if (typeof record.message === "string") return record.message
    if (typeof record.data?.message === "string") return record.data.message
  }
  return "The reply could not be sent"
}
