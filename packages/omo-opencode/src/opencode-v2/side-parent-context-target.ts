import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"

import { resolveBtwSideMetadata } from "./side-parent-context-btw"
import { isSessionID, isUsableSideParent, sameLocation, sideParentID } from "./tui-side-session"

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>

export type SideParentTarget =
  | { readonly kind: "v2"; readonly parentID: string; readonly boundaryTime: number }
  | { readonly kind: "v1"; readonly parentID: string; readonly boundaryMessageID: string }

function finiteTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

// Public session API locations only type `directory`, while host records may still carry a workspace id.
function locationWorkspaceID(location: unknown): string | undefined {
  if (!isPlainRecord(location)) return undefined
  const value = location["workspaceID"]
  return typeof value === "string" ? value : undefined
}

export async function resolveSideParentTarget(
  ctx: Pick<Plugin.Context, "session">,
  sessionID: string,
  isActive: (sessionID: string) => boolean,
): Promise<SideParentTarget | undefined> {
  if (!isSessionID(sessionID) || !isActive(sessionID)) return undefined
  let side: SessionInfo
  try {
    side = await ctx.session.get({ sessionID })
  } catch {
    return undefined
  }
  if (!isActive(sessionID)) return undefined
  if (!side || side.id !== sessionID || !isSessionID(side.id)) return undefined
  if (side.parentID !== undefined || side.fork !== undefined || side.time?.archived !== undefined) return undefined
  const sideCreated = finiteTimestamp(side.time?.created)
  if (sideCreated === undefined) return undefined

  const btwMetadata = resolveBtwSideMetadata(side, sessionID)
  if (btwMetadata.kind === "invalid") return undefined
  let parentID: string
  let boundary:
    { readonly kind: "v1"; readonly boundaryMessageID: string } | { readonly kind: "v2"; readonly boundaryTime: number }
  if (btwMetadata.kind === "valid") {
    parentID = btwMetadata.parentID
    boundary = { kind: "v1", boundaryMessageID: btwMetadata.boundaryMessageID }
  } else {
    const v2ParentID = sideParentID(side)
    if (!v2ParentID) return undefined
    parentID = v2ParentID
    boundary = { kind: "v2", boundaryTime: sideCreated }
  }
  if (!isSessionID(parentID) || parentID === sessionID || !isActive(parentID)) return undefined

  let parent: SessionInfo
  try {
    parent = await ctx.session.get({ sessionID: parentID })
  } catch {
    return undefined
  }
  if (!isActive(parentID)) return undefined
  if (!parent || !isUsableSideParent(parent, parentID) || parent.time?.archived !== undefined) return undefined
  if (parent.id !== parentID) return undefined
  const parentCreated = finiteTimestamp(parent.time?.created)
  if (parentCreated === undefined || parentCreated > sideCreated) return undefined
  if (!sameLocation(parent, side) || locationWorkspaceID(parent.location) !== locationWorkspaceID(side.location)) {
    return undefined
  }
  return boundary.kind === "v1"
    ? { kind: "v1", parentID, boundaryMessageID: boundary.boundaryMessageID }
    : { kind: "v2", parentID, boundaryTime: boundary.boundaryTime }
}
