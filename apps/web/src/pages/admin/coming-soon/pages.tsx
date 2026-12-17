import { ComingSoonPage } from './ComingSoonPage'

/** 只搭导航骨架的三个页面：数字员工、待办事项与开放社区。外部集成已有正式页面。 */
export const DigitalEmployeePage = () => <ComingSoonPage path="/digital-employee" />
export const TodoPage = () => <ComingSoonPage path="/todo" />
export const CommunityPage = () => <ComingSoonPage path="/community" />
