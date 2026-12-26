export const PROFILE_PRESETS = ["cat", "panda", "rabbit", "bear", "fox", "chick"] as const
export type ProfilePreset = typeof PROFILE_PRESETS[number]
export type ProfileAvatar = ProfilePreset | `data:image/png;base64,${string}` | null

export function isProfilePreset(value: unknown): value is ProfilePreset {
  return PROFILE_PRESETS.some(key => key === value)
}
