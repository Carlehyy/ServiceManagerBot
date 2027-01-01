// Inspect the real browser download and optionally keep synthetic files for desktop Office checks.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { strFromU8, unzipSync } from 'fflate'

export async function exported(page, name, trigger) {
  const [item] = await Promise.all([page.waitForEvent('download', { timeout:30000 }), trigger()])
  const bytes = readFileSync(await item.path())
  assert(item.suggestedFilename().endsWith(name.slice(name.lastIndexOf('.'))))
  if (process.env.ARTIFACT_SCREENSHOTS) writeFileSync(join(process.env.ARTIFACT_SCREENSHOTS,name),bytes)
  if (name.endsWith('.png')) {
    assert.equal(bytes.subarray(1,4).toString(),'PNG')
    assert(Math.max(bytes.readUInt32BE(16), bytes.readUInt32BE(20)) > 900)
    const visible = await page.evaluate(async data => {
      const img = new Image()
      img.src = 'data:image/png;base64,' + data
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = 160
      canvas.height = 120
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img,0,0,160,120)
      return new Set(new Uint32Array(ctx.getImageData(0,0,160,120).data.buffer)).size
    }, bytes.toString('base64'))
    assert(visible > 16, 'Empty PNG')
    return
  }
  const files = unzipSync(bytes)
  assert(files['[Content_Types].xml'] && files['_rels/.rels'])
  return {
    images: Object.keys(files).filter(path => path.startsWith('word/media/')).length,
    sheets: Object.keys(files).filter(path => path.startsWith('xl/worksheets/')).length,
    text: path => strFromU8(files[path]),
  }
}

export async function reportFile(page, scope, name) {
  await scope.getByRole('button',{name:'导出 Office'}).click()
  return exported(page,name,() => page.getByRole('menuitem',{name:name.endsWith('.docx')?'Word 文档':'Excel 数据表'}).click())
}
