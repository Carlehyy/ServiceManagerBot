export type AssistantMessage = {
  role: 'user' | 'assistant'
  content?: { version: number; blocks: { type: string; id?: string }[] }
  references?: import('../../../smbot/src/personal-assistant/references').ReplyReferences
  vision?: import('../../../smbot/src/personal-assistant/context').VisionReceipt
  attachments?: string[]
  excerpts?: { id: string; pages: number[] }[]
  duplicateArtifact?: boolean
  calls?: string[]
  folderSteps?: string[]
  folderFiles?: import('../../../smbot/src/personal-assistant/folder-contract').FolderEntry[]
  computerJobs?:string[]
  computerNext?:string
  qrCode?:string
  requestId?:string
  outcome?: {
    goal: string; effect: string; evidence: string; completed?: number; total?: number
    followUpId?: string; followUpError?: string; skill?: string; skillVersion?: number; retrieval?: string; learnable?: boolean
    natural?: boolean; corrected?: boolean; experience?: string[]
    reflection?: 'pending' | 'observed' | 'failed' | 'skipped'
    draftReview?: 'aligned' | 'reordered'
    canConfirm?: boolean; direct?: boolean
    feedback?: 'adopted' | 'rejected'; learning?: 'pending' | 'saved' | 'failed' | 'skipped' | 'candidate' | 'evaluated'
  }
  text: string
  fallbackLabel?: string
  drill?: { simulated: boolean; primary: string }
  executor?: { name: string; shared: boolean }
  usage?: { input: number; cached: number }
}
export type ContextBase = { system: number; tools: number; mcp?: number; skills?: number }
