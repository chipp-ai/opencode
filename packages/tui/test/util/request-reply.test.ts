import { describe, expect, test } from "bun:test"
import { sendReply } from "../../src/util/request-reply"

const outcome = async (call: () => Promise<{ error?: unknown; response?: Response }>) => {
  const seen: string[] = []
  await sendReply(call, { gone: () => seen.push("gone"), failed: (message) => seen.push(`failed: ${message}`) })
  return seen
}

describe("sendReply", () => {
  test("does nothing more when the reply is accepted", async () => {
    expect(await outcome(async () => ({ response: new Response(null, { status: 204 }) }))).toEqual([])
  })

  test("drops the request when the server no longer has it (404)", async () => {
    const response = new Response(null, { status: 404 })
    expect(await outcome(async () => ({ error: { message: "Question request not found" }, response }))).toEqual([
      "gone",
    ])
  })

  test("reports any other failure, including a request that never reached the server", async () => {
    const response = new Response(null, { status: 500 })
    expect(await outcome(async () => ({ error: { data: { message: "boom" } }, response }))).toEqual(["failed: boom"])
    expect(
      await outcome(async () => {
        throw new Error("connection refused")
      }),
    ).toEqual(["failed: connection refused"])
  })
})
