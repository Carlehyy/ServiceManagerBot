import { ComingSoonPage } from './ComingSoonPage'

/** 只搭导航骨架的三个页面：数字员工、待办事项、外部集成。作战地图（map/）与开放社区（community/）另有自己的页面。 */
export const DigitalEmployeePage = () => <ComingSoonPage path="/digital-employee" />
export const TodoPage = () => <ComingSoonPage path="/todo" />
export const IntegrationsPage = () => <ComingSoonPage path="/integrations" />
