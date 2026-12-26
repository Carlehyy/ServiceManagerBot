// 在本机等比缩放，去掉原图元数据。112px 的 RGBA 像素流小于服务端 64 KiB 限制。
export async function readSquareImage(file: File, fit: 'cover' | 'contain'): Promise<`data:image/png;base64,${string}`> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
    throw new Error('请选择不超过 5 MB 的 PNG、JPG 或 WebP 图片。')
  }
  const image = await createImageBitmap(file).catch(() => null)
  if (!image) throw new Error('图片无法读取，请换一张图片。')
  try {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 112
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('图片处理失败，请重试。')
    const side = fit === 'cover' ? Math.min(image.width, image.height) : Math.max(image.width, image.height)
    const scale = canvas.width / side
    const width = image.width * scale
    const height = image.height * scale
    ctx.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height)
    const png = canvas.toDataURL('image/png')
    if (!png.startsWith('data:image/png;base64,')) throw new Error('图片处理失败，请重试。')
    return png as `data:image/png;base64,${string}`
  } finally { image.close() }
}
