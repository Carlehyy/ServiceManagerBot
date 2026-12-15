import { describe, expect, it } from 'vitest'
import {
  emptyPushDoc, plainTextToPushDoc, pushDocHasText, pushDocKey, pushDocToPlainText, sanitizePushDoc,
  type PushDoc,
} from './pushDoc'

describe('受限 doc 清洗（sanitizePushDoc）', () => {
  it('保留段落 / 文本 / 加粗斜体 marks / hardBreak', () => {
    const doc = sanitizePushDoc({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
            { type: 'text', text: '斜体', marks: [{ type: 'italic' }] },
            { type: 'hardBreak' },
            { type: 'text', text: '普通' },
          ],
        },
      ],
    })
    expect(doc).toEqual({
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [
          { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
          { type: 'text', text: '斜体', marks: [{ type: 'italic' }] },
          { type: 'hardBreak' },
          { type: 'text', text: '普通' },
        ],
      }],
    })
  })

  it('丢弃禁用节点（标题 / 引用 / 代码块 / 分割线）与禁用 marks（删除线 / 链接）', () => {
    const doc = sanitizePushDoc({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '标题' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '带删除线', marks: [{ type: 'strike' }, { type: 'bold' }] }] },
        { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: '引用' }] }] },
        { type: 'codeBlock', content: [{ type: 'text', text: 'code' }] },
        { type: 'horizontalRule' },
        { type: 'paragraph', content: [{ type: 'text', text: '保留', marks: [{ type: 'link', attrs: { href: 'https://x' } }] }] },
      ],
    })
    expect(doc).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '带删除线', marks: [{ type: 'bold' }] }] },
        { type: 'paragraph', content: [{ type: 'text', text: '保留' }] },
      ],
    })
  })

  it('列表结构可嵌套：bulletList > listItem > paragraph + 内层 orderedList', () => {
    const doc = sanitizePushDoc({
      type: 'doc',
      content: [{
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: '要点' }] },
              { type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '子项' }] }] }] },
            ],
          },
        ],
      }],
    })
    expect(doc.content[0]).toEqual({
      type: 'bulletList',
      content: [{
        type: 'listItem',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '要点' }] },
          { type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '子项' }] }] }] },
        ],
      }],
    })
  })

  it('列表里的非 list_item 子节点被丢弃，空列表退化为空段落', () => {
    const doc = sanitizePushDoc({
      type: 'doc',
      content: [
        { type: 'bulletList', content: [{ type: 'paragraph', content: [{ type: 'text', text: '不是列表项' }] }] },
        { type: 'orderedList' },
      ],
    })
    expect(doc.content).toEqual([{ type: 'paragraph' }, { type: 'paragraph' }])
  })

  it('块级散落的行内内容包回段落，不丢字', () => {
    const doc = sanitizePushDoc({ type: 'doc', content: [{ type: 'text', text: '散落' }, { type: 'hardBreak' }] })
    expect(doc.content).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: '散落' }, { type: 'hardBreak' }] }])
  })

  it('非对象输入与空 content 都回退到空文档（一个空段落）', () => {
    expect(sanitizePushDoc(null)).toEqual(emptyPushDoc())
    expect(sanitizePushDoc('x')).toEqual(emptyPushDoc())
    expect(sanitizePushDoc({ type: 'doc', content: [] })).toEqual(emptyPushDoc())
  })
})

describe('纯文本渲染（pushDocToPlainText）', () => {
  it('段落换行、hardBreak 换行、列表前缀与嵌套缩进', () => {
    const doc: PushDoc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '第一段' }] },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: '要点一' }] },
                {
                  type: 'orderedList',
                  content: [
                    { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '子项 a' }] }] },
                    { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '子项 b' }] }] },
                  ],
                },
              ],
            },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '要点二' }] }] },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: '行1' }, { type: 'hardBreak' }, { type: 'text', text: '行2' }] },
      ],
    }
    expect(pushDocToPlainText(doc)).toBe([
      '第一段',
      '- 要点一',
      '  1. 子项 a',
      '  2. 子项 b',
      '- 要点二',
      '行1',
      '行2',
    ].join('\n'))
  })

  it('列表项内 hardBreak 的续行与前缀对齐', () => {
    const doc: PushDoc = {
      type: 'doc',
      content: [{
        type: 'bulletList',
        content: [{
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '多行' }, { type: 'hardBreak' }, { type: 'text', text: '第二行' }] }],
        }],
      }],
    }
    expect(pushDocToPlainText(doc)).toBe('- 多行\n  第二行')
  })

  it('空文档与空段落渲染为空串 / 空行', () => {
    expect(pushDocToPlainText(emptyPushDoc())).toBe('')
    expect(pushDocToPlainText({ type: 'doc', content: [{ type: 'paragraph' }, { type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] })).toBe('\nx')
  })
})

describe('内容判定与往返', () => {
  it('pushDocHasText：空白与空段落不算内容', () => {
    expect(pushDocHasText(emptyPushDoc())).toBe(false)
    expect(pushDocHasText({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '  \n ' }] }] })).toBe(false)
    expect(pushDocHasText({ type: 'doc', content: [{ type: 'paragraph' }, { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] }] }] })).toBe(true)
  })

  it('plainTextToPushDoc 经 sanitize 往返保持文本', () => {
    const text = 'a\nb\n\nc'
    const doc = sanitizePushDoc(plainTextToPushDoc(text))
    expect(pushDocToPlainText(doc)).toBe(text)
  })

  it('pushDocKey 用于草稿一致性比较', () => {
    const a = plainTextToPushDoc('x')
    expect(pushDocKey(a)).toBe(pushDocKey(plainTextToPushDoc('x')))
    expect(pushDocKey(a)).not.toBe(pushDocKey(plainTextToPushDoc('y')))
  })
})
