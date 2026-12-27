import { useContext, useMemo } from 'react'
import { GANTT_COLORS } from '@/components/reui/gantt/gantt-bar'
import { WorkspaceProjectIds, colorSlots } from './timeline'
import type { Project } from './model'

export function useProjectColor() {
  const ids = useContext(WorkspaceProjectIds)
  return useMemo(() => {
    const slots = colorSlots(ids, GANTT_COLORS.length)
    return (project: Project) => GANTT_COLORS[slots.get(project.id) ?? 0].value
  }, [ids])
}
