import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { ArrowLeft, MessageSquareText, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { dataGridFeatures, DataGrid, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { EmptyState } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import {
  CATEGORY_LABELS,
  DEFAULT_FEEDBACK_CATEGORY,
  DESCRIPTION_MAX,
  FEEDBACK_CATEGORIES,
  FEEDBACK_CHANGED_EVENT,
  FEEDBACK_PAGE_SIZE,
  MAX_FEEDBACK_IMAGES,
  MAX_IMAGE_MB,
  STATUS_LABELS,
  acceptImageFiles,
  canSubmitFeedback,
  clampFeedbackPage,
  descriptionLength,
  descriptionProblem,
  feedbackPageCount,
  fileToBase64,
  formatFeedbackTime,
  isFeedbackCategory,
  rejectionMessage,
  statusBadgeVariant,
  type FeedbackCategory,
  previewBackView,
  previewHelpText,
  previewThumbnailKey,
} from '@/lib/feedback'
import {
  deleteFeedback,
  feedbackErrorMessage,
  feedbackImageUrl,
  listMyFeedback,
  submitFeedback,
  type FeedbackView,
} from '@/lib/feedbackApi'

/** 弹窗的三个视图：写反馈、我的反馈列表、单张截图的放大预览。 */
type FeedbackDialogView = 'compose' | 'history' | 'preview'
/** 预览来源：已提交反馈的历史截图，或写反馈里尚未提交的草稿截图。 */
type FeedbackPreview = { kind: 'history'; item: FeedbackView; index: number } | { kind: 'draft'; index: number }

/** 待提交的截图：url 是本地预览地址（object URL），提交时再把文件读成 base64。 */
interface DraftImage {
  key: string
  file: File
  url: string
}

const EMPTY_HISTORY: FeedbackView[] = []
/** 这里的表格只承载分页控件，列定义按 HotTopicsList 的先例留一个最小主键列。 */
const HISTORY_COLUMNS: ColumnDef<DataGridFeatures, FeedbackView>[] = [{ accessorKey: 'id' }]
const HISTORY_GRID_I18N = {
  labels: {
    loading: '正在加载',
    empty: '暂无反馈',
    rowsPerPage: '每页条数',
    previousPage: '上一页',
    nextPage: '下一页',
    goToPage: (page: number) => `转到第 ${page} 页`,
    paginationEllipsis: '…',
  },
}

/** 释放本地预览地址；重复释放与已失效地址都不影响界面。 */
function releaseDrafts(list: readonly DraftImage[]) {
  for (const item of list) {
    try { URL.revokeObjectURL(item.url) } catch { /* 地址已经释放过 */ }
  }
}

/** 一次拖拽或粘贴是否带着文件（纯文本粘贴与拖拽文字不走截图管线）。 */
function carriesFiles(transfer: DataTransfer | null): boolean {
  return !!transfer && Array.from(transfer.types).includes('Files')
}

/** 从剪贴板或拖拽里取出所有文件；非 file 类型（文本、HTML）留给浏览器原生行为。 */
function filesOf(transfer: DataTransfer | null): File[] {
  if (!transfer) return []
  const files: File[] = []
  for (const item of Array.from(transfer.items)) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  return files
}

/** 截图缩略图：本地草稿用 object URL，已提交的反馈用取图接口（Cookie 鉴权）。 */
function Thumbnail({ src, label, previewKey, onOpen }: { src: string; label: string; previewKey?: string; onOpen?: () => void }) {
  if (!onOpen) {
    return <div role="img" aria-label={label} className="size-16 bg-muted bg-cover bg-center bg-no-repeat" style={{ backgroundImage: `url(${src})` }} />
  }
  return <Button
    type="button"
    variant="outline"
    size="icon-lg"
    aria-label={label}
    // 从预览返回时按这个键找回来源缩略图（列表在预览期间会卸载）。
    data-feedback-thumbnail={previewKey}
    className="bg-cover bg-center bg-no-repeat"
    style={{ backgroundImage: `url(${src})` }}
    onClick={onOpen}
  />
}

/** 我的反馈里的一条：分类与状态徽章、本地时间、原文（保留换行）与截图行。 */
function HistoryItem({ item, onDelete, onPreview }: {
  item: FeedbackView
  onDelete: (item: FeedbackView) => void
  onPreview: (item: FeedbackView, index: number) => void
}) {
  const previewKey = (index: number) => `${item.id}:${index}`
  return <li className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant="outline">{CATEGORY_LABELS[item.category]}</Badge>
      <Badge variant={statusBadgeVariant(item.status)}>{STATUS_LABELS[item.status]}</Badge>
      <time className="text-xs text-muted-foreground tabular-nums" dateTime={item.createdAt}>{formatFeedbackTime(item.createdAt)}</time>
      <Button type="button" variant="ghost" size="icon-xs" className="ml-auto" aria-label="删除这条反馈" data-feedback-delete onClick={() => onDelete(item)}>
        <Trash2 aria-hidden />
      </Button>
    </div>
    <p className="text-sm leading-6 whitespace-pre-wrap break-words">{item.description}</p>
    {item.images.length > 0 && <div className="flex flex-wrap gap-2">
      {item.images.map(image => <Thumbnail
        key={image.index}
        src={feedbackImageUrl(item.id, image.index)}
        label={`查看第 ${image.index + 1} 张截图`}
        previewKey={previewKey(image.index)}
        onOpen={() => onPreview(item, image.index)}
      />)}
    </div>}
  </li>
}

/**
 * 意见反馈弹窗（账户菜单打开，没有 DialogTrigger）：写反馈、看自己的历史、放大截图三个视图。
 * 截图可以粘贴或拖入正文；数量、类型与体积先在前端拦一遍，服务端仍会按文件头与字节数复核。
 * 关闭后草稿清空，打开时总是从「写反馈」开始。
 */
export function FeedbackDialog({ open, trigger, onClose }: {
  open: boolean
  /** 账户菜单的触发按钮；关闭后焦点交还给它（dialog-content 的兜底去处）。 */
  trigger?: HTMLButtonElement | null
  onClose: () => void
}) {
  const [view, setView] = useState<FeedbackDialogView>('compose')
  const [category, setCategory] = useState<FeedbackCategory>(DEFAULT_FEEDBACK_CATEGORY)
  const [description, setDescription] = useState('')
  const [descriptionError, setDescriptionError] = useState('')
  const [drafts, setDrafts] = useState<DraftImage[]>([])
  const [dragging, setDragging] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [history, setHistory] = useState<FeedbackView[] | null>(null)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [confirmDelete, setConfirmDelete] = useState<FeedbackView | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [preview, setPreview] = useState<FeedbackPreview | null>(null)
  const draftKey = useRef(0)
  const draftsRef = useRef<DraftImage[]>([])
  /** 提交请求是否还在途：关弹窗时据此忽略关闭，重开时也不提前把 submitting 置回 false。 */
  const submittingRef = useRef(false)
  const backButtonRef = useRef<HTMLButtonElement>(null)
  const historyPanelRef = useRef<HTMLDivElement>(null)
  const composePanelRef = useRef<HTMLDivElement>(null)
  const writeFeedbackRef = useRef<HTMLButtonElement>(null)
  /** 从预览返回时要聚焦的来源缩略图（`${id}:${index}`）；列表在预览期间卸载，回来后再查。 */
  const pendingThumbnailFocusRef = useRef<string | null>(null)
  /** 删除成功后要接住焦点的行号（列表刷新完成后落到同一位置的删除按钮）。 */
  const pendingDeleteFocusRef = useRef<number | null>(null)

  useEffect(() => { draftsRef.current = drafts }, [drafts])
  // 组件卸载（含退出登录）时释放还没提交的预览地址。
  useEffect(() => () => releaseDrafts(draftsRef.current), [])

  useEffect(() => {
    if (open) {
      setView('compose')
      setDescriptionError('')
      // 上一次提交还在途时保持禁用，等它的 finally 收尾，不在这里把 submitting 置 false。
      if (!submittingRef.current) setSubmitting(false)
      setConfirmDelete(null)
      setPreview(null)
      return
    }
    // 关闭后清掉草稿与列表缓存：下次打开从写反馈开始，不把上一次的内容带进来。
    releaseDrafts(draftsRef.current)
    draftsRef.current = []
    setDrafts([])
    setDescription('')
    setCategory(DEFAULT_FEEDBACK_CATEGORY)
    setHistory(null)
    setTotal(0)
    setPage(1)
    setListError('')
    setDragging(false)
    // 待处理的焦点归还只对本次会话有效，关掉后不留到下一次打开。
    pendingThumbnailFocusRef.current = null
    pendingDeleteFocusRef.current = null
  }, [open])

  // 我的反馈：切到列表、翻页、提交或删除后都重新拉一次；页码越界时收敛到最后一页。
  useEffect(() => {
    if (!open || view !== 'history') return
    const controller = new AbortController()
    let cancelled = false
    setListLoading(true)
    setListError('')
    listMyFeedback(page, FEEDBACK_PAGE_SIZE, controller.signal)
      .then(result => {
        if (cancelled) return
        const target = clampFeedbackPage(page, result.total, result.pageSize || FEEDBACK_PAGE_SIZE)
        if (target !== page) {
          setPage(target)
          return
        }
        setHistory(result.items)
        setTotal(result.total)
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) return
        // 刷新失败时列表没有变化，丢掉这次删除留下的焦点归还，免得下次刷新时突然跳走。
        pendingDeleteFocusRef.current = null
        setListError(feedbackErrorMessage(error, '反馈列表加载失败，请稍后重试'))
      })
      .finally(() => { if (!cancelled) setListLoading(false) })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [open, view, page, reloadKey])

  // 视图切换后的焦点：进预览时落在「返回」；回历史/写反馈时交还来源缩略图（列表重新挂载后按 data 属性找回）。
  useEffect(() => {
    if (view === 'preview') {
      backButtonRef.current?.focus()
      return
    }
    if (view !== 'history' && view !== 'compose') return
    const key = pendingThumbnailFocusRef.current
    if (!key) return
    pendingThumbnailFocusRef.current = null
    const panel = view === 'history' ? historyPanelRef.current : composePanelRef.current
    panel?.querySelector<HTMLElement>(`[data-feedback-thumbnail="${key}"]`)?.focus()
  }, [view])

  // 删除成功后列表会重挂：焦点落到同一位置的删除按钮上；列表已经空了就交给「写反馈」。
  useEffect(() => {
    if (view !== 'history' || !history) return
    const index = pendingDeleteFocusRef.current
    if (index === null) return
    pendingDeleteFocusRef.current = null
    if (history.length === 0) {
      writeFeedbackRef.current?.focus()
      return
    }
    const buttons = historyPanelRef.current?.querySelectorAll<HTMLElement>('[data-feedback-delete]')
    buttons?.[Math.min(index, history.length - 1)]?.focus()
  }, [history, view])

  /** 粘贴与拖拽共用同一条校验管线：收下的按顺序追加，拒掉的合并成一句提示。 */
  const addFiles = useCallback((files: File[]) => {
    if (files.length === 0) return
    const { accepted, rejected } = acceptImageFiles(files.map(file => ({ type: file.type, size: file.size, file })), drafts.length)
    if (rejected.length > 0) toast.warning(rejectionMessage(rejected))
    if (accepted.length === 0) return
    setDrafts(current => [...current, ...accepted.map(({ file }) => {
      draftKey.current += 1
      return { key: `feedback-draft-${draftKey.current}`, file, url: URL.createObjectURL(file) }
    })])
  }, [drafts.length])

  const removeDraft = (key: string) => {
    const target = drafts.find(item => item.key === key)
    if (target) releaseDrafts([target])
    setDrafts(current => current.filter(item => item.key !== key))
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = filesOf(event.clipboardData)
    // 没有文件就是普通文本粘贴，交给浏览器原样插入。
    if (files.length === 0) return
    event.preventDefault()
    addFiles(files)
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFiles(event.dataTransfer)) return
    event.preventDefault()
    setDragging(true)
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragging(false)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFiles(event.dataTransfer)) return
    event.preventDefault()
    setDragging(false)
    const files = Array.from(event.dataTransfer.files)
    addFiles(files.length > 0 ? files : filesOf(event.dataTransfer))
  }

  const submit = async () => {
    const problem = descriptionProblem(description)
    if (problem) {
      setDescriptionError(problem)
      return
    }
    if (!canSubmitFeedback({ description, busy: submitting })) return
    setSubmitting(true)
    submittingRef.current = true
    try {
      // 读文件失败是浏览器抛出的 DOMException：给一句中文结论，不把英文原名显示给用户。
      const images = await Promise.all(drafts.map(async draft => ({
        data: await fileToBase64(draft.file),
        mime: draft.file.type,
      }))).catch(() => null)
      if (!images) {
        toast.error('图片读取失败，请重试')
        return
      }
      await submitFeedback({ category, description: description.trim(), images })
      toast.success('反馈已提交')
      releaseDrafts(drafts)
      draftsRef.current = []
      setDrafts([])
      setDescription('')
      setDescriptionError('')
      setCategory(DEFAULT_FEEDBACK_CATEGORY)
      setPage(1)
      setView('history')
      setReloadKey(key => key + 1)
      window.dispatchEvent(new Event(FEEDBACK_CHANGED_EVENT))
    } catch (error) {
      toast.error(feedbackErrorMessage(error, '提交失败，请稍后重试'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const remove = async () => {
    if (!confirmDelete || deleting) return
    setDeleting(true)
    try {
      await deleteFeedback(confirmDelete.id)
      toast.success('反馈已删除')
      // 记下被删的行号：列表刷新后焦点落到同一位置的删除按钮（末尾被删则落到新的最后一行）。
      const index = history?.findIndex(item => item.id === confirmDelete.id) ?? -1
      pendingDeleteFocusRef.current = index >= 0 ? index : 0
      setConfirmDelete(null)
      setReloadKey(key => key + 1)
      window.dispatchEvent(new Event(FEEDBACK_CHANGED_EVENT))
    } catch (error) {
      toast.error(feedbackErrorMessage(error, '删除失败，请稍后重试'))
    } finally {
      setDeleting(false)
    }
  }

  const openPreview = (item: FeedbackView, index: number) => {
    setPreview({ kind: 'history', item, index })
    setView('preview')
  }

  const openDraftPreview = (index: number) => {
    setPreview({ kind: 'draft', index })
    setView('preview')
  }

  const backFromPreview = () => {
    // 列表在预览期间卸载，记下来源键，视图回去后由 effect 聚焦回去。
    if (preview) pendingThumbnailFocusRef.current = previewThumbnailKey(preview.kind, preview.kind === 'history' ? preview.item.id : null, preview.index)
    const target = preview ? previewBackView(preview.kind) : 'history'
    setPreview(null)
    setView(target)
  }

  // 分页只借用 data-grid 的分页控件：列表本身是弹窗里的轻量流水，不用表格。
  const pagination = useMemo(() => ({ pageIndex: page - 1, pageSize: FEEDBACK_PAGE_SIZE }), [page])
  const table = useTable({
    features: dataGridFeatures,
    data: history ?? EMPTY_HISTORY,
    columns: HISTORY_COLUMNS,
    getRowId: item => item.id,
    enableSorting: false,
    manualPagination: true,
    autoResetPageIndex: false,
    rowCount: total,
    state: { pagination },
    onPaginationChange: updater => {
      const next = typeof updater === 'function' ? updater(pagination) : updater
      if (next.pageIndex !== pagination.pageIndex) setPage(next.pageIndex + 1)
    },
  })

  const pages = feedbackPageCount(total, FEEDBACK_PAGE_SIZE)
  const title = view === 'compose' ? '意见反馈' : view === 'history' ? '我的反馈' : '截图预览'
  const descriptionText = view === 'compose'
    ? '遇到问题或有改进建议都可以在这里提出；描述里可以直接粘贴截图。'
    : view === 'history'
      ? '按提交时间倒序排列，最新的在前。'
      : previewHelpText(preview?.kind ?? 'history')

  return <>
    {/* 提交期间忽略关闭请求：请求还在途时关掉弹窗，重开就会看到错误的提交态。Esc 与遮罩都走这里。 */}
    <Dialog open={open} onOpenChange={nextOpen => { if (!nextOpen && !submittingRef.current) onClose() }}>
      {/* 拖拽热区覆盖整个对话框：文件落在标题、页脚或正文任何位置都按截图接收，不会被浏览器当成导航打开。 */}
      <DialogContent
        className="sm:max-w-lg"
        returnFocusTo={() => trigger ?? null}
        aria-busy={submitting || listLoading}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{descriptionText}</DialogDescription>
        </DialogHeader>

        {view === 'compose' && <div ref={composePanelRef} className="flex flex-col gap-4">
          {dragging && <p role="status" className="text-sm font-medium">松开以添加截图</p>}
          <FieldGroup className="gap-4">
            <Field>
              <FieldLabel htmlFor="feedback-category">反馈类型</FieldLabel>
              <Select value={category} onValueChange={value => setCategory(isFeedbackCategory(value) ? value : DEFAULT_FEEDBACK_CATEGORY)}>
                <SelectTrigger id="feedback-category" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent position="popper"><SelectGroup>
                  {FEEDBACK_CATEGORIES.map(value => <SelectItem key={value} value={value}>{CATEGORY_LABELS[value]}</SelectItem>)}
                </SelectGroup></SelectContent>
              </Select>
            </Field>
            <Field data-invalid={!!descriptionError || undefined}>
              <FieldLabel htmlFor="feedback-description">问题描述</FieldLabel>
              <Textarea
                id="feedback-description"
                className="min-h-32"
                value={description}
                placeholder="描述你遇到的问题或希望改进的地方，可以直接粘贴截图"
                aria-invalid={!!descriptionError || undefined}
                aria-describedby={descriptionError ? 'feedback-description-help feedback-description-error' : 'feedback-description-help'}
                onChange={event => {
                  setDescription(event.target.value)
                  if (descriptionError) setDescriptionError('')
                }}
                onBlur={() => setDescriptionError(description.trim() ? descriptionProblem(description) : '')}
                onPaste={onPaste}
              />
              {descriptionError ? <FieldError id="feedback-description-error">{descriptionError}</FieldError> : null}
              <FieldDescription id="feedback-description-help">
                <span className="tabular-nums">{descriptionLength(description)} / {DESCRIPTION_MAX}</span>，换行会保留
              </FieldDescription>
            </Field>
          </FieldGroup>

          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">截图</span>
              <span className="text-xs text-muted-foreground tabular-nums">{drafts.length}/{MAX_FEEDBACK_IMAGES}</span>
            </div>
            {drafts.length > 0 && <ul className="flex flex-wrap gap-2">
              {drafts.map((draft, index) => <li key={draft.key} className="relative">
                <Thumbnail src={draft.url} label={`查看第 ${index + 1} 张截图`} previewKey={`draft:${index}`} onOpen={() => openDraftPreview(index)} />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="absolute top-0 right-0"
                  aria-label={`移除第 ${index + 1} 张截图`}
                  onClick={() => removeDraft(draft.key)}
                >
                  <X aria-hidden />
                </Button>
              </li>)}
            </ul>}
            <FieldDescription>最多 {MAX_FEEDBACK_IMAGES} 张，单张 ≤{MAX_IMAGE_MB}MB，支持粘贴/拖拽</FieldDescription>
          </div>
        </div>}

        {view === 'history' && <div ref={historyPanelRef} className="flex min-w-0 flex-col gap-3">
          {listError ? <Alert variant="destructive">
            <AlertTitle>反馈列表加载失败</AlertTitle>
            <AlertDescription>{listError}</AlertDescription>
            <AlertAction><Button type="button" size="sm" variant="outline" onClick={() => setReloadKey(key => key + 1)}>重试</Button></AlertAction>
          </Alert> : null}

          {!history && listLoading ? <div role="status" aria-label="正在加载我的反馈" className="flex flex-col gap-2">
            {Array.from({ length: 3 }, (_, index) => <Skeleton key={index} className="h-16 w-full" />)}
          </div> : null}

          {history && history.length === 0 ? <EmptyState
            icon={<MessageSquareText />}
            title="还没有提交过反馈"
            desc="遇到问题或有改进建议时，可以在「写反馈」里告诉我们。"
            action={<Button ref={writeFeedbackRef} type="button" onClick={() => setView('compose')}>写反馈</Button>}
          /> : null}

          {history && history.length > 0 ? <ul className="flex flex-col divide-y divide-border" aria-busy={listLoading}>
            {history.map(item => <HistoryItem key={item.id} item={item} onDelete={setConfirmDelete} onPreview={openPreview} />)}
          </ul> : null}

          {total > 0 ? <nav aria-label="我的反馈分页" className="min-w-0">
            <DataGrid table={table} recordCount={total} isLoading={listLoading} i18n={HISTORY_GRID_I18N}>
              <DataGridPagination sizes={[FEEDBACK_PAGE_SIZE]} info={`第 ${page} / ${pages} 页，共 {count} 条`} />
            </DataGrid>
          </nav> : null}
        </div>}

        {view === 'preview' && preview && <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button ref={backButtonRef} type="button" variant="ghost" size="sm" onClick={backFromPreview}>
              <ArrowLeft data-icon="inline-start" aria-hidden />返回
            </Button>
            <Badge variant="outline">{preview.kind === 'history' ? CATEGORY_LABELS[preview.item.category] : '草稿'}</Badge>
            <span className="text-xs text-muted-foreground tabular-nums">{preview.index + 1} / {preview.kind === 'history' ? preview.item.images.length : drafts.length}</span>
          </div>
          <div
            role="img"
            aria-label={`第 ${preview.index + 1} 张截图`}
            className="min-h-[50vh] w-full bg-muted bg-contain bg-center bg-no-repeat"
            style={{ backgroundImage: `url(${preview.kind === 'history' ? feedbackImageUrl(preview.item.id, preview.index) : drafts[preview.index]?.url ?? ''})` }}
          />
        </div>}

        {view === 'compose' && <DialogFooter>
          <Button type="button" variant="ghost" className="sm:mr-auto" disabled={submitting} onClick={() => setView('history')}>我的反馈</Button>
          <Button type="button" variant="ghost" disabled={submitting} onClick={onClose}>取消</Button>
          <Button type="button" disabled={!canSubmitFeedback({ description, busy: submitting })} onClick={() => void submit()}>
            {submitting && <Spinner data-icon="inline-start" />}提交
          </Button>
        </DialogFooter>}

        {view === 'history' && <DialogFooter>
          <Button type="button" variant="ghost" className="sm:mr-auto" onClick={onClose}>关闭</Button>
          <Button type="button" onClick={() => setView('compose')}>写反馈</Button>
        </DialogFooter>}

        {view === 'preview' && <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>关闭</Button>
        </DialogFooter>}
      </DialogContent>
    </Dialog>

    {/* 删除确认叠在弹窗之上：不可逆操作用 AlertDialog，进行中不可关闭。 */}
    <AlertDialog open={confirmDelete !== null} onOpenChange={nextOpen => { if (!nextOpen && !deleting) setConfirmDelete(null) }}>
      {confirmDelete && <AlertDialogContent size="sm" aria-busy={deleting}>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 aria-hidden /></AlertDialogMedia>
          <AlertDialogTitle>删除这条反馈？</AlertDialogTitle>
          <AlertDialogDescription>删除后无法恢复，截图也会一并删除。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost" disabled={deleting}>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={deleting} onClick={event => { event.preventDefault(); void remove() }}>
            {deleting ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" aria-hidden />}
            删除
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>}
    </AlertDialog>
  </>
}
