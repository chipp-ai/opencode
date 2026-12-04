// Keyboard rules for the question dock that do not depend on the DOM tree, so they can be tested on their own.
// Adapted from upstream 3347afd09b (#58494, IME-safe keys and the arrival guard) and 929ab4252a (#68008,
// Cmd/Ctrl+Enter during the arrival guard).

type KeyLike = Pick<KeyboardEvent, "key" | "keyCode" | "ctrlKey" | "metaKey" | "isComposing">

/**
 * True while an input method editor is composing text (Japanese, Chinese, Korean and similar input). Enter and Escape
 * then confirm or cancel the composition and must not also commit or dismiss the answer. Safari reports those keys as
 * keyCode 229 with isComposing already false, so both are checked.
 */
export function composing(event: Pick<KeyboardEvent, "isComposing" | "keyCode">) {
  return event.isComposing || event.keyCode === 229
}

/** A gap longer than this between keys means the person stopped typing their chat draft. */
export const TYPING_PAUSE_MS = 800

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"])

/**
 * The dock takes focus when a question appears. Someone typing a chat draft at that moment would otherwise answer the
 * question with the keys still in flight, Cmd/Ctrl+Enter (send the draft) included. While the guard holds, each key
 * closer than a pause to the one before is dropped; a pause (or a click, handled by the caller) ends the guard.
 *
 * `typedAt` is when the last key was pressed anywhere in the document before the question appeared.
 */
export function arrivalGuard(typedAt: number, now: number) {
  let typed = typedAt
  let guarding = now - typed < TYPING_PAUSE_MS
  return {
    get active() {
      return guarding
    },
    release() {
      guarding = false
    },
    /** Returns true when the key must be dropped. */
    drop(event: KeyLike, at: number) {
      if (!guarding || MODIFIER_KEYS.has(event.key)) return false
      // Other shortcuts pass. Cmd/Ctrl+Enter does not: it sends the chat draft and would also send the question.
      if ((event.ctrlKey || event.metaKey) && event.key !== "Enter") return false
      guarding = at - typed < TYPING_PAUSE_MS
      typed = at
      return guarding
    },
  }
}

let lastKeyAt = Number.NEGATIVE_INFINITY

if (typeof document !== "undefined")
  document.addEventListener("keydown", () => (lastKeyAt = performance.now()), { capture: true, passive: true })

/** When the last key was pressed anywhere in the document. */
export function lastKeyTime() {
  return lastKeyAt
}
