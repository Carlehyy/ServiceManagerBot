/**
 * 必填标记：跟在字段名后面的红色星号，选填项不标。
 * 控件本身带 `required`，读屏软件已经会读出“必填”，所以星号只给看得见的人。
 */
export function RequiredMark() {
  return <span aria-hidden="true" className="text-destructive">*</span>
}
