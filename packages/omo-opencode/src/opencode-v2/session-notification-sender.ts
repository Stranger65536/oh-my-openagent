import { createSessionNotificationInit } from "../hooks/session-notification-init"
import type { Platform } from "../hooks/session-notification-platform"
import { playSessionNotificationSound, sendSessionNotification } from "../hooks/session-notification-sender"

export type SessionNotificationSender = {
  readonly initialize: () => { readonly platform: Platform; readonly defaultSoundPath: string }
  readonly send: (platform: Platform, title: string, message: string) => Promise<void>
  readonly playSound: (platform: Platform, soundPath: string) => Promise<void>
}

export function createV2SessionNotificationSender(): SessionNotificationSender {
  const init = createSessionNotificationInit()
  const commandContext = {}
  return {
    initialize: () => init.initialize(),
    send: (platform, title, message) => sendSessionNotification(commandContext, platform, title, message),
    playSound: (platform, soundPath) => playSessionNotificationSound(commandContext, platform, soundPath),
  }
}
