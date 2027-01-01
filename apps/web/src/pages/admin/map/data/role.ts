/** 业务负责人的定位、主职责、职责边界与协作角色。 */
import type { RoleData } from './types'

export const ROLE: RoleData = {
  positioning: '面向领域的稳定安全专业伙伴，是领域与生产办公系统运营中心之间的桥梁与价值连接者。',
  mission: [
    '保障生产办公系统稳定运行',
    '保障资金资产安全',
    '保障财报准确',
  ],
  duties: [
    {
      id: 'duty-1',
      title: '应用分层分级管理',
      text: '负责支撑领域进行应用的分层分级管理（资金收付安全应用、财报应用）。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A23' },
        { doc: 'ppt-org-v13', loc: 'B6' },
      ],
    },
    {
      id: 'duty-2',
      title: '上线准入独立控制与协同控制',
      text: '担任上线准入官，对资金收付安全相关应用模块的上线准入进行独立控制审核；对于非资金收付安全相关应用，承担协同控制职责。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A23—A24' },
        { doc: 'ppt-org-v13', loc: 'B6、B8—B9' },
      ],
    },
    {
      id: 'duty-3',
      title: '重大变更、重大保障及专项工作协同',
      text: '协同组织领域内的重大变更、重大保障及专项工作。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A23、A26' },
        { doc: 'ppt-org-v13', loc: 'B6、B12' },
      ],
    },
    {
      id: 'duty-4',
      title: '稳定安全系统性规划与落地',
      text: '使能领域做好稳定安全系统性规划和落地，涵盖DFX、监控告警、故障感知、快速恢复、自愈机制及演练。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A23、A25' },
        { doc: 'ppt-org-v13', loc: 'B6、B10' },
      ],
    },
    {
      id: 'duty-5',
      title: '领域需求闭环与优秀实践萃取',
      text: '负责领域需求的端到端闭环管理和优秀实践萃取。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A23、A27' },
        { doc: 'ppt-org-v13', loc: 'B6、B13' },
      ],
    },
  ],
  boundaries: [
    {
      id: 'boundary-1',
      title: '两类应用的控制方式不同',
      text: '资金收付安全应用实行独立控制，非资金收付安全相关应用承担协同控制，两类应用的控制方式不同。',
      pending: 'Checklist v2.0 已将上线准入审核、独立控制相关工作项调整为上线准入规则落地；两份汇报材料仍把业务负责人定义为独立控制审核、上线准入的最后一道关卡，调整后的最终审核与决策权归属待统一。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A23—A24' },
        { doc: 'ppt-org-v13', loc: 'B6、B8—B9' },
        { doc: 'checklist-v2', loc: '版本说明 · v2.0' },
      ],
    },
    {
      id: 'boundary-2',
      title: '对目标负责不等于亲自执行技术措施',
      text: '业务负责人统筹目标、进展与问题闭环，产品 SRE Leader 与产品团队负责可用性措施的实际落地和技术执行。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A16' },
      ],
    },
    {
      id: 'boundary-3',
      title: '作业、专业建设与应急指挥分工',
      text: '作业中心负责高风险变更集中作业与执行质量，能力中心负责运维专业能力建设，系统运行保障指挥中心负责应急处置与调度指挥。',
      sources: [
        { doc: 'ppt-org-v13', loc: 'B5' },
      ],
    },
    {
      id: 'boundary-4',
      title: '桥梁不能成为瓶颈',
      text: '流程明确、职责清晰的事务直接对接产品团队，业务负责人聚焦复杂专项和无明确责任人的事项。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A21—A22' },
        { doc: 'ppt-org-v13', loc: 'B3—B4' },
      ],
    },
    {
      id: 'boundary-5',
      title: '专业安全技术与问题的责任边界',
      text: '专业安全技术与问题由安全 COE 或安全专家负责，业务负责人与 OCC 协同支撑安全相关统一性事项。',
      pending: '安全接口的具体责任方在A21表述为平台一部，B3表述为安全COE或者安全专家负责专业性的技术和问题，责任边界待统一。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A21' },
        { doc: 'ppt-org-v13', loc: 'B3' },
      ],
    },
    {
      id: 'boundary-6',
      title: '生产准入与变更组织名称',
      text: '组织运作材料使用「生产准入与变更」，职责汇报材料另使用「控制中心」。',
      pending: '同一协作组织在材料中的名称不一致，待统一。',
      sources: [
        { doc: 'ppt-org-v13', loc: 'B5' },
        { doc: 'ppt-duty-v13', loc: 'A26' },
      ],
    },
  ],
  partners: [
    {
      role: '产品团队与 SRE',
      duty: '执行稳定安全与可用性措施，反馈领域诉求并参与重大变更和保障协同。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A16—A17' },
        { doc: 'ppt-org-v13', loc: 'B15' },
      ],
    },
    {
      role: '作业中心',
      duty: '负责生产办公系统高风险变更集中作业，对作业执行质量结果负责。',
      sources: [
        { doc: 'ppt-org-v13', loc: 'B5' },
      ],
    },
    {
      role: '能力中心',
      duty: '建设运维专业能力，赋能和支持产品团队，支撑高可用架构与演练。',
      sources: [
        { doc: 'ppt-org-v13', loc: 'B5' },
      ],
    },
    {
      role: '系统运行保障指挥中心（OCC）',
      duty: '连接用户、实时感知、监测预警、应急处置、调度指挥并驱动闭环。',
      sources: [
        { doc: 'ppt-org-v13', loc: 'B5' },
      ],
    },
    {
      role: '安全 COE 与专家',
      duty: '负责专业安全技术与问题，协同支撑安全相关统一性事项。',
      sources: [
        { doc: 'ppt-org-v13', loc: 'B3' },
      ],
    },
    {
      role: '生产准入与变更组织',
      duty: '开展应用注册、上线准入、账号管理、变更管理、安全部署等独立控制或协同控制；另一份材料称「控制中心」，名称待统一。',
      sources: [
        { doc: 'ppt-org-v13', loc: 'B5' },
        { doc: 'ppt-duty-v13', loc: 'A26' },
      ],
    },
    {
      role: '准入专家',
      duty: '协同开展上线准入审核与风险把关。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A5、A7' },
        { doc: 'ppt-org-v13', loc: 'B8' },
      ],
    },
    {
      role: '业务代表与领域 IT 主管',
      duty: '参与业务验收、风险审视、运维规划与阶段总结沟通，同步领域诉求。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A22、A24' },
        { doc: 'ppt-org-v13', loc: 'B4' },
        { doc: 'checklist-v2', loc: '大类五 · 连接与协同' },
      ],
    },
    {
      role: '领域 ST 与例会机制',
      duty: '例行对齐领域诉求、重点工作进展与运维规划，促进复杂专项协同。',
      sources: [
        { doc: 'ppt-duty-v13', loc: 'A22' },
        { doc: 'ppt-org-v13', loc: 'B4、B15' },
      ],
    },
  ],
  sources: [
    { doc: 'ppt-duty-v13', loc: 'A11、A16、A21—A24' },
    { doc: 'ppt-org-v13', loc: 'B3—B6、B8—B9、B15' },
  ],
}
