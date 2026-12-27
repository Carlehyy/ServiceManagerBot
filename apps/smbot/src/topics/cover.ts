import sharp from "sharp"
import jsQR from "jsqr"

// Only score small in-memory thumbnails. Never open a decoded link or store its contents.
export async function coverScore(bytes: Buffer) {
  const image = sharp(bytes, { limitInputPixels: 24_000_000, pages: 1 })
  const { width, height, format } = await image.metadata()
  if (!width || !height || !["png", "jpeg", "webp", "gif", "heif"].includes(format || "")) return 0
  if (Math.min(width, height) < 96 || Math.max(width, height) < 200) return 0
  const { data, info } = await image
    .resize(360, 360, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "white" })
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  if (jsQR.default(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), info.width, info.height)) return 0
  const ratio = width / height
  const shape = Math.min(1, ratio / 1.25, 2 / ratio)
  const resolution = Math.min(1, Math.min(width / 800, height / 450))
  return Math.round(60 * resolution + 40 * shape)
}
