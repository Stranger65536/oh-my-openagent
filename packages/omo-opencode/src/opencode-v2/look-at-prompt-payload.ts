import type { Plugin } from "@opencode/plugin"
import type { LookAtFilePart, LookAtInputPart } from "../tools/look-at/look-at-input-preparer"

type PromptInput = Parameters<Plugin.Context["session"]["prompt"]>[0]
export type LookAtPromptFile = NonNullable<PromptInput["files"]>[number]

export interface LookAtPromptPayload {
  text: string
  files: LookAtPromptFile[]
}

function isFilePart(part: LookAtInputPart): part is LookAtFilePart {
  return part.type === "file"
}

export function buildLookAtPromptPayload(prompt: string, inputParts: readonly LookAtInputPart[]): LookAtPromptPayload {
  const textParts = inputParts
    .filter((part): part is Extract<LookAtInputPart, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
  const files = inputParts.filter(isFilePart).map((part): LookAtPromptFile => ({
    uri: part.url,
    source: part.url.startsWith("data:") ? { type: "inline" } : { type: "uri", uri: part.url },
    name: part.filename,
  }))
  return { text: [prompt, ...textParts].join("\n\n"), files }
}
