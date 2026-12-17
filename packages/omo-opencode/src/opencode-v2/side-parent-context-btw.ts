import type { SessionContext } from "@opencode/plugin/promise/session"

import { getBtwSideMetadata, hasBtwSideMetadataKey } from "../features/btw-side/metadata"
import {
  BTW_BOUNDARY_TEXT,
  BTW_PARENT_CONTEXT_MAX_BYTES,
  BTW_PARENT_CONTEXT_MAX_MESSAGES,
} from "../features/btw-side/parent-context-budget"
import { isSessionID } from "./tui-side-session"
import {
  MAX_RAW_PARENT_TEXT_CHARS,
  TRUNCATION_MARKER,
  messageBody,
  messageRole,
  sanitizeParentText,
  type StoredContextMessage,
} from "./side-parent-context-render"

type ContextMessage = SessionContext["messages"][number]
const SIDE_PARENT_V2_KEY = "omoV2SideParentID"
const MAX_BOUNDARY_MESSAGE_ID_CHARS = 256
const encoder = new TextEncoder()

export type BtwSideMetadataTarget =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "valid"; readonly parentID: string; readonly boundaryMessageID: string }

export type BtwSideContext = {
  readonly messages: ContextMessage[]
}

type ParentEntry = {
  readonly role: "user" | "assistant"
  readonly text: string
}

function serializedBytes(messages: readonly ContextMessage[]): number {
  return encoder.encode(JSON.stringify(messages)).byteLength
}

export function resolveBtwSideMetadata(
  session: { readonly id: string; readonly metadata?: Record<string, unknown> } | undefined,
  sideID: string,
): BtwSideMetadataTarget {
  if (!session || !hasBtwSideMetadataKey(session)) return { kind: "none" }
  const metadata = getBtwSideMetadata(session)
  if (!metadata) return { kind: "invalid" }
  const parentID = metadata.parent_session_id
  const boundaryMessageID = metadata.boundary_message_id
  if (!isSessionID(parentID) || parentID === sideID) return { kind: "invalid" }
  if (boundaryMessageID.length > MAX_BOUNDARY_MESSAGE_ID_CHARS) return { kind: "invalid" }
  const v2Parent = session.metadata?.[SIDE_PARENT_V2_KEY]
  if (v2Parent !== undefined) {
    if (typeof v2Parent !== "string" || !isSessionID(v2Parent) || v2Parent === sideID) return { kind: "invalid" }
    if (v2Parent !== parentID) return { kind: "invalid" }
  }
  return { kind: "valid", parentID, boundaryMessageID }
}

function toParentEntry(message: StoredContextMessage): ParentEntry | undefined {
  const role = messageRole(message)
  if (!role) return undefined
  const raw = messageBody(message)
  if (raw.trim().length === 0) return undefined
  const clipped = raw.length > MAX_RAW_PARENT_TEXT_CHARS ? raw.slice(-MAX_RAW_PARENT_TEXT_CHARS) : raw
  const text = sanitizeParentText(clipped)
  if (role === "assistant") return { role: "assistant", text }
  if (role === "user") return { role: "user", text }
  return { role: "user", text: `[${role}]\n${text}` }
}

function createParentMessage(entry: ParentEntry, text = entry.text): ContextMessage {
  return { role: entry.role, content: [{ type: "text", text }] }
}

function truncatedParentMessage(entry: ParentEntry, maxBytes: number): ContextMessage | undefined {
  const characters = Array.from(entry.text)
  let low = 0
  let high = characters.length
  let best: ContextMessage | undefined
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const candidate = createParentMessage(
      entry,
      `${TRUNCATION_MARKER}${characters.slice(characters.length - middle).join("")}`,
    )
    if (serializedBytes([candidate]) <= maxBytes) {
      best = candidate
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return best
}

export function buildBtwSideContext(
  messages: readonly StoredContextMessage[],
  boundaryMessageID: string,
): BtwSideContext | undefined {
  const boundaryIndex = messages.findIndex((message) => message.id === boundaryMessageID)
  if (boundaryIndex === -1) return undefined
  const candidates = messages
    .slice(0, boundaryIndex + 1)
    .flatMap((message) => {
      const entry = toParentEntry(message)
      return entry ? [entry] : []
    })
    .slice(-BTW_PARENT_CONTEXT_MAX_MESSAGES)
  const bounded: ContextMessage[] = []
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const entry = candidates[index]
    if (!entry) continue
    const message = createParentMessage(entry)
    if (serializedBytes([message, ...bounded]) <= BTW_PARENT_CONTEXT_MAX_BYTES) {
      bounded.unshift(message)
      continue
    }
    if (bounded.length === 0) {
      const truncated = truncatedParentMessage(entry, BTW_PARENT_CONTEXT_MAX_BYTES)
      if (truncated) bounded.unshift(truncated)
    }
    break
  }
  return { messages: bounded }
}

export function hasInjectedBtwBoundary(messages: readonly ContextMessage[]): boolean {
  return messages.some((message) =>
    message.content.some((part) => part.type === "text" && part.text === BTW_BOUNDARY_TEXT),
  )
}

export function injectBtwSideContext(messages: ContextMessage[], parentMessages: readonly ContextMessage[]): boolean {
  if (hasInjectedBtwBoundary(messages)) return false
  const firstUserIndex = messages.findIndex((message) => message.role === "user")
  if (firstUserIndex === -1) return false
  messages.splice(firstUserIndex, 0, ...parentMessages)
  const sideUser = messages[firstUserIndex + parentMessages.length]
  if (!sideUser || sideUser.role !== "user") return false
  messages[firstUserIndex + parentMessages.length] = {
    ...sideUser,
    content: [{ type: "text", text: BTW_BOUNDARY_TEXT }, ...sideUser.content],
  }
  return true
}
