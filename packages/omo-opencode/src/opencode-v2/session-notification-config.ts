import type { IdleNotificationScheduler, SchedulerClock } from "./session-notification-scheduler"
import type { SessionNotificationSender } from "./session-notification-sender"

export type SessionNotificationConfig = {
  title: string
  message: string
  questionMessage: string
  permissionMessage: string
  playSound: boolean
  soundPath: string
  idleConfirmationDelay: number
  skipIfIncompleteTodos: boolean
  maxTrackedSessions: number
  activityGracePeriodMs: number
}

export const SESSION_NOTIFICATION_DEFAULTS: SessionNotificationConfig = {
  title: "OpenCode",
  message: "Agent is ready for input",
  questionMessage: "Agent is asking a question",
  permissionMessage: "Agent needs permission to continue",
  playSound: false,
  soundPath: "",
  idleConfirmationDelay: 1500,
  skipIfIncompleteTodos: true,
  maxTrackedSessions: 100,
  activityGracePeriodMs: 100,
}

export type SessionNotificationOptions = {
  readonly config?: Partial<SessionNotificationConfig>
  readonly sender?: SessionNotificationSender
  readonly clock?: SchedulerClock
  readonly hasIncompleteTodos?: (sessionID: string) => Promise<boolean>
  readonly scheduler?: IdleNotificationScheduler
  readonly onError?: (error: unknown) => void
}
