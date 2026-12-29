import { useState } from 'react'
import { FilePreview as ReadPreview, type PreviewProps } from '@/components/file-preview/FilePreview'
import { OfficeEditor } from './OfficeEditor'

// Only the employee workspace can enter an editing session.
export function FilePreview({ edit, ...props }: PreviewProps & { edit: boolean }) {
  const [editing, setEditing] = useState(edit)
  return editing
    ? <OfficeEditor path={props.path} url={props.url} close={props.close} fallback={() => setEditing(false)} />
    : <ReadPreview {...props} />
}
