import { describe, expect, it } from 'vitest'
import { mobileDestination, mobileLink } from './mobile-access'

const id = 'd754ce29-e5a1-460a-bb6c-3b89049bc499'
const current = {
  origin: 'https://platform.example.com', pathname: '/digital-employee',
  search: '?c=' + id + '&draft=private', hash: '#other',
}

describe('手机访问', () => {
  it('从本机打开时使用配置的外网入口，只在片段中传递当前会话编号', () => {
    const url = mobileLink('https://phone.example.com:8443/', { ...current, origin: 'http://127.0.0.1:3111' })!
    expect(url.href).toBe('https://phone.example.com:8443/mobile-login#' + id)
    expect(mobileDestination('user', url.hash)).toBe('/digital-employee?c=' + id)
    expect(mobileDestination('admin', url.hash)).toBe('/admin/users')
  })

  it('未配置时沿用当前 HTTPS 域名，其它页面及无效编号均回到员工名册', () => {
    for (const location of [{ ...current, pathname: '/notes' }, { ...current, search: '?c=not-a-conversation' }]) {
      expect(mobileLink(undefined, location)?.href).toBe('https://platform.example.com/mobile-login')
    }
    expect(mobileDestination('user', '#//other.example.com')).toBe('/digital-employee')
  })

  it.each([null, 'http://platform.example.com', 'https://localhost', 'https://127.0.0.1', 'https://[::1]',
    'https://192.168.1.1', 'https://office.local', 'https://user@platform.example.com',
    'https://platform.example.com/path', 'https://platform.example.com?next=abc', 'https://platform.example.com/#',
    'https://platform.example.com:70000', 'https://a..example.com', 'https://host', 'malformed',
  ])('拒绝不可用的配置且不回退至浏览器地址 %s', origin => {
    expect(mobileLink(origin, current)).toBeNull()
    if (origin) expect(mobileLink(undefined, { ...current, origin })).toBeNull()
  })
})
