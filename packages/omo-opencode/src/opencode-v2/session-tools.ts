import { tool, type ToolContext as LegacyToolContext, type ToolDefinition } from "@opencode-ai/plugin/tool"
import type { Plugin } from "@opencode/plugin"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { sessionDirectoriesMatch } from "../tools/session-manager/directory-filter"
import { describeSessionError, type SkippedSession } from "../tools/session-manager/session-error"
import {
  formatSessionInfo,
  formatSessionInfoList,
  formatSessionMessages,
  formatSearchResults,
  searchSessionMessages,
  sessionMatchesDateRange,
} from "../tools/session-manager/session-formatter"
import { createSessionManagerTools } from "../tools/session-manager/tools"
import type {
  MessagePart,
  SearchResult,
  SessionInfo,
  SessionMessage,
  SessionMetadata,
} from "../tools/session-manager/types"

const SESSION_TOOL_NAMES = ["session_list", "session_read", "session_search", "session_info"] as const

type SessionToolName = (typeof SESSION_TOOL_NAMES)[number]
type V2SessionAPI = Pick<Plugin.Context["session"], "list" | "get" | "context">
type V2SessionRecord = Awaited<ReturnType<V2SessionAPI["list"]>>["data"][number]
type V2SessionMessage = Awaited<ReturnType<V2SessionAPI["context"]>>[number]
type V2AssistantMessage = Extract<V2SessionMessage, { type: "assistant" }>
type V2AssistantTool = Extract<V2AssistantMessage["content"][number], { type: "tool" }>
type V2AssistantToolState = V2AssistantTool["state"]

// shortcut: OpenCode 2.5.1 public plugin session APIs expose only active context (after the last compaction) and no todo/transcript reads, so V2 session tools skip those V1 surfaces until public APIs land.
function isSessionNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const record = error as Record<string, unknown>
  return ["_tag", "name", "type"].some((key) => {
    const value = record[key]
    return typeof value === "string" &&
      (value === "Session.NotFoundError" || value === "SessionNotFoundError" || value === "NotFoundError")
  })
}

function toolResultText(state: V2AssistantToolState): string | undefined {
  if (state.status === "completed") {
    const text = state.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
    return text.length > 0 ? text : undefined
  }
  if (state.status === "error") return state.error.message
  return undefined
}

function assistantParts(message: V2AssistantMessage): MessagePart[] {
  const parts: MessagePart[] = []
  for (const [index, content] of message.content.entries()) {
    if (content.type === "text") {
      parts.push({ id: `${message.id}:${index}`, type: "text", text: content.text })
      continue
    }
    if (content.type === "reasoning") {
      parts.push({ id: `${message.id}:${index}`, type: "thinking", thinking: content.text })
      continue
    }
    if (content.type === "tool") {
      const input = content.state.status === "streaming" ? undefined : content.state.input
      parts.push({
        id: `${message.id}:${index}`,
        type: "tool_use",
        tool: content.name,
        callID: content.id,
        ...(input === undefined ? {} : { input }),
      })
      const output = toolResultText(content.state)
      if (output !== undefined) {
        parts.push({ id: `${message.id}:${index}:result`, type: "tool_result", output })
      }
    }
  }
  return parts
}

function toSessionMessage(message: V2SessionMessage): SessionMessage | null {
  switch (message.type) {
    case "user":
      return {
        id: message.id,
        role: "user",
        time: { created: message.time.created },
        parts: [{ id: `${message.id}:text`, type: "text", text: message.text }],
      }
    case "assistant":
      return {
        id: message.id,
        role: "assistant",
        agent: message.agent,
        time: { created: message.time.created },
        parts: assistantParts(message),
      }
    case "system":
    case "synthetic":
    case "skill":
      return {
        id: message.id,
        role: message.type,
        time: { created: message.time.created },
        parts: [{ id: `${message.id}:text`, type: "text", text: message.text }],
      }
    case "compaction": {
      const text = message.status === "failed" ? message.error.message : message.summary
      return {
        id: message.id,
        role: "assistant",
        time: { created: message.time.created },
        parts: text.length > 0 ? [{ id: `${message.id}:text`, type: "text", text }] : [],
      }
    }
    case "shell": {
      const parts: MessagePart[] = [
        {
          id: `${message.id}:command`,
          type: "tool_use",
          tool: "shell",
          callID: message.shellID,
          input: { command: message.command },
        },
      ]
      if (message.output?.output) {
        parts.push({ id: `${message.id}:result`, type: "tool_result", output: message.output.output })
      }
      return {
        id: message.id,
        role: "assistant",
        time: { created: message.time.created },
        parts,
      }
    }
    case "idle":
    case "agent-switched":
    case "model-switched":
    case "location-switched":
      return null
    default:
      return null
  }
}

