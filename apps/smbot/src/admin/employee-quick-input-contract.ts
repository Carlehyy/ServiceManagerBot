export const EMPLOYEE_QUICK_INPUTS_PATH = "/api/admin/digital-employee/quick-inputs"
export const QUICK_INPUT_TITLE_LIMIT = 100
export const QUICK_INPUT_CONTENT_LIMIT = 2_000
export const EMPLOYEE_MESSAGE_LIMIT = 12_000

export interface EmployeeQuickInputDraft {
  id?: string
  title: string
  content: string
}

export interface EmployeeQuickInput extends EmployeeQuickInputDraft {
  id: string
}

export interface EmployeeQuickInputsSnapshot {
  revision: number
  items: EmployeeQuickInput[]
}
