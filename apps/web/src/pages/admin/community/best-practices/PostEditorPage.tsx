/**
 * 写帖子 / 编辑帖子页：自动保存、发布、下线、删除。保存的时序在 postSaveFlow.ts。
 *
 * - 写的内容 1.5 秒后自动保存；离开页面时把没保存的写出去。发布前一定先保存，发布的始终是存下来的一份。
 * - 新帖子第一次有内容时才在服务端建草稿，建好后地址换成编辑地址（不新增历史记录）。
 * - 版本冲突（同一个帖子在别处被改过，比如另一个标签页）时不覆盖：停下自动保存，由作者决定是否重新加载。
 * - 刷新或关闭页面时还有没保存的内容、或有文件在上传，浏览器会先问一句。
 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, BookOpen, Ellipsis, EyeOff, PenLine, Save, Send, Trash2, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { EmptyState } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/spinner'
import { editPostHash, LIST_HASH, MINE_HASH, postHash } from './bestPracticesRoute'
import { PostEditor, type PostEditorHandle } from './PostEditor'
import { CONFIRM_DELETE, CONFIRM_OFFLINE, PostConfirmDialog, type PostConfirmRequest } from './PostConfirmDialog'
import { Frame, FramePanel } from '@/components/reui/frame'
import { CaseArticle, Materials } from './CaseArticle'
import { PracticeUploads } from './PracticeUploads'
import { Category, column, split } from './PracticeElements'
import { postDocPlainText, postDocHasContent, emptyPostDoc, POST_TITLE_MAX, type PostDoc } from './postDoc'
import {
  isApiError,
  isPostNotFound,
  isRevisionConflict,
  postErrorMessage,
  postSaveStateText,
  type PostSaveState,
} from './postFormat'
import {
  currentQuestion,
  blankExtras,
  createPost,
  deletePost,
  fetchPost,
  publishPost,
  savePost,
  unpublishPost,
  type PostDetailView,
  type PostStatus,
} from './postsApi'
import { contentKey, PostSaveFlow, postPublishProblem } from './postSaveFlow'

const outlineTitles = ['遇到了什么问题', '具体做法', '实际效果与注意事项']
const AUTOSAVE_DELAY_MS = 1500

type Phase = 'loading' | 'ready' | 'missing' | 'error'

export function PostEditorPage({
  postId,
  weekly = false,
  toolbarHost,
}: {
  postId: string | null
  weekly?: boolean
  toolbarHost?: HTMLElement | null
}) {
  const editing = postId !== null
  const [phase, setPhase] = useState<Phase>(editing ? 'loading' : 'ready')
  const [loadError, setLoadError] = useState('')
  const [loadNonce, setLoadNonce] = useState(0)

  const [extras, setExtras] = useState(() => blankExtras(weekly))
  const [question, setQuestion] = useState('')
  useEffect(() => {
    if (!extras.weekly) return
    const controller = new AbortController()
    currentQuestion(controller.signal)
      .then(setQuestion)
      .catch(() => {
        if (!controller.signal.aborted) setQuestion('暂时无法加载本周话题')
      })
    return () => controller.abort()
  }, [extras.weekly])
  const [pending, setPending] = useState(false)
  const [preview, setPreview] = useState(false)
  const [title, setTitle] = useState('')
  const [doc, setDoc] = useState<PostDoc>(emptyPostDoc)
  const [status, setStatus] = useState<PostStatus>('draft')
  const [hasChanges, setHasChanges] = useState(false)
  const [id, setId] = useState<string | null>(postId)
  const [saveState, setSaveState] = useState<PostSaveState>('saved')
  const [savedAt, setSavedAt] = useState<Date | null>(null)
  const [saveError, setSaveError] = useState('')
  const [deleted, setDeleted] = useState(false)
  const [titleError, setTitleError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [action, setAction] = useState<'publish' | 'unpublish' | 'delete' | null>(null)
  const [confirm, setConfirm] = useState<'unpublish' | 'delete' | null>(null)
  const [actionError, setActionError] = useState('')

  // 保存流程在组件卸载之后还可能要把最后一段内容存完：它只认这些 ref，不依赖闭包里的旧值。
  const latest = useRef({ title, doc, extras })
  latest.current = { title, doc, extras }
  const uploadingRef = useRef(false)
  const mounted = useRef(true)
  const flowRef = useRef<PostSaveFlow | null>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<PostEditorHandle>(null)

  const adoptStatus = (detail: PostDetailView) => {
    setStatus(detail.status)
    setHasChanges(detail.hasUnpublishedChanges)
  }
  const adoptCreated = (created: string) => {
    setId(created)
    // 新建的帖子：地址换成编辑地址，不新增历史记录（后退仍然回到写帖子之前的页面）。
    if (window.location.hash !== editPostHash(created)) window.history.replaceState({}, '', editPostHash(created))
  }

  if (!flowRef.current) {
    flowRef.current = new PostSaveFlow(
      {
        read: () => latest.current,
        create: createPost,
        save: savePost,
        onCreated: (created) => {
          if (mounted.current) adoptCreated(created)
        },
        onResult: (result) => {
          if (!mounted.current) return
          switch (result.kind) {
            case 'saving':
              setSaveState('saving')
              break
            case 'saved':
              adoptStatus(result.detail)
              setSaveState('saved')
              setSavedAt(result.savedAt)
              setSaveError('')
              break
            case 'conflict':
              setSaveState('conflict')
              break
            case 'deleted':
              setDeleted(true)
              setPhase('missing')
              break
            case 'error':
              setSaveState('error')
              setSaveError(result.message)
              break
          }
        },
      },
      { id: postId, key: contentKey('', emptyPostDoc(), blankExtras(weekly)), revision: 0 },
    )
  }
  const flow = flowRef.current

  useEffect(() => {
    mounted.current = true
    return () => {
      // 离开页面：把还没保存的内容写出去（请求不随组件卸载而中断）。
      void flow.run()
      mounted.current = false
    }
  }, [flow])

  // 打开已有的帖子：读工作副本。不是作者、或帖子不存在，都按「不存在」处理（服务端不区分）。
  useEffect(() => {
    if (!editing) return
    const controller = new AbortController()
    fetchPost(postId, controller.signal)
      .then((detail) => {
        if (controller.signal.aborted) return
        if (!detail.draft) {
          setPhase('missing')
          return
        }
        flow.reset({
          key: contentKey(detail.draft.title, detail.draft.doc, detail.draft.extras ?? blankExtras()),
          revision: detail.draft.revision,
        })
        adoptStatus(detail)
        setTitle(detail.draft.title)
        setDoc(detail.draft.doc)
        setExtras(detail.draft.extras ?? blankExtras())
        setPhase('ready')
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        if (isPostNotFound(reason) || (isApiError(reason) && reason.status === 403)) setPhase('missing')
        else {
          setLoadError(postErrorMessage(reason, '帖子加载失败，请稍后重试'))
          setPhase('error')
        }
      })
    return () => controller.abort()
  }, [editing, postId, loadNonce, flow])

  // 内容一变就重新计时：停下 1.5 秒后保存。
  useEffect(() => {
    if (phase !== 'ready') return
    const timer = setTimeout(() => {
      void flow.run()
    }, AUTOSAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [title, doc, extras, phase, flow])

  // 需要作者处理的状态（保存失败、版本冲突）：提示回到视野里并拿到焦点，按钮随之可及。
  const needsAttention = saveState === 'error' || saveState === 'conflict'
  const errorRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!needsAttention) return
    document.getElementById('admin-main')?.scrollTo({ top: 0 })
    errorRef.current?.focus()
  }, [needsAttention])

  // 刷新、关闭、跳到站外：还有没保存的内容、有文件在传、或停在冲突上时先问一句。
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (!flow.dirty() && !pending && !uploadingRef.current && saveState !== 'conflict') return
      event.preventDefault()
      // 部分浏览器要给 returnValue 赋值才会弹确认。
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [flow, saveState, pending])

  const changeTitle = (value: string) => {
    setTitle(value)
    if (titleError) setTitleError('')
  }

  /** 发布：先保存，再发布存下来的那一份。标题、正文、没传完的文件在本地先查一遍，说清楚差什么。 */
  const publish = async () => {
    if (action || pending) return
    const current = latest.current
    const problem = postPublishProblem(current.title, current.doc)
    if (problem) setPreview(false)
    if (problem === 'title') {
      setTitleError('发布前请填写标题')
      requestAnimationFrame(() => titleInputRef.current?.focus())
      return
    }
    if (problem === 'empty') {
      toast.error('正文还没有内容，写点内容再发布')
      requestAnimationFrame(() => editorRef.current?.focus())
      return
    }
    if (problem === 'uploading') {
      toast.error('还有图片或音视频没有上传完成，等它传完或删掉后再发布')
      return
    }
    if (
      postDocPlainText(current.doc).replace(/\s/g, '') === outlineTitles.join('') &&
      current.doc.content.every((node) => node.type === 'heading' || node.type === 'paragraph')
    ) {
      toast.error('请写下具体做法，正文不能只有提纲')
      setPreview(false)
      return
    }
    setAction('publish')
    try {
      await flow.run()
      const outcome = flow.lastOutcome
      if (outcome !== 'saved' && outcome !== 'none') {
        if (outcome === 'conflict') toast.error('最新内容没有保存：这篇帖子在别处被改过，请先重新加载')
        else if (outcome === 'deleted') toast.error('这篇帖子已经被删除，不能再发布')
        else toast.error('最新内容没有保存，请先重试保存')
        return
      }
      const target = flow.postId
      if (!target) return
      const detail = await publishPost(target, flow.currentRevision)
      flow.adopt(detail)
      adoptStatus(detail)
      if (mounted.current) {
        toast.success('案例已发布')
        window.location.hash = postHash(target)
      }
    } catch (reason) {
      if (isRevisionConflict(reason)) {
        setSaveState('conflict')
        return
      }
      toast.error(postErrorMessage(reason, '发布没有完成，请稍后重试'))
    } finally {
      if (mounted.current) setAction(null)
    }
  }

  /**
   * 下线与删除的确认弹窗点「确定」后走这里。成功才关弹窗；失败时弹窗留着，原因显示在里面，
   * 作者可以重试或取消。
   */
  const confirmed = async (which: 'unpublish' | 'delete') => {
    const target = flow.postId
    if (!target || action) return
    setActionError('')
    setAction(which)
    try {
      if (which === 'unpublish') {
        await flow.run()
        if (flow.lastOutcome === 'error' || flow.lastOutcome === 'conflict' || flow.lastOutcome === 'deleted') {
          setConfirm(null)
          return
        }
        const detail = await unpublishPost(target, flow.currentRevision)
        flow.adopt(detail)
        adoptStatus(detail)
        setConfirm(null)
        toast('已下线，其他同事看不到这篇帖子了')
      } else {
        await deletePost(target)
        flow.close()
        toast('已删除')
        window.location.hash = MINE_HASH
      }
    } catch (reason) {
      if (isPostNotFound(reason)) {
        // 帖子在别处已经没有了：这里也不能再编辑。
        flow.close()
        setDeleted(true)
        setPhase('missing')
        return
      }
      if (isRevisionConflict(reason)) {
        // 弹窗关掉，页面上换成冲突提示，作者先重新加载。
        setConfirm(null)
        setSaveState('conflict')
        return
      }
      setActionError(postErrorMessage(reason, '操作没有完成，请稍后重试'))
    } finally {
      if (mounted.current) setAction(null)
    }
  }

  /** 版本冲突后作者选择「重新加载」：丢掉这里没保存的修改，按服务端的那一份继续。 */
  const reloadAfterConflict = async () => {
    const target = flow.postId
    if (!target) return
    try {
      const detail = await fetchPost(target)
      if (!detail.draft) {
        flow.close()
        setDeleted(false)
        setPhase('missing')
        return
      }
      flow.reset({
        key: contentKey(detail.draft.title, detail.draft.doc, detail.draft.extras ?? blankExtras()),
        revision: detail.draft.revision,
      })
      adoptStatus(detail)
      setTitle(detail.draft.title)
      setDoc(detail.draft.doc)
      setExtras(detail.draft.extras ?? blankExtras())
      setSaveState('saved')
      setSavedAt(null)
    } catch (reason) {
      toast.error(postErrorMessage(reason, '重新加载没有成功，请稍后重试'))
    }
  }

  const request: PostConfirmRequest | null =
    confirm === 'delete'
      ? CONFIRM_DELETE(latest.current.title.trim() || '这篇帖子')
      : confirm === 'unpublish'
        ? CONFIRM_OFFLINE(latest.current.title.trim() || '这篇帖子')
        : null
  const conflict = saveState === 'conflict'
  // 新帖子还没在服务端建草稿时，返回落到全部帖子；建了以后就是自己的帖子。
  const home = id ? MINE_HASH : LIST_HASH

  const disabled = conflict || action !== null
  function outline() {
    setDoc({
      type: 'doc',
      content: outlineTitles.flatMap((text): PostDoc['content'] => [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text }] },
        { type: 'paragraph' },
      ]),
    })
  }
  const backLabel = id ? '返回我的创作' : '返回列表'
  const publishLabel = status === 'published' && (hasChanges || flow.dirty()) ? '发布修改' : '发布'
  const previewLabel = preview ? '继续编辑' : '预览'
  const saveMessage = pending
    ? '请完成附件或封面上传'
    : uploading
      ? '正在上传文件…'
      : id === null && saveState === 'saved'
        ? '内容会自动保存'
        : postSaveStateText(saveState, savedAt)

  const toolbar = (
    <div className="flex items-center gap-0 @min-[24rem]/community:gap-1 @min-[40rem]/community:gap-2">
      <div className="flex @min-[34rem]/community:w-32">
        <Button variant="ghost" asChild>
          <a href={home} aria-label={backLabel} title={backLabel}>
            <ArrowLeft data-icon="inline-start" />
            <span className="hidden @min-[34rem]/community:inline">{backLabel}</span>
          </a>
        </Button>
      </div>
      {phase === 'ready' && (
        <>
          <span role="status" className="hidden w-32 text-center text-xs text-muted-foreground tabular-nums @min-[54rem]/community:block">
            {saveMessage}
          </span>
          {/* 首次保存后才出现的菜单放在常用操作之前，发布始终贴齐右边界。 */}
          {id ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon" aria-label="更多操作" disabled={action !== null}>
                  <Ellipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-36">
                {status === 'published' && (
                  <DropdownMenuItem
                    disabled={disabled}
                    onSelect={() => {
                      setActionError('')
                      setConfirm('unpublish')
                    }}
                  >
                    <EyeOff />
                    下线
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  variant="destructive"
                  disabled={action !== null}
                  onSelect={() => {
                    setActionError('')
                    setConfirm('delete')
                  }}
                >
                  <Trash2 />
                  删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span aria-hidden="true" className="size-8" />
          )}
          <div className="grid grid-flow-col items-center gap-0 @min-[24rem]/community:gap-1 @min-[40rem]/community:gap-2 @min-[44rem]/community:auto-cols-[6.5rem]">
            <Button
              variant="ghost"
              aria-label="保存草稿"
              title="保存草稿"
              disabled={disabled || flow.busy}
              onClick={() => void flow.run()}
            >
              <Save data-icon="inline-start" />
              <span className="hidden @min-[44rem]/community:inline">保存草稿</span>
            </Button>
            <Button
              variant="outline"
              aria-label={previewLabel}
              title={previewLabel}
              disabled={disabled || pending || uploading}
              onClick={() => setPreview((v) => !v)}
            >
              {preview ? <PenLine data-icon="inline-start" /> : <BookOpen data-icon="inline-start" />}
              <span className="hidden @min-[44rem]/community:inline">{previewLabel}</span>
            </Button>
            <Button
              type="button"
              aria-label={publishLabel}
              title={publishLabel}
              disabled={disabled || uploading || pending}
              onClick={() => void publish()}
            >
              {action === 'publish' ? <Spinner data-icon="inline-start" /> : <Send data-icon="inline-start" />}
              <span className="hidden @min-[30rem]/community:inline">{publishLabel}</span>
            </Button>
          </div>
        </>
      )}
    </div>
  )
  return (
    <div className="mx-auto flex w-full min-w-0 flex-col gap-5">
      <h2 className="sr-only">{editing ? '编辑帖子' : '写帖子'}</h2>
      {toolbarHost ? createPortal(toolbar, toolbarHost) : toolbarHost === undefined && toolbar}
      <p role="status" className="sr-only">
        {phase === 'loading' ? '正在加载帖子' : action === 'publish' ? '正在发布' : ''}
      </p>

      {saveState === 'error' ? (
        <div ref={errorRef} tabIndex={-1} className="outline-none">
          <Alert variant="destructive">
            <TriangleAlert aria-hidden="true" />
            <AlertTitle>保存没有成功</AlertTitle>
            <AlertDescription>{saveError || '请检查网络后重试'}。在这之前写的内容还在这个页面里，没有丢失。</AlertDescription>
            <AlertAction>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={flow.busy}
                onClick={() => {
                  void flow.run()
                }}
              >
                重试
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {conflict ? (
        <div ref={errorRef} tabIndex={-1} className="outline-none">
          <Alert variant="warning">
            <TriangleAlert aria-hidden="true" />
            <AlertTitle>这篇帖子在别处被改过</AlertTitle>
            <AlertDescription>
              比如另一个浏览器标签页或另一台电脑。为了不覆盖那边的修改，这里新写的内容还没有保存。重新加载会丢掉这个页面里没保存的修改。
            </AlertDescription>
            <AlertAction>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void reloadAfterConflict()
                }}
              >
                重新加载
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {phase === 'loading' ? (
        <div aria-hidden="true" className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-10" />
            <Skeleton className="h-8 w-full" />
          </div>
          <Skeleton className="h-64 w-full" />
        </div>
      ) : null}

      {phase === 'missing' ? (
        <EmptyState
          icon={<BookOpen aria-hidden="true" />}
          title={deleted ? '这篇帖子已经被删除' : '帖子不存在，或者不是你写的'}
          desc={deleted ? '它可能在另一个页面里被删掉了，这个页面里的修改没有保存' : '只有作者本人才能编辑帖子'}
        />
      ) : null}

      {phase === 'error' ? (
        <div ref={errorRef} tabIndex={-1} className="outline-none">
          <Alert variant="destructive">
            <TriangleAlert aria-hidden="true" />
            <AlertTitle>帖子加载失败</AlertTitle>
            <AlertDescription>{loadError}</AlertDescription>
            <AlertAction>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setPhase('loading')
                  setLoadNonce((value) => value + 1)
                }}
              >
                重试
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {phase === 'ready' && (
        <div className={split}>
          <Frame dense spacing="default" className="@container/writing">
            <FramePanel>
              {preview && (
                <div className="practice-reveal">
                  <CaseArticle title={title} doc={doc} extras={extras} />
                </div>
              )}
              {/* 预览时保留编辑器和上传队列，避免重置撤销历史。 */}
              <section className={preview ? 'hidden' : column}>
                {extras.weekly && <p className="font-medium">{question || '本周话题'}</p>}
                <div className="grid min-w-0 items-start gap-3 @sm/writing:grid-cols-[minmax(0,1fr)_auto]">
                  <Field data-invalid={titleError ? true : undefined}>
                    <div className="flex items-center justify-between gap-2">
                      <FieldLabel htmlFor="post-title">案例标题</FieldLabel>
                      <span role="status" className="text-xs text-muted-foreground tabular-nums @min-[54rem]/community:hidden">
                        {saveMessage}
                      </span>
                    </div>
                    <Input
                      disabled={disabled}
                      ref={titleInputRef}
                      id="post-title"
                      type="text"
                      value={title}
                      maxLength={POST_TITLE_MAX}
                      autoComplete="off"
                      placeholder={editing ? '' : '这篇实践解决了什么问题'}
                      aria-invalid={titleError ? true : undefined}
                      aria-describedby={titleError ? 'post-title-error' : undefined}
                      onChange={(event) => changeTitle(event.target.value)}
                      onKeyDown={(event) => {
                        // 标题里不换行：回车直接进入正文。
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          editorRef.current?.focus()
                        }
                      }}
                    />
                    {titleError ? <FieldError id="post-title-error">{titleError}</FieldError> : null}
                  </Field>
                  <Field inert={disabled}>
                    <FieldLabel htmlFor="practice-topic">业务场景</FieldLabel>
                    <Category
                      id="practice-topic"
                      value={extras.topic}
                      onChange={(topic) => setExtras((old) => ({ ...old, topic }))}
                    />
                  </Field>
                </div>
                <Field>
                  <FieldLabel htmlFor="practice-summary">一句话摘要</FieldLabel>
                  <Input
                    id="practice-summary"
                    placeholder="选填，留空时自动摘取正文"
                    maxLength={140}
                    value={extras.summary}
                    disabled={disabled}
                    onChange={(e) => {
                      const summary = e.target.value
                      setExtras((old) => ({ ...old, summary }))
                    }}
                  />
                </Field>
                <div className="flex min-w-0 flex-col gap-2">
                  <PostEditor
                    emptyAction={
                      !postDocHasContent(doc) &&
                      !uploading && (
                        <Button variant="outline" size="sm" disabled={disabled} onClick={outline}>
                          插入写作提纲
                        </Button>
                      )
                    }
                    ref={editorRef}
                    value={doc}
                    onChange={setDoc}
                    onUploadingChange={(value) => {
                      uploadingRef.current = value
                      setUploading(value)
                    }}
                    disabled={disabled}
                  />
                </div>
              </section>
            </FramePanel>
          </Frame>
          <div className={preview ? 'hidden' : 'min-w-0'}>
            <PracticeUploads value={extras} set={setExtras} disabled={disabled} onPending={setPending} />
          </div>
          {preview && <Materials files={extras.attachments} />}
        </div>
      )}

      <PostConfirmDialog
        request={request}
        busy={action === 'unpublish' || action === 'delete'}
        error={actionError}
        onOpenChange={(open) => {
          if (!open) {
            setConfirm(null)
            setActionError('')
          }
        }}
        onConfirm={async () => {
          if (confirm) await confirmed(confirm)
        }}
        returnFocusTo={() => titleInputRef.current}
      />
    </div>
  )
}
