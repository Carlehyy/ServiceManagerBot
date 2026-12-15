/** 推送收件人目录的公共契约：Web 检索/预览/发送与 MCP 工具都只依赖这一层。 */
export interface Employee {
  name: string
  employeeNo: string
  account: string
  /** 部门：只用于界面区分同名人员，不参与身份核验、不进审计；接口没返回时为空串。 */
  department: string
}

export interface EmployeeSearch {
  employees: Employee[]
  truncated: boolean
}

/** 批量按账号解析的结果：查到的人给姓名/部门，查不到的账号原样返回供界面回落为只显示账号。 */
export interface EmployeeLookup {
  employees: Employee[]
  unresolved: string[]
}

/**
 * 目录提供方：检索与按账号核验都是在线调用，失败一律抛 PushError（503 directory_unavailable）。
 * 调用方只认「在职且有完整 WeLink 账号」的员工；未命中返回 null，不返回任何其它字段。
 * lookup 是展示用的批量解析（带短期内存缓存，不落盘）；目录实现没提供时由服务层逐个 find 回落。
 */
export interface EmployeeDirectoryProvider {
  find(account: unknown): Promise<Employee | null>
  search(query: unknown, allowed: (account: string) => boolean): Promise<EmployeeSearch>
  lookup?(accounts: readonly string[]): Promise<EmployeeLookup>
}
