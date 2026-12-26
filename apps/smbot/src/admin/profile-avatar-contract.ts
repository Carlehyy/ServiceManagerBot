export const PROFILE_PRESETS = ["cat", "panda", "rabbit", "bear", "fox", "chick"] as const
export type ProfilePreset = typeof PROFILE_PRESETS[number]
export type ProfileAvatar = ProfilePreset | `data:image/png;base64,${string}` | null

export function isProfilePreset(value: unknown): value is ProfilePreset {
  return PROFILE_PRESETS.some(key => key === value)
}

/** 本人使用当前会话中的头像，其余成员只传预设名或不含账号信息的版本号。 */
export type MemberAvatarRef = "self" | ProfilePreset | `photo:${string}`

export function isMemberAvatarRef(value: unknown): value is MemberAvatarRef {
  return value === "self" || isProfilePreset(value) || (typeof value === "string" &&
    /^photo:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value))
}
