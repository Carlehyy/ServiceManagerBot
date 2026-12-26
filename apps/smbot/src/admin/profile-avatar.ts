import { randomUUID } from "node:crypto"
import { readFileSync, unlinkSync } from "node:fs"
import path from "node:path"
import { z } from "zod"
import { atomicWriteBuffer } from "../config/atomic-write.js"
import { isProfilePreset, PROFILE_PRESETS, type ProfileAvatar } from "./profile-avatar-contract.js"
import { decodeWebIcon } from "./shared-web-package.js"

const revision = z.uuidv4()
export const storedAvatar = z.strictObject({
  value: z.enum([...PROFILE_PRESETS, "custom"]).nullable(),
  revision,
})
export type StoredAvatar = z.infer<typeof storedAvatar>

export const avatarChange = z.strictObject({
  value: z.union([z.enum(PROFILE_PRESETS), z.string().startsWith("data:image/png;base64,")]).nullable(),
  revision: revision.nullable(),
})
export type AvatarChange = z.infer<typeof avatarChange>
export class AvatarConflict extends Error {}
export class InvalidAvatar extends Error {}

/** 路径只取账号行中的数字 ID 和已校验的服务端版本号。 */
function photoPath(dir: string, id: number, avatar: StoredAvatar) {
  return path.join(dir, `${id}-${avatar.revision}.png`)
}

export function avatarPhoto(dir: string, id: number, avatar: StoredAvatar): Buffer | null {
  if (avatar.value !== "custom") return null
  try {
    const png = readFileSync(photoPath(dir, id, avatar))
    return decodeWebIcon('data:image/png;base64,' + png.toString("base64"))
  } catch {
    // 图片丢失或损坏不影响登录；保留版本号，允许重新上传。
    return null
  }
}

export function avatarView(dir: string, id: number, avatar?: StoredAvatar) {
  if (!avatar) return undefined
  if (avatar.value !== "custom") return { value: avatar.value, revision: avatar.revision }
  const png = avatarPhoto(dir, id, avatar)
  const value: ProfileAvatar = png ? `data:image/png;base64,${png.toString("base64")}` : null
  return { value, revision: avatar.revision }
}

function removePhoto(file: string) {
  try { unlinkSync(file) } catch { /* 清理失败不改变账号文件的提交结果。 */ }
}

/** 新图先写到独立版本，账号原子落盘后才删除旧图，写失败保留原图。 */
export function commitAvatar(dir: string, id: number, previous: StoredAvatar | undefined,
  change: AvatarChange, commit: (next: StoredAvatar) => void): void {
  if ((previous?.revision ?? null) !== change.revision) throw new AvatarConflict()
  const { value } = change
  const next: StoredAvatar = { value: null, revision: randomUUID() }
  if (value === null || isProfilePreset(value)) {
    next.value = value
  } else {
    let png: Buffer
    try { png = decodeWebIcon(value) } catch { throw new InvalidAvatar() }
    next.value = "custom"
    atomicWriteBuffer(photoPath(dir, id, next), png)
  }
  try { commit(next) }
  catch (error) {
    if (next.value === "custom") removePhoto(photoPath(dir, id, next))
    throw error
  }
  if (previous?.value === "custom") removePhoto(photoPath(dir, id, previous))
}
