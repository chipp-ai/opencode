import { isUtf8 } from "node:buffer"
import { Effect } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"

const BOM_CODE = 0xfeff
const BOM = String.fromCharCode(BOM_CODE)

export function split(text: string) {
  if (text.charCodeAt(0) !== BOM_CODE) return { bom: false, text }
  return { bom: true, text: text.slice(1) }
}

export function join(text: string, bom: boolean) {
  const stripped = split(text).text
  if (!bom) return stripped
  return BOM + stripped
}

export const readFile = Effect.fn("Bom.readFile")(function* (fs: FSUtil.Interface, filePath: string) {
  return split(new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* fs.readFile(filePath)))
})

/** Why a file that is not valid UTF-8 is not rewritten as text (upstream b4d81f04ad, #64868). */
export const invalidUtf8Message = (filePath: string) =>
  `File ${filePath} is not valid UTF-8. It was left unchanged because rewriting it as text would replace every byte that is not UTF-8 with U+FFFD; change it with a tool that preserves its bytes, or convert it to UTF-8 first.`

/**
 * Read a file that is about to be rewritten as text. Decoding replaces invalid bytes with U+FFFD, so writing the
 * result back would corrupt every byte that is not UTF-8 (a Latin-1 or binary file); such a file fails instead.
 */
export const readEditableFile = Effect.fn("Bom.readEditableFile")(function* (fs: FSUtil.Interface, filePath: string) {
  const bytes = yield* fs.readFile(filePath)
  if (!isUtf8(bytes)) return yield* Effect.fail(new Error(invalidUtf8Message(filePath)))
  return split(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes))
})

export const syncFile = Effect.fn("Bom.syncFile")(function* (fs: FSUtil.Interface, filePath: string, bom: boolean) {
  const current = yield* readFile(fs, filePath)
  if (current.bom === bom) return current.text
  yield* fs.writeWithDirs(filePath, join(current.text, bom))
  return current.text
})