function toV2SessionMessages(raw: V2SessionMessage[]): SessionMessage[] {
  const messages = raw.flatMap((message) => {
    const converted = toSessionMessage(message)
    return converted ? [converted] : []
  })
  return messages.sort((a, b) => {
    const aTime = a.time?.created ?? 0
    const bTime = b.time?.created ?? 0
    if (aTime !== bTime) return aTime - bTime
    return a.id.localeCompare(b.id)
  })
}

function buildSessionInfo(sessionID: string, messages: SessionMessage[]): SessionInfo | null {
  if (messages.length === 0) return null
  const agentsUsed = new Set<string>()
  let firstMessage: Date | undefined
  let lastMessage: Date | undefined
  for (const message of messages) {
    if (message.agent) agentsUsed.add(message.agent)
    if (!message.time?.created) continue
    const date = new Date(message.time.created)
    if (!firstMessage || date < firstMessage) firstMessage = date
    if (!lastMessage || date > lastMessage) lastMessage = date
  }
  return {
    id: sessionID,
    message_count: messages.length,
    first_message: firstMessage,
    last_message: lastMessage,
    agents_used: Array.from(agentsUsed),
    has_todos: false,
    has_transcript: false,
    transcript_entries: 0,
  }
}

function compareUpdatedDesc(a: V2SessionRecord, b: V2SessionRecord): number {
  return b.time.updated - a.time.updated || b.time.created - a.time.created || a.id.localeCompare(b.id)
}

async function listSessionPages(
  api: V2SessionAPI,
  input: { parentID?: string | null; order: "asc" | "desc" },
): Promise<V2SessionRecord[]> {
  const sessions = new Map<string, V2SessionRecord>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const query = {
      ...(input.parentID === undefined ? {} : { parentID: input.parentID }),
      order: input.order,
      ...(cursor === undefined ? {} : { cursor }),
    }
    const page = await api.list(query)
    for (const session of page.data) sessions.set(session.id, session)
    const next = page.cursor?.next ?? undefined
    if (!next) return [...sessions.values()]
    if (seenCursors.has(next)) throw new Error("Repeated session list cursor")
    seenCursors.add(next)
    cursor = next
  }
}

function toSessionMetadata(session: V2SessionRecord): SessionMetadata {
  return {
    id: session.id,
    projectID: session.projectID,
    directory: session.location.directory,
    ...(session.title ? { title: session.title } : {}),
    ...(session.parentID ? { parentID: session.parentID } : {}),
    time: { created: session.time.created, updated: session.time.updated },
  }
}

