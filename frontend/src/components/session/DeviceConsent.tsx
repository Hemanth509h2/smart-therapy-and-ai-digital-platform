'use client'

// Which devices a participant joins a session with. Everyone joins with
// camera and microphone on; the browser asks for permission when the call
// (or the waiting-room camera preview) starts, and the call controls turn
// either device off or on again at any time.
//
// There used to be a "Before you join" screen here where the participant
// picked camera + mic / mic only / neither. It was removed; the provider and
// hook stay so callers (StaadVideo, WaitingLobby) keep one place to read the
// starting devices from.

import { createContext, useContext } from 'react'

interface DeviceChoice {
  camera: boolean
  mic: boolean
}

const JOIN_WITH: DeviceChoice = { camera: true, mic: true }

const Ctx = createContext<{ choice: DeviceChoice }>({ choice: JOIN_WITH })

export function DeviceConsentProvider({ children }: { sessionId?: string; children: React.ReactNode }) {
  return <Ctx.Provider value={{ choice: JOIN_WITH }}>{children}</Ctx.Provider>
}

/** The devices this participant joins the session with (camera and microphone). */
export function useDeviceChoice() {
  return useContext(Ctx)
}
