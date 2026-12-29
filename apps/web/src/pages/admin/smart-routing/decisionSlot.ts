import { createContext } from 'react'

export const DecisionSlot = createContext<(element: HTMLDivElement | null) => void>(() => {})