function createV2SessionDeps(api: V2SessionAPI) {
  const readMessages = async (sessionID: string, signal?: AbortSignal): Promise<SessionMessage[]> => {
    signal?.throwIfAborted()
    try {
      const raw = await api.context({ sessionID }, signal ? { signal } : undefined)
      signal?.throwIfAborted()
      return toV2SessionMessages(raw)
    } catch (error) {
      signal?.throwIfAborted()
      if (isSessionNotFoundError(error)) return []
      throw error
    }
  }

  const readSearchMessages = async (sessionID: string, signal?: AbortSignal): Promise<SessionMessage[]> => {
    signal?.throwIfAborted()
    try {
      const raw = await api.context({ sessionID }, signal ? { signal } : undefined)
      signal?.throwIfAborted()
      return toV2SessionMessages(raw)
    } catch (error) {
      signal?.throwIfAborted()
      if (isSessionNotFoundError(error)) {
        const notFound = new Error(`Session not found: ${sessionID}`)
        notFound.name = "NotFoundError"
        throw notFound
      }
      throw error
    }
  }

  const readSessionInfo = async (sessionID: string, signal?: AbortSignal): Promise<SessionInfo | null> => {
    const messages = await readMessages(sessionID, signal)
    return buildSessionInfo(sessionID, messages)
  }

  return {
    setStorageClient: () => {},
    sessionExists: async (sessionID: string): Promise<boolean> => {
      try {
        await api.get({ sessionID })
        return true
      } catch (error) {
        if (isSessionNotFoundError(error)) return false
        throw error
      }
    },
    readSessionMessages: async (
      sessionID: string,
      options: { limit?: number; fromEnd?: boolean; signal?: AbortSignal } = {},
    ): Promise<SessionMessage[]> => {
      const messages = await readMessages(sessionID, options.signal)
      const limit = options.limit && options.limit > 0 ? options.limit : undefined
      if (limit === undefined) return messages
      return options.fromEnd === true ? messages.slice(-limit) : messages.slice(0, limit)
    },
    readSessionTodos: async () => [],
    getMainSessions: async (options: { directory?: string; limit?: number }): Promise<SessionMetadata[]> => {
      const directory = options.directory === "/" ? undefined : options.directory
      const sessions = await listSessionPages(api, { parentID: null, order: "desc" })
      const sorted = sessions
        .filter((session) => !session.parentID)
        .filter((session) => directory === undefined || sessionDirectoriesMatch(session.location.directory, directory))
        .sort(compareUpdatedDesc)
      const limited = options.limit && options.limit > 0 ? sorted.slice(0, options.limit) : sorted
      return limited.map(toSessionMetadata)
    },
    getAllSessions: async (limit?: number): Promise<string[]> => {
      const sessions = await listSessionPages(api, { order: "desc" })
      const ids = sessions.sort(compareUpdatedDesc).map((session) => session.id)
      return limit && limit > 0 ? ids.slice(0, limit) : ids
    },
    getSessionInfo: readSessionInfo,
    filterSessionsByDate: async (
      sessionIDs: string[],
      fromDate?: string,
      toDate?: string,
      signal?: AbortSignal,
    ): Promise<string[]> => {
      if (!fromDate && !toDate) return sessionIDs
      const results: string[] = []
      for (const id of sessionIDs) {
        signal?.throwIfAborted()
        const info = await readSessionInfo(id, signal)
        if (!info || !sessionMatchesDateRange(info, fromDate, toDate)) continue
        results.push(id)
      }
      return results
    },
    formatSessionList: async (sessionIDs: string[], signal?: AbortSignal): Promise<string> => {
      if (sessionIDs.length === 0) return "No sessions found."
      const skipped: SkippedSession[] = []
      const infos: SessionInfo[] = []
      const reads = await Promise.all(
        sessionIDs.map(async (id) => {
          try {
            return { kind: "ok" as const, info: await readSessionInfo(id, signal) }
          } catch (error) {
            signal?.throwIfAborted()
            return { kind: "error" as const, id, reason: describeSessionError(error) }
          }
        }),
      )
      for (const read of reads) {
        if (read.kind === "error") skipped.push({ id: read.id, reason: read.reason })
        else if (read.info) infos.push(read.info)
      }
      return formatSessionInfoList(infos, skipped)
    },
    searchInSession: async (
      sessionID: string,
      query: string,
      caseSensitive = false,
      maxResults?: number,
      signal?: AbortSignal,
    ): Promise<SearchResult[]> => {
      signal?.throwIfAborted()
      const messages = await readSearchMessages(sessionID, signal)
      signal?.throwIfAborted()
      return searchSessionMessages(sessionID, messages, query, caseSensitive, maxResults)
    },
    formatSessionInfo,
    formatSessionMessages,
    formatSearchResults,
  }
}

function createLegacyContext(directory: string, context: ToolContext): LegacyToolContext {
  return {
    sessionID: context.sessionID,
    messageID: context.messageID,
    agent: context.agent,
    directory,
    worktree: directory,
    abort: context.signal,
    metadata: () => {},
    ask: async () => {},
  } satisfies LegacyToolContext
}

function toPreviewTool(name: SessionToolName, definition: ToolDefinition, directory: string): Info {
  return {
    name,
    description: definition.description,
    input: tool.schema.object(definition.args),
    options: { codemode: false },
    execute: async (args, context) => {
      const result = await definition.execute(args, createLegacyContext(directory, context))
      return typeof result === "string"
        ? { content: result }
        : { content: result.output, ...(result.metadata ? { metadata: result.metadata } : {}) }
    },
  }
}

function buildSessionTools(ctx: Pick<Plugin.Context, "location" | "session">): Info[] {
  const definitions = createSessionManagerTools(
    { directory: ctx.location.directory },
    createV2SessionDeps(ctx.session),
  )
  return SESSION_TOOL_NAMES.map((name) =>
    toPreviewTool(name, definitions[name], ctx.location.directory),
  )
}

export async function registerSessionTools(
  ctx: Pick<Plugin.Context, "location" | "session" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return
  const disabledTools = new Set(config.disabled_tools ?? [])
  const tools = buildSessionTools(ctx).filter(({ name }) => !disabledTools.has(name))
  if (tools.length === 0) return

  const registration = await ctx.tool.transform((editor) => {
    for (const tool of tools) editor.add(tool)
  })
  return () => registration.dispose()
}
