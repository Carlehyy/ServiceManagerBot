import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Check, Image, ImagePlus, Paperclip, UploadCloud, X } from 'lucide-react'
import { toast } from 'sonner'
import { Frame, FrameHeader, FrameTitle, FramePanel } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Cover, Files, column, row, meta, line } from './PracticeElements'
import { postErrorMessage } from './postFormat'
import { topics, type PostExtras } from './postsApi'
import { POST_MEDIA_LIMITS, uploadMedia } from './postUpload'

const accept = '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.md,.csv,.txt,.jpg,.jpeg,.png,.webp,.zip'
type Task = { file: File; kind: 'attachment' | 'image'; error?: string }

export function PracticeUploads({
  value: s,
  set,
  onPending,
  disabled,
}: {
  value: PostExtras
  set: Dispatch<SetStateAction<PostExtras>>
  onPending: (pending: boolean) => void
  disabled: boolean
}) {
  const [queue, setQueue] = useState<Task[]>([])
  const [progress, setProgress] = useState(0)
  const [over, setOver] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const coverInput = useRef<HTMLInputElement>(null)
  const reading = queue.some((t) => t.kind === 'image')
  const change = (patch: Partial<PostExtras>) => set((prev) => ({ ...prev, ...patch }))
  const pending = queue.length > 0
  useEffect(() => {
    onPending(pending)
  }, [pending, onPending])
  const active = queue.find((t) => !t.error)

  // 一次只占用一个上传名额，为正文中的媒体保留另一个。取消或卸载时中止传输。
  useEffect(() => {
    if (!active || disabled) return
    const { file, kind } = active
    let cancelled = false
    setProgress(0)
    const handle = uploadMedia(file, kind, ({ loaded, total }) => setProgress(Math.min(99, Math.floor((100 * loaded) / total))))
    handle.promise
      .then((media) => {
        if (cancelled) return
        set((prev) =>
          kind === 'image'
            ? { ...prev, cover: media.src }
            : { ...prev, attachments: [...prev.attachments, { id: media.id, name: file.name, size: media.size }] },
        )
        setQueue((old) => old.filter((t) => t !== active))
      })
      .catch((e) => {
        if (cancelled) return
        setQueue((old) => old.map((t) => (t === active ? { ...t, error: postErrorMessage(e, '上传失败，请重试') } : t)))
      })
    return () => {
      cancelled = true
      handle.abort()
    }
  }, [active, set, disabled])

  const count = s.attachments.length + queue.filter((t) => t.kind === 'attachment').length
  function enqueue(files: File[], kind: Task['kind'] = 'attachment') {
    if (disabled) return
    const next = [...queue]
    for (const file of files) {
      if (kind === 'attachment') {
        if (s.attachments.length + next.filter((t) => t.kind === kind).length >= 5) {
          toast.error('每篇案例最多 5 份附件')
          break
        }
        if (s.attachments.some((t) => t.name === file.name) || next.some((t) => t.file.name === file.name)) {
          toast.error('已添加同名附件')
          continue
        }
        if (!accept.split(',').some((ext) => file.name.toLowerCase().endsWith(ext))) {
          toast.error('不支持的附件格式')
          continue
        }
      }
      if (!file.size) {
        toast.error('文件是空的')
        continue
      }
      if (file.size > (kind === 'image' ? POST_MEDIA_LIMITS.image : 20 * 1024 * 1024)) {
        toast.error(kind === 'image' ? '封面最大 10 MB' : '附件最大 20 MB')
        continue
      }
      next.push({ file, kind })
    }
    setQueue(next)
  }

  function tasks(kind: Task['kind']) {
    return queue
      .filter((task) => task.kind === kind)
      .map((task) => (
        <div key={task.kind + task.file.name} className="flex min-w-0 flex-col gap-2 practice-reveal">
          <div className={line}>
            <span className="truncate">{task.file.name}</span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={'取消 ' + task.file.name}
              onClick={() => setQueue((old) => old.filter((t) => t !== task))}
            >
              <X />
            </Button>
          </div>
          {task.error ? (
            <div className={row}>
              <FieldError>{task.error}</FieldError>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setQueue((old) => old.map((t) => (t === task ? { ...t, error: undefined } : t)))}
              >
                重试
              </Button>
            </div>
          ) : task === active ? (
            <>
              <Progress value={progress} aria-label={task.file.name} />
              <span className={meta}>上传中 {progress}%</span>
            </>
          ) : (
            <span className={meta}>等待上传</span>
          )}
        </div>
      ))
  }
  return (
    <aside className={column} inert={disabled}>
      <Frame
        dense
        spacing="default"
        aria-label="配套附件"
        onDragOver={(e) => {
          e.preventDefault()
          setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault()
          setOver(false)
          enqueue(Array.from(e.dataTransfer.files))
        }}
      >
        <FrameHeader>
          <div className={row}>
            <FrameTitle className={line}>
              <Paperclip className="size-4" />
              配套附件<span className={meta}>{count} / 5</span>
            </FrameTitle>
            <Input
              type="file"
              multiple
              className="hidden"
              accept={accept}
              ref={input}
              aria-label="选择附件"
              onChange={(e) => {
                enqueue(Array.from(e.target.files ?? []))
                e.target.value = ''
              }}
            />

            <Button type="button" variant="outline" disabled={count >= 5} onClick={() => input.current?.click()}>
              <UploadCloud data-icon="inline-start" />
              上传附件
            </Button>
          </div>
        </FrameHeader>
        <FramePanel className={column}>
          {s.attachments.length > 0 && (
            <Files files={s.attachments} remove={(i) => change({ attachments: s.attachments.filter((_, n) => i !== n) })} />
          )}

          {tasks('attachment')}
          {(count < 5 || over) && <p className={meta}>{over ? '松开即可添加' : '可拖入文档、图片或 ZIP，单份最多 20 MB'}</p>}
        </FramePanel>
      </Frame>
      <Frame dense spacing="default">
        <FrameHeader>
          <div className={row}>
            <FrameTitle className={line}>
              <Image className="size-4" />
              案例封面
            </FrameTitle>
            <div className={line}>
              {s.cover !== null && (
                <Button type="button" variant="ghost" size="sm" disabled={reading} onClick={() => change({ cover: null })}>
                  移除
                </Button>
              )}
              <Input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                aria-label="选择封面"
                ref={coverInput}
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.[0]) enqueue([e.target.files[0]], 'image')
                  e.target.value = ''
                }}
              />
              <Button type="button" variant="outline" disabled={reading} onClick={() => coverInput.current?.click()}>
                <ImagePlus />
                {reading ? '上传中' : '上传封面'}
              </Button>
            </div>
          </div>
        </FrameHeader>
        <FramePanel className={column}>
          {tasks('image')}
          <Cover value={s.cover} />
          <div className="grid grid-cols-4 gap-2">
            {topics.slice(0, 4).map((name, i) => (
              <a
                href="#practice-cover"
                key={name}
                aria-label={'选择封面 ' + name}
                aria-current={s.cover === i ? 'true' : undefined}
                className="practice-feature relative focus-visible:outline-ring"
                onClick={(e) => {
                  e.preventDefault()
                  setQueue((old) => old.filter((t) => t.kind !== 'image'))
                  change({ cover: i })
                }}
              >
                <Cover value={i} />
                {s.cover === i && (
                  <Check className="absolute right-1 bottom-1 size-4 rounded-full bg-primary text-primary-foreground practice-acknowledged" />
                )}
              </a>
            ))}
          </div>
        </FramePanel>
      </Frame>
    </aside>
  )
}
