import type { AppCategory } from "./shared-app-categories.js"

export interface SharedAppBasics {
  name: string
  description: string
  category: AppCategory
}

export interface WebPackage {
  name: string
  description: string
  version: string
  releaseNotes: string
  html: string
  icon?: string
}
