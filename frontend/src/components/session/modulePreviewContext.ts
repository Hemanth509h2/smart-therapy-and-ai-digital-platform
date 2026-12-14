'use client'

import { createContext, useContext } from 'react'

/**
 * True inside the module picker's live preview (ModuleLivePreview). Modules
 * that start sound on their own (e.g. Calm Mind's ambience) stay silent there,
 * since previews start automatically, mid-call.
 */
export const ModulePreviewContext = createContext(false)

export const useIsModulePreview = () => useContext(ModulePreviewContext)
