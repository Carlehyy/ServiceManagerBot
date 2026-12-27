import { describe, expect, it } from 'vitest'
import {
  bestPracticesHash, editPostHash, isPostId, LIST_HASH, MINE_HASH, NEW_POST_HASH, parseBestPracticesRoute, postHash,
} from './bestPracticesRoute'

const ID = '3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e'

describe('优秀实践的页内地址', () => {
  it('收藏案例和资料均能单独刷新，错误的子地址回到全部实践', () => {
    for (const view of ['saved', 'savedFiles'] as const)
      expect(parseBestPracticesRoute(bestPracticesHash({view}))).toEqual({view})
    expect(parseBestPracticesRoute('#best-practices/saved/materials/extra')).toEqual({view:'list'})
  })

  it('五个视图各有自己的地址，解析与生成互为逆运算', () => {
    const routes = [
      { view: 'list' as const },
      { view: 'mine' as const },
      { view: 'new' as const },
      { view: 'post' as const, id: ID },
      { view: 'edit' as const, id: ID },
    ]
    for (const route of routes) expect(parseBestPracticesRoute(bestPracticesHash(route))).toEqual(route)
    expect(routes.map(bestPracticesHash)).toEqual([
      '#best-practices', '#best-practices/mine', '#best-practices/new', `#best-practices/post/${ID}`, `#best-practices/post/${ID}/edit`,
    ])
    expect([LIST_HASH, MINE_HASH, NEW_POST_HASH, postHash(ID), editPostHash(ID)]).toEqual(routes.map(bestPracticesHash))
  })

  it('地址栏锚点带不带 # 都能解析；标签下不认识的子路径、写错的帖子 ID 都落到列表，不留空白页', () => {
    expect(parseBestPracticesRoute('best-practices')).toEqual({ view: 'list' })
    expect(parseBestPracticesRoute('#best-practices/')).toEqual({ view: 'list' })
    expect(parseBestPracticesRoute('#best-practices/nonsense')).toEqual({ view: 'list' })
    expect(parseBestPracticesRoute('#best-practices/mine/extra')).toEqual({ view: 'list' })
    expect(parseBestPracticesRoute('#best-practices/post')).toEqual({ view: 'list' })
    expect(parseBestPracticesRoute('#best-practices/post/not-an-id')).toEqual({ view: 'list' })
    expect(parseBestPracticesRoute(`#best-practices/post/${ID}/publish`)).toEqual({ view: 'list' })
    expect(parseBestPracticesRoute(`#best-practices/post/${ID.toUpperCase()}`)).toEqual({ view: 'list' })
    // 只有读写两个地址：别的动作（删除、下线）不能靠改地址触发。
    expect(parseBestPracticesRoute(`#best-practices/post/${ID}/delete`)).toEqual({ view: 'list' })
  })

  it('不以优秀实践标签开头的锚点与本标签无关（返回 null）：别的标签、前缀相同的词、空锚点都不接管', () => {
    expect(parseBestPracticesRoute('')).toBeNull()
    expect(parseBestPracticesRoute('#')).toBeNull()
    expect(parseBestPracticesRoute('#hot-topics')).toBeNull()
    expect(parseBestPracticesRoute('#hot-topics/best-practices')).toBeNull()
    expect(parseBestPracticesRoute('#best-practices-2')).toBeNull()
    expect(parseBestPracticesRoute('#best-practicesx/mine')).toBeNull()
    expect(parseBestPracticesRoute('#admin-main')).toBeNull()
  })

  it('帖子 ID 只认小写的 UUID', () => {
    expect(isPostId(ID)).toBe(true)
    for (const bad of ['', ID.toUpperCase(), ID.slice(1), `${ID}/edit`, `'; DROP TABLE--`, 42, null, undefined]) expect(isPostId(bad)).toBe(false)
  })
})
