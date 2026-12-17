import type { Context } from "@opencode/plugin/tui/context"

import { BTW_SIDE_METADATA_KEY, createBtwSideMetadata } from "../features/btw-side/metadata"
import { log } from "../shared/logger"
import { readSideBoundaryMessageID } from "./tui-side-boundary"
import {
  SIDE_PARENT_KEY,
  isFreshSideSession,
  isUsableSideParent,
  sameAgentAndModel,
  sameLocation,
} from "./tui-side-session-record"

type SessionCreateInput = NonNullable<Parameters<Context["client"]["session"]["create"]>[0]>
type SessionCreateMetadata = NonNullable<SessionCreateInput["metadata"]>

export type SideCreationInput = {
  parentID: string
  isCurrent: () => boolean
  warn: (message: string) => void
  input?: string
}

export function createSideCreator({ client, ui }: Pick<Context, "client" | "ui">) {
  const session = client.session
  let starting = false

  // shortcut: public V2 TUI exposes no prompt draft/composer ref and no V1 boundary-message guarantee, so New side prompts for a question and allows a side without a boundary; the shared creation lock returns silently when busy.
  async function start({ parentID, isCurrent, warn, input }: SideCreationInput): Promise<boolean> {
    if (starting) return false
    starting = true
    let createdSideID: string | undefined
    let committed = false
    const discardCreatedSide = async (): Promise<void> => {
      if (createdSideID === undefined) return
      const sessionID = createdSideID
      createdSideID = undefined
      if (typeof session.remove !== "function") return
      try {
        await session.remove({ sessionID })
      } catch (error) {
        log("[opencode-v2] side session cleanup failed", { sessionID, error: String(error) })
      }
    }
    try {
      const originalParent = await session.get({ sessionID: parentID })
      if (!isCurrent()) return false
      if (!isUsableSideParent(originalParent, parentID)) {
        warn("Return to the original session before opening another side session.")
        return false
      }
      const hasQuery = Boolean(input?.trim())
      const question = hasQuery
        ? input
        : await ui.dialog.prompt({
            title: "OmO side session",
            description: "Start a separate conversation without the original session's context.",
            placeholder: "Ask a question",
          })
      if (!question?.trim() || !isCurrent()) return false
      const parent = hasQuery ? originalParent : await session.get({ sessionID: parentID })
      if (!isCurrent()) return false
      if (!isUsableSideParent(parent, parentID) || !sameLocation(parent, originalParent)) {
        warn("The original session is unavailable in this location.")
        return false
      }

      const boundaryMessageID = await readSideBoundaryMessageID(session, parentID)
      if (!isCurrent()) return false
      const metadata: SessionCreateMetadata = boundaryMessageID
        ? {
            [SIDE_PARENT_KEY]: parentID,
            [BTW_SIDE_METADATA_KEY]: createBtwSideMetadata({
              parentSessionID: parentID,
              boundaryMessageID,
            }),
          }
        : { [SIDE_PARENT_KEY]: parentID }
      const side = await session.create({
        title: "OmO side session",
        location: { directory: parent.location.directory },
        agent: parent.agent,
        model: parent.model,
        permissions: [...(parent.permissions ?? []), { action: "subagent", resource: "*", effect: "deny" }],
        metadata,
      })
      createdSideID = side.id
      if (!isCurrent()) return false
      const latestParent = await session.get({ sessionID: parentID })
      if (!isCurrent()) return false
      if (
        !isUsableSideParent(latestParent, parentID) ||
        !sameLocation(latestParent, parent) ||
        !sameAgentAndModel(latestParent, parent) ||
        JSON.stringify(latestParent.permissions) !== JSON.stringify(parent.permissions)
      ) {
        warn("The original session changed while opening the side session.")
        return false
      }
      if (!isFreshSideSession(side, parent)) {
        warn("The server did not create an unlinked side session.")
        return false
      }
      // The user's first message goes only to the newly created unlinked session.
      await session.prompt({ sessionID: side.id, text: question, delivery: "queue" })
      if (!isCurrent()) return false
      ui.router.navigate({ type: "session", sessionID: side.id })
      committed = true
      return true
    } catch {
      if (isCurrent()) warn("Could not open the side session. Check the session list before retrying.")
      return false
    } finally {
      if (!committed) await discardCreatedSide()
      starting = false
    }
  }

  return { start }
}
