import type * as React from 'react'
import { Spinner as SpinnerPrimitive } from '@/components/ui/spinner'

/**
 * 加载指示。安装目录里的组件不手改（见 DESIGN.md），所以中文无障碍标签由这层提供：
 * 未显式传入 aria-label 时统一读作“加载中”。
 */
export function Spinner({ ...props }: React.ComponentProps<typeof SpinnerPrimitive>) {
  return <SpinnerPrimitive aria-label="加载中" {...props} />
}
