import { describe, expect, test } from "bun:test"
import { arrivalGuard, composing, TYPING_PAUSE_MS } from "./question-keys"

const key = (key: string, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) => ({
  key,
  keyCode: 0,
  isComposing: false,
  ctrlKey: !!mods.ctrlKey,
  metaKey: !!mods.metaKey,
})

describe("composing", () => {
  test("isComposing and Safari's keyCode 229 both count as composition", () => {
    expect(composing({ isComposing: true, keyCode: 13 })).toBe(true)
    expect(composing({ isComposing: false, keyCode: 229 })).toBe(true)
    expect(composing({ isComposing: false, keyCode: 13 })).toBe(false)
  })
})

describe("arrivalGuard", () => {
  test("no guard when nobody was typing as the question arrived", () => {
    const guard = arrivalGuard(0, TYPING_PAUSE_MS + 1)
    expect(guard.active).toBe(false)
    expect(guard.drop(key("Enter"), TYPING_PAUSE_MS + 2)).toBe(false)
  })

  test("drops keys typed without a pause, then lets a key after a pause through", () => {
    const guard = arrivalGuard(1000, 1100)
    expect(guard.drop(key("a"), 1200)).toBe(true)
    expect(guard.drop(key("Enter"), 1300)).toBe(true)
    expect(guard.drop(key("1"), 1300 + TYPING_PAUSE_MS + 1)).toBe(false)
    expect(guard.active).toBe(false)
  })

  test("Cmd/Ctrl+Enter sending the chat draft is dropped; other shortcuts and modifiers pass", () => {
    const guard = arrivalGuard(1000, 1050)
    expect(guard.drop(key("Meta"), 1060)).toBe(false)
    expect(guard.drop(key("c", { metaKey: true }), 1070)).toBe(false)
    expect(guard.drop(key("Enter", { metaKey: true }), 1080)).toBe(true)
    expect(guard.drop(key("Enter", { ctrlKey: true }), 1090)).toBe(true)
  })

  test("release ends the guard", () => {
    const guard = arrivalGuard(1000, 1050)
    guard.release()
    expect(guard.drop(key("Enter"), 1060)).toBe(false)
  })
})
