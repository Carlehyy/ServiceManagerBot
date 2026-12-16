/** 作战地图引用的资料登记表。 */
import type { SourceDoc } from './types'

export const SOURCES: SourceDoc[] = [
  {
    id: 'checklist-v2',
    title: '服务经理工作checklist',
    version: 'v2.0',
    note: '作为工作地图的骨架，工作项按原文录入。',
  },
  {
    id: 'ppt-duty-v13',
    title: '服务经理工作、定位和职责汇报',
    version: 'V1.3',
    note: '用于核对岗位定位、主职责、职责边界与领域实践；原件在团队空间「服务经理定位与职责」文件夹',
  },
  {
    id: 'ppt-org-v13',
    title: '服务经理组织运作介绍',
    version: 'V1.3',
    note: '用于核对组织协作关系、五项主职责与职责边界；原件在团队空间「服务经理定位与职责」文件夹',
  },
  {
    id: 'plan-metaerp',
    title: '服务经理培养计划（MetaERP 领域）',
    version: '',
    note: '采用四阶段、12 讲的学习主题与要点；不含个人排期与完成状态。',
  },
  {
    id: 'team-space',
    title: '服务经理团队空间',
    version: '',
    note: '资料目录以团队空间为准。',
  },
  {
    id: 'itsm-map',
    title: '变更知识地图（IT平台服务部社区）',
    version: '',
    note: '提供变更流程规则、按角色注意事项、平台操作、经典案例与值班窗口参考',
  },
]
