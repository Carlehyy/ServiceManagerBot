import { describe, expect, it } from 'vitest'
import { itemVersions } from '../assistant-artifacts'
import { replaced, versions, type Desk, type Delivery } from '@/pages/admin/digital-employee/Deliveries'
import { figures } from './blocks'
import { compareFigures } from './compare'

const md = (a:string,b:string) => compareFigures('周报.md',a,b)
const table = (value:string) => '## 交付\n\n|指标|本期|\n|---|---|\n' + value
const chart = (series=['计划','实际'], values=[90,100],unit='件') =>
  '~~~smbot-chart\n' + JSON.stringify({version:2,title:'月度交付',type:'line',series,unit,points:[{label:'一月',values}]}) + '\n~~~'

describe('conversation results', () => {
  it('indexes real tables, validated charts and diagrams without interpreting examples or malformed specs', () => {
    const mixed = [table('|实际|90|'),chart(),'~~~mermaid\nflowchart LR\nA-->B\n~~~',
      '~~~txt\n'+table('|忽略|1|')+'\n~~~',chart(['重复','重复'])].join('\n\n')
    const items = figures(mixed)
    expect(items.map(f => f.title)).toEqual(['交付','月度交付','交付'])
    expect(items[1].rows[1]).toEqual(['一月','90','100'])
    expect(items[2].diagram).toContain('A-->B')
  })
  it('keeps identically named personal files in different series apart and sorts by version', () => {
    const one = { name:'复核.md', id:'one', series:'series1', version:1, size:5 }
    expect(itemVersions(one,[{...one,id:'two',version:2},{...one,series:'series2',id:'other'},one]).map(v => v.id)).toEqual(['one','two'])
  })
  it('only compares cloud copies of the exact path and invalidates replaced live links', () => {
    const file = { path:'一/复核.md',id:'a',cloud:true } as Delivery
    const old = {...file,id:'b',cloud:false}
    const desk = { agent:'owner',cid:'room',files:[file,old,{...file,path:'二/复核.md',id:'c'},{...file,id:'d'}] } as Desk
    expect(versions(file,desk)?.map(v => v.id)).toEqual(['d','a'])
    expect(versions(file,desk)?.[1].previewUrl).toContain('conversationId=room&delivery=a&preview=1')
    expect(replaced(old,desk.files)).toBe(true)
    expect(replaced(file,desk.files)).toBe(false)
  })
})

describe('structured edition comparison', () => {
  it('matches rows by name across reorders and uses exact signed units and percentage points', () => {
    const a = table('|数量|1,150|\n|达成率|92%|\n|单价|4.1元|\n|原有|1|')
    const b = table('|达成率|96%|\n|单价|3.8元|\n|数量|1,200|\n|后加|2|')
    expect(md(a,b)[0].changes.map(c => c.delta ?? c.label)).toEqual(['+50','+4 个百分点','-0.3元','原有','后加'])
    expect(md(b,a)[0].changes[0].delta).toBe('-4 个百分点')
  })
  it('pairs unchanged series by name and detects new and removed series', () => {
    const result = md(chart(),chart(['实际','预测'],[92,105]))[0]
    expect(result.notes).toEqual(expect.arrayContaining(['移除系列 · 计划（件）','新增系列 · 预测（件）']))
    expect(result.changes).toEqual([{label:'一月 · 实际（件）',from:'100',to:'92',delta:'-8件'}])
    expect(md(chart(),chart(undefined,[110,100],'元'))[0].changes).toEqual([])
  })
  it('avoids false deltas on ambiguous rows, columns, sections or mismatched units', () => {
    const a = table('|A|80%|')
    for (const b of [a+'\n|A|90%|',a.replace('本期','指标'),a.replace('交付','其他口径'),a+'\n\n'+a]) {
      expect(md(a,b).every(item => !item.changes.length && item.notes.length)).toBe(true)
    }
    const mixed = md(a,table('|A|99元|'))[0]
    expect(mixed.changes[0].delta).toBeUndefined()
    expect(mixed.notes.join('')).toContain('单位')
  })
  it('does not subtract values across changes to a separate unit, currency or definition', () => {
    const byUnit = '指标,单位,值\n收入,元,81\n库存,件,5'
    const result = compareFigures('核算.csv', byUnit,'指标,单位,值\n收入,万元,1\n库存,件,9')[0]
    expect(result.changes.find(c => c.label === '收入 · 值')?.delta).toBeUndefined()
    expect(result.changes.find(c => c.label === '库存 · 值')?.delta).toBe('+4件')
    expect(result.notes.join('')).toContain('口径')
    const inconsistent = '产品,单位,金额（元）,工号\nA,万元,83,1200'
    const guarded = compareFigures('核算.csv',inconsistent,inconsistent.replace('83,1200','84,1220'))[0]
    expect(guarded.changes.map(c => c.delta)).toEqual([undefined,undefined])
    const scoped = (name:string,n:number) => '-'.repeat(120) + '\n\n**统计口径：**' + name + '\n\n' + table('|一月|' + n + '|')
    expect(md(scoped('全国',100),scoped('本地',20))[0].changes).toEqual([])
  })
  it('handles CSV and TSV, following column names and preserving identifiers and literal text', () => {
    const a = '月份,工号,金额（元）,说明\n一月,1234,2.09,=1\n二月,0007,1,原文'
    const b = '月份,金额（元）,工号,说明\n二月,1,0007,原文\n一月,3.1,9876,=2'
    for (const [suffix,delimiter] of [['csv',','],['tsv','\t']]) {
      const result = compareFigures('同名.'+suffix,a.replaceAll(',',delimiter),b.replaceAll(',',delimiter))[0]
      expect(result.changes.map(change => change.delta)).toEqual([undefined,'+1.01元',undefined])
    }
  })
})
