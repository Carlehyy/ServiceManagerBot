/** MetaERP 领域的业务流、产品线、关键时刻与风险主题。 */
import type { DomainData } from './types'

export const DOMAINS: DomainData[] = [
  {
    id: 'domain-metaerp',
    name: 'MetaERP',
    summary: 'MetaERP 是服务经理当前承接的领域，覆盖销售、供应链、财经业务与供应、采购、财经、MetaIT & GC 产品。',
    pending: '业务流按培养计划展开为 3 类学习主题；两份汇报材料称 MetaERP 有 4 大业务流、74 个关键业务场景，第 4 类业务流与场景明细待确认。',
    pendingTone: 'pending',
    flows: [
      {
        id: 'domain-flow-sales',
        title: '销售业务',
        points: [
          '1）销售业务全流程与系统落点',
          '2）关键业务规则（价格、信用、发货与开票、收入确认）',
          '3）关键时点与业务压力',
          '4）资金收付安全相关风险点',
          '5）关键应用、场景与业务干系人',
        ],
        pending: '业务流程、系统落点与关键场景的详细内容待补充。',
        workRefs: ['work-s01', 'work-s03', 'work-s05', 'work-s10', 'work-s13'],
        sources: [{ doc: 'plan-metaerp', loc: '培养计划 · 第6讲' }],
      },
      {
        id: 'domain-flow-supply',
        title: '供应链业务',
        points: [
          '1）供应链业务全流程与系统落点',
          '2）关键业务规则（库存批次、工单状态、采购结算）',
          '3）关键时点与业务压力',
          '4）资金收付安全相关风险点',
          '5）关键应用、场景与业务干系人',
        ],
        pending: '业务流程、系统落点与关键场景的详细内容待补充。',
        workRefs: ['work-s01', 'work-s03', 'work-s05', 'work-s10', 'work-s13'],
        sources: [{ doc: 'plan-metaerp', loc: '培养计划 · 第7讲' }],
      },
      {
        id: 'domain-flow-finance',
        title: '财经业务',
        points: [
          '1）财经业务全流程与系统落点',
          '2）关键业务规则（科目、计税、汇率、跨期、折旧）',
          '3）财报质量与ITGC控制',
          '4）资金收付安全在财经环节的落点',
          '5）关键时点与业务干系人',
        ],
        pending: '业务流程、系统落点与关键场景的详细内容待补充。',
        workRefs: ['work-s01', 'work-s03', 'work-s05', 'work-s10', 'work-s13'],
        sources: [{ doc: 'plan-metaerp', loc: '培养计划 · 第8讲' }],
      },
    ],
    products: [
      {
        id: 'domain-product-supply',
        title: 'MetaERP供应产品',
        points: [
          '1）产品范围与边界（库存、生产工单、订单）',
          '2）应用分级、关键场景与资金收付安全模块',
          '3）核心数据表、数据链路与集成关系',
          '4）版本与变更节奏',
          '5）高风险改动类型',
          '6）产品线干系人与协作方式',
        ],
        pending: '业务流程、系统落点与关键场景的详细内容待补充。',
        workRefs: ['work-s01', 'work-s02', 'work-s05', 'work-s11', 'work-s13'],
        sources: [{ doc: 'plan-metaerp', loc: '培养计划 · 第9讲' }],
      },
      {
        id: 'domain-product-purchase',
        title: 'MetaERP采购产品',
        points: [
          '1）产品范围与边界（采购履行）',
          '2）应用分级、关键场景与资金收付安全模块',
          '3）核心数据表、数据链路与集成关系',
          '4）版本与变更节奏',
          '5）高风险改动类型',
          '6）产品线干系人与协作方式',
        ],
        pending: '业务流程、系统落点与关键场景的详细内容待补充。',
        workRefs: ['work-s01', 'work-s02', 'work-s05', 'work-s11', 'work-s13'],
        sources: [{ doc: 'plan-metaerp', loc: '培养计划 · 第10讲' }],
      },
      {
        id: 'domain-product-finance',
        title: 'MetaERP财经产品',
        points: [
          '1）产品范围与边界（核算、计税、应付、应收、成本、资产）',
          '2）资金收付安全模块归属',
          '3）应用分级与关键场景',
          '4）核心数据表与集成关系',
          '5）高风险改动类型',
          '6）与财报质量、ITGC的关系',
        ],
        pending: '业务流程、系统落点与关键场景的详细内容待补充。',
        workRefs: ['work-s01', 'work-s02', 'work-s03', 'work-s05', 'work-s11', 'work-s13'],
        sources: [{ doc: 'plan-metaerp', loc: '培养计划 · 第11讲' }],
      },
      {
        id: 'domain-product-metait-gc',
        title: 'MetaIT & GC产品',
        points: [
          '1）产品定位与覆盖范围',
          '2）关键应用与关键场景',
          '3）与ITGC、财报质量监控的衔接',
          '4）核心数据与集成关系',
          '5）主要风险点',
          '6）干系人与协作方式',
        ],
        pending: '业务流程、系统落点与关键场景的详细内容待补充。',
        workRefs: ['work-s01', 'work-s03', 'work-s05', 'work-s13'],
        sources: [{ doc: 'plan-metaerp', loc: '培养计划 · 第12讲' }],
      },
    ],
    moments: [
      {
        id: 'domain-moment-finance-close',
        title: '财经月结与年结保障',
        points: [
          '围绕账务月结、半年结与年结开展保障。',
          '保障前识别风险并制定预案，保障中开展巡检与异常升级，保障后复盘总结。',
        ],
        workRefs: ['work-s03', 'work-s10', 'work-s13'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A8、A11—A12、A17、A28' },
        ],
      },
      {
        id: 'domain-moment-order-sprint',
        title: '订货收入冲刺保障',
        points: ['每季度开展订货收入冲刺保障，统筹资源并提前识别风险。'],
        workRefs: ['work-s10', 'work-s13'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A17、A26、A28' },
        ],
      },
      {
        id: 'domain-moment-t-review',
        title: 'Q1/Q3 T级审视',
        points: ['在 Q1、Q3 开展 T 级审视，支撑应用差异化管控。'],
        workRefs: ['work-s01', 'work-s05'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A12、A28' },
        ],
      },
      {
        id: 'domain-moment-major-change',
        title: '重大版本变更与升级',
        points: ['围绕重大版本变更开展规划、准入风险识别、协同评审与复盘。'],
        workRefs: ['work-s02', 'work-s03', 'work-s11'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A6—A7、A26' },
        ],
      },
      {
        id: 'domain-moment-dr-drill',
        title: '高可用与容灾演练',
        points: ['上半年、下半年开展演练，推进容灾建设、演练验证与问题闭环。'],
        workRefs: ['work-s06', 'work-s07'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A9、A28' },
        ],
      },
      {
        id: 'domain-moment-supply-delivery',
        title: '供应链发货保障',
        points: ['在年中、年底开展供应链发货保障，做好人员安排、风险识别与巡检。'],
        workRefs: ['work-s10', 'work-s13'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A17、A28' },
        ],
      },
    ],
    themes: [
      {
        id: 'domain-theme-funds-entry',
        title: '资金收付安全与上线准入',
        points: [
          '落实资金收付安全应用独立控制与非资金收付安全应用协同控制。',
          '推动上线准入规则落地、风险识别与问题闭环。',
        ],
        pending: '具体应用清单与业务流全景待补充；应用数量在各材料之间口径不一，待统一后再补。',
        pendingTone: 'pending',
        workRefs: ['work-s01', 'work-s02', 'work-s03', 'work-s04'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A4、A23' },
          { doc: 'ppt-org-v13', loc: 'B9' },
        ],
      },
      {
        id: 'domain-theme-finance-itgc',
        title: '财报质量与 ITGC',
        points: [
          '梳理财报相关应用，运营财报质量监控，保障财报数据准确。',
          '学习财报质量与 ITGC 控制及其在财经产品中的衔接。',
        ],
        pending: '具体应用清单与业务流全景待补充；应用数量在各材料之间口径不一，待统一后再补。',
        pendingTone: 'pending',
        workRefs: ['work-s01', 'work-s03', 'work-s05'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A11' },
          { doc: 'ppt-org-v13', loc: 'B6、B15' },
          { doc: 'plan-metaerp', loc: '培养计划 · 第8、11—12讲' },
        ],
      },
      {
        id: 'domain-theme-major-change-support',
        title: '重大变更与重大保障',
        points: [
          '协同重大变更、重大保障及专项工作，统筹资源并提前识别风险。',
          '开展保障准备、执行、总结与重大变更复盘。',
        ],
        pending: '具体应用清单与业务流全景待补充；应用数量在各材料之间口径不一，待统一后再补。',
        pendingTone: 'pending',
        workRefs: ['work-s07', 'work-s10', 'work-s11', 'work-s14'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A6—A7、A17、A26' },
        ],
      },
      {
        id: 'domain-theme-dr-recovery',
        title: '容灾与快速恢复',
        points: [
          '推进异地热备容灾、快速恢复、备份与演练能力建设。',
          '通过演练验证与复盘改进提升极端场景下的恢复能力。',
        ],
        pending: '具体应用清单与业务流全景待补充；应用数量在各材料之间口径不一，待统一后再补。',
        pendingTone: 'pending',
        workRefs: ['work-s06', 'work-s07', 'work-s12'],
        sources: [
          { doc: 'ppt-duty-v13', loc: 'A8—A9、A11、A25' },
        ],
      },
    ],
    sources: [
      { doc: 'ppt-duty-v13', loc: 'A3—A12、A17、A23、A25、A28' },
      { doc: 'ppt-org-v13', loc: 'B6、B9—B10、B15' },
      { doc: 'plan-metaerp', loc: '培养计划 · 第6—12讲' },
    ],
  },
]
