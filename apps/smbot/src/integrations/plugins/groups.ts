// Shared, display-only taxonomy. Grants and execution depend on kind and the
// member's installation, never on this optional author-supplied metadata.
export const pluginGroups = [
  "lifestyle",
  "news",
  "finance",
  "media",
  "fun",
  "games",
  "tools",
  "ops",
  "business",
  "skill",
  "messaging",
] as const
export type PluginGroup = (typeof pluginGroups)[number]
