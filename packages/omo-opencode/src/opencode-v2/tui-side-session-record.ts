import type { Context } from "@opencode/plugin/tui/context"

import { BTW_SIDE_METADATA_KEY, getBtwSideMetadata, hasBtwSideMetadataKey } from "../features/btw-side/metadata"

export const SIDE_PARENT_KEY = "omoV2SideParentID"
export type Session = NonNullable<ReturnType<Context["data"]["session"]["get"]>>

export function isSessionID(id: unknown): id is string {
  return typeof id === "string" && id.startsWith("ses")
}

export function sameLocation(left: Session, right: Session): boolean {
  return left.projectID === right.projectID && left.location.directory === right.location.directory
}

export function sameAgentAndModel(left: Session, right: Session): boolean {
  return (
    left.agent === right.agent &&
    left.model?.id === right.model?.id &&
    left.model?.providerID === right.model?.providerID &&
    left.model?.variant === right.model?.variant
  )
}

export function sideParentID(session: Session | undefined): string | undefined {
  if (!session || session.parentID) return undefined
  const metadata = session.metadata
  const v2Present = metadata !== undefined && Object.prototype.hasOwnProperty.call(metadata, SIDE_PARENT_KEY)
  let v2Parent: string | undefined
  if (v2Present) {
    const v2Value: unknown = metadata?.[SIDE_PARENT_KEY]
    if (typeof v2Value !== "string" || !isSessionID(v2Value) || v2Value === session.id) return undefined
    v2Parent = v2Value
  }
  if (hasBtwSideMetadataKey(session)) {
    const v1 = getBtwSideMetadata(session)
    if (!v1 || !isSessionID(v1.parent_session_id) || v1.parent_session_id === session.id) return undefined
    if (v2Parent !== undefined && v2Parent !== v1.parent_session_id) return undefined
    return v1.parent_session_id
  }
  if (!v2Present) return undefined
  return v2Parent
}

export function isFreshSideSession(side: Session, parent: Session): boolean {
  return isSessionID(side.id) && sideParentID(side) === parent.id && sameLocation(side, parent)
}

export function isUsableSideParent(parent: Session, sessionID: string): boolean {
  return parent.id === sessionID && parent.metadata?.[SIDE_PARENT_KEY] === undefined && !hasBtwSideMetadataKey(parent)
}

export function isRetainedSideForParent(side: Session, parent: Session): boolean {
  return (
    isSessionID(side.id) &&
    side.id !== parent.id &&
    side.parentID === undefined &&
    !side.fork &&
    side.time.archived === undefined &&
    sideParentID(side) === parent.id &&
    sameLocation(side, parent)
  )
}
