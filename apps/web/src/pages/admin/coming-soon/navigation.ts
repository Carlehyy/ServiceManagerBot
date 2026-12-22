import { ChartNoAxesCombined, Building2, CalendarRange, LayoutDashboard, Target } from 'lucide-react'

// 演示区只借用待办页的锚点，不增加服务端路由或改变角色默认落点。
export const demoPages = [
  { key: 'overview', label: '工作台', icon: LayoutDashboard },
  { key: 'goals', label: '目标看板', icon: Target },
  { key: 'analytics', label: '运营分析', icon: ChartNoAxesCombined },
  { key: 'plans', label: '保障计划', icon: CalendarRange },
  { key: 'accounts', label: '客户台账', icon: Building2 },
] as const
