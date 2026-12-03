import { describe, expect, test } from "bun:test"
import { shownRequest } from "../../src/util/shown-request"

describe("shownRequest", () => {
  test("keeps the shown request while a newer one sorts before it", () => {
    const subagent = { id: "que_2", from: "subagent" }
    // A root session's request arrives with a smaller id and sorts first.
    const root = { id: "que_1", from: "root" }
    expect(shownRequest([subagent])).toBe(subagent)
    expect(shownRequest([root, subagent], subagent)).toBe(subagent)
  })

  test("matches by id, since V2 rebuilds request objects on every recompute", () => {
    const rebuilt = { id: "que_2" }
    expect(shownRequest([{ id: "que_1" }, rebuilt], { id: "que_2" })).toBe(rebuilt)
  })

  test("moves to the first request once the shown one is answered", () => {
    const next = { id: "que_3" }
    expect(shownRequest([next], { id: "que_2" })).toBe(next)
    expect(shownRequest([], { id: "que_2" })).toBeUndefined()
  })
})
