/**
 * 帖子阅读页。读者看到的是已发布的版本；无发布版时作者看到工作副本，并有作者才有的操作。
 * 地址 #best-practices/post/<id> 可以刷新、分享；别人看不到的帖子（草稿、已下线、不存在）在这里都是「不存在」。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, BookOpen, Copy, MessageCircle, Reply, Trash2, X, PenLine, Send, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { EmptyState } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Progress } from '@/components/ui/progress'
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group'
import { cn } from '@/lib/utils'
import { Cover, Portrait, Reactions, column, row, line, split, meta } from './PracticeElements'
import { deleteComment, fetchPost, type PostDetailView, comments, fetchPosts, type CommentPage, type PostView } from './postsApi'
import { Skeleton } from '@/components/ui/skeleton'
import { copyText } from '@/lib/clipboard'
import { PostConfirmDialog } from './PostConfirmDialog'
import { postHash, editPostHash, bestPracticesHash } from './bestPracticesRoute'
import { CaseArticle, Materials } from './CaseArticle'
import { formatPostTime, isApiError, isPostNotFound, postBadge, postErrorMessage } from './postFormat'

type LoadError = { message: string; missing: boolean }

export function PostDetail({
  id,
  source = 'list',
}: {
  id: string
  source?: 'list' | 'mine' | 'saved' | 'savedFiles' | 'materials'
}) {
  const backHash = bestPracticesHash({ view: source })
  const backText =
    source === 'materials'
      ? '返回实用资料'
      : source === 'saved' || source === 'savedFiles'
        ? '返回我的收藏'
        : source === 'mine'
          ? '返回我的创作'
          : '返回列表'
  const [post, setPost] = useState<PostDetailView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<LoadError | null>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const errorRef = useRef<HTMLDivElement>(null)
  const activeRequest = useRef<AbortController | null>(null)

  const load = useCallback(() => {
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    setLoading(true)
    fetchPost(id, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return
        setPost(next)
        setError(null)
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setError({
          message: postErrorMessage(reason, '请稍后重试'),
          missing: isPostNotFound(reason) || (isApiError(reason) && reason.status === 403),
        })
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
  }, [id])

  useEffect(() => {
    load()
    return () => activeRequest.current?.abort()
  }, [load])

  // 读屏与键盘用户：内容到了把焦点交给标题；出错时交给提示，重试按钮随之可及。
  useEffect(() => {
    if (post) titleRef.current?.focus({ preventScroll: true })
  }, [post?.id])
  useEffect(() => {
    if (error && !error.missing) {
      document.getElementById('admin-main')?.scrollTo({ top: 0 })
      errorRef.current?.focus()
    }
  }, [error])

  const copyLink = async () => {
    const copied = await copyText(window.location.href)
    if (copied) toast('链接已复制')
    else toast('复制没有成功，请从地址栏复制链接')
  }

  // 工作副本只在作者自己的接口返回里出现：有它就是作者。
  const mine = post !== null && post.draft !== null
  const badge = post ? postBadge(post.status, post.hasUnpublishedChanges) : null

  const back = (
    <Button type="button" variant="ghost" asChild>
      <a href={backHash}>
        <ArrowLeft data-icon="inline-start" />
        {backText}
      </a>
    </Button>
  )

  return (
    <div className={cn(column, 'mx-auto w-full max-w-[68rem]')}>
      {!post && <div>{back}</div>}
      <p role="status" className="sr-only">
        {loading ? '正在加载帖子' : error ? '帖子加载失败' : post ? '帖子已加载' : ''}
      </p>

      {!post && loading ? (
        <div aria-hidden="true" className="flex flex-col gap-3">
          <Skeleton className="h-7 w-3/5" />
          <Skeleton className="h-4 w-48" />
          <div className="flex flex-col gap-3 pt-4">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        </div>
      ) : null}

      {error ? (
        error.missing ? (
          <EmptyState
            icon={<BookOpen aria-hidden="true" />}
            title="帖子不存在或你没有权限查看"
            desc="它可能已被作者删除或下线，链接也可能不对"
            action={
              <Button asChild variant="outline">
                <a href={backHash}>{backText}</a>
              </Button>
            }
          />
        ) : (
          <div ref={errorRef} tabIndex={-1} className="outline-none">
            <Alert variant="destructive">
              <TriangleAlert aria-hidden="true" />
              <AlertTitle>帖子加载失败</AlertTitle>
              <AlertDescription>{error.message}</AlertDescription>
              <AlertAction>
                <Button type="button" variant="outline" size="sm" onClick={load} disabled={loading}>
                  重试
                </Button>
              </AlertAction>
            </Alert>
          </div>
        )
      ) : null}

      {post && (
        <div className={cn(split, 'practice-reveal')}>
          <div className={cn(column, '@max-[55rem]/community:contents')}>
            <div className="relative min-w-0">
              <ReadingProgress />
              <Frame dense spacing="default">
                <FrameHeader>
                  <div className={row}>
                    {back}
                    <div className={cn(line, 'ml-auto')}>
                      {post.status === 'published' && (
                        <Button
                          type="button"
                          variant="ghost"
                          aria-label="写评论"
                          onClick={() => document.getElementById('practice-comment')?.focus()}
                        >
                          <MessageCircle />
                          <span className="hidden @sm/community:inline">写评论</span>
                        </Button>
                      )}
                      {post.status === 'published' && (
                        <Button type="button" aria-label="复制链接" variant="outline" onClick={() => void copyLink()}>
                          <Copy />
                          <span className="hidden @sm/community:inline">复制链接</span>
                        </Button>
                      )}
                      {mine && (
                        <Button asChild>
                          <a href={editPostHash(post.id)}>
                            <PenLine data-icon="inline-start" />
                            {post.status === 'draft' ? '继续写' : '编辑'}
                          </a>
                        </Button>
                      )}
                    </div>
                  </div>
                </FrameHeader>
                <FramePanel>
                  <CaseArticle
                    title={post.title}
                    extras={post.extras}
                    doc={post.doc}
                    titleRef={titleRef}
                    byline={
                      <>
                        <div className={cn(line, 'min-w-0')}>
                          <Portrait name={post.author.displayName} avatarRef={post.author.avatarRef} size="sm" />
                          <span className="truncate text-sm font-medium text-foreground" title={post.author.displayName}>
                            {post.author.displayName || '同事'}
                          </span>
                        </div>
                        <time dateTime={post.publishedAt ?? post.updatedAt} className="tabular-nums">
                          {post.publishedAt ? '发布于 ' : '写于 '}
                          {formatPostTime(post.publishedAt ?? post.updatedAt)}
                        </time>
                        {mine && badge && <Badge variant={badge.variant}>{badge.label}</Badge>}
                      </>
                    }
                    notice={
                      mine &&
                      (post.status !== 'published' || post.hasUnpublishedChanges) && <p className={meta}>{ownerNotice(post)}</p>
                    }
                  />
                </FramePanel>
              </Frame>
            </div>
            {post.status === 'published' && (
              <Discussion post={post} onChange={(social) => setPost((old) => old && { ...old, social })} />
            )}
          </div>
          <aside
            className={cn(
              column,
              'empty:hidden @max-[55rem]/community:contents @min-[55rem]/community:sticky @min-[55rem]/community:top-4',
            )}
          >
            <Materials
              savedMediaIds={post.status === 'published' ? post.savedMediaIds : undefined}
              postId={post.id}
              files={post.extras?.attachments}
            />
            {post.status === 'published' && <Related post={post} />}
          </aside>
        </div>
      )}
    </div>
  )
}

/** 作者看自己的帖子时，说明现在读者能不能看到它。 */
export function ownerNotice(post: Pick<PostDetailView, 'status' | 'hasUnpublishedChanges'>): string {
  if (post.status === 'draft') return '这篇帖子还没有发布，只有你自己能看到'
  if (post.status === 'unpublished') return '这篇帖子已下线，其他同事看不到；在编辑页可以重新发布'
  if (post.hasUnpublishedChanges) return '有修改还没有发布：这里显示的和其他同事看到的一样，是上一次发布的版本'
  return '这篇帖子已发布，所有同事都能看到'
}

function Related({ post }: { post: PostView }) {
  const [items, setItems] = useState<PostView[]>([])
  useEffect(() => {
    const controller = new AbortController()
    fetchPosts({ scope: 'all', keyword: '', topic: post.extras?.topic, page: 1, pageSize: 4 }, controller.signal)
      .then((result) => setItems(result.items.filter((item) => item.id !== post.id).slice(0, 3)))
      .catch(() => setItems([]))
    return () => controller.abort()
  }, [post.id, post.extras?.topic])
  return items.length ? (
    <Frame dense spacing="default" className="@max-[55rem]/community:order-2">
      <FrameHeader>
        <div className="flex min-h-8 items-center">
          <FrameTitle className={line}>
            <BookOpen className="size-4" />
            相关阅读
          </FrameTitle>
        </div>
      </FrameHeader>
      <FramePanel className={column}>
        {items.map((item) => (
          <a className={cn(line, 'practice-feature hover:underline')} key={item.id} href={postHash(item.id)}>
            {item.extras?.cover != null && (
              <div className="w-20 shrink-0">
                <Cover value={item.extras.cover} />
              </div>
            )}
            <span className="practice-entry line-clamp-2">{item.title}</span>
          </a>
        ))}
      </FramePanel>
    </Frame>
  ) : null
}

function ReadingProgress() {
  const marker = useRef<HTMLDivElement>(null)
  const [percent, setPercent] = useState(0)
  useEffect(() => {
    const main = document.getElementById('admin-main')
    const article = marker.current?.parentElement
    if (!main || !article) return
    const update = () => {
      const offset = main.getBoundingClientRect().top - article.getBoundingClientRect().top
      const distance = article.offsetHeight - main.clientHeight
      setPercent(distance <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((offset / distance) * 100))))
    }
    const observer = new ResizeObserver(update)
    observer.observe(main)
    observer.observe(article)
    main.addEventListener('scroll', update, { passive: true })
    return () => {
      observer.disconnect()
      main.removeEventListener('scroll', update)
    }
  }, [])
  return (
    <div className="sticky top-0 z-10 h-0" ref={marker}>
      {percent > 0 && <Progress value={percent} aria-label="阅读进度" />}
    </div>
  )
}

function Discussion({ post, onChange }: { post: PostView; onChange: (social: NonNullable<PostView['social']>) => void }) {
  const { id } = post
  const [page, setPage] = useState<CommentPage>()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [target, setTarget] = useState<CommentPage['items'][number]>()
  const [deleting, setDeleting] = useState<number>()
  const [deleteError, setDeleteError] = useState('')
  const request = useRef<string>('')
  const load = useCallback(
    async (options: Parameters<typeof comments>[1]) => {
      setBusy(true)
      setError('')
      try {
        const next = await comments(id, options)
        if (options.signal?.aborted) return
        setPage((old) => (options.before && old ? { ...next, items: [...old.items, ...next.items] } : next))
        if (options.add) {
          setTarget(undefined)
          setText('')
          request.current = ''
        }
      } catch (e) {
        if (!options.signal?.aborted) setError(postErrorMessage(e, '评论加载失败，请重试'))
      } finally {
        if (!options.signal?.aborted) setBusy(false)
      }
    },
    [id],
  )
  useEffect(() => {
    const controller = new AbortController()
    void load({ signal: controller.signal })
    return () => controller.abort()
  }, [load])
  function send() {
    if (!text.trim() || busy) return
    // 内网 HTTP 也要能发评论，getRandomValues 不要求安全上下文。
    if (!request.current) {
      const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
      request.current = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
    }
    void load({ add: { body: text, requestId: request.current, replyTo: target?.id } })
  }
  return (
    <Frame dense spacing="default" className="@max-[55rem]/community:order-1" aria-label="案例评论">
      <FrameHeader>
        <div className={cn(row, 'min-h-8')}>
          <FrameTitle className={line}>
            <MessageCircle className="size-4" />
            评论<span className={meta}>{page?.total ?? post.social?.comments}</span>
          </FrameTitle>
          <Reactions post={post} full onChange={onChange} />
        </div>
      </FrameHeader>
      <FramePanel className={column}>
        {target && (
          <div className={row}>
            <span className={cn(meta, 'min-w-0 flex-1 truncate')}>
              回复 {target.name} · {target.body}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="取消回复"
              onClick={() => {
                setTarget(undefined)
                request.current = ''
              }}
            >
              <X />
            </Button>
          </div>
        )}
        <InputGroup>
          <InputGroupTextarea
            id="practice-comment"
            aria-label="评论内容"
            placeholder="分享你的做法，或向作者提问…"
            value={text}
            maxLength={800}
            disabled={busy}
            onChange={(e) => {
              request.current = ''
              setText(e.target.value)
            }}
          />
          <InputGroupAddon align="block-end" className="justify-between">
            <span className={cn(meta, 'tabular-nums')}>{text.length} / 800</span>
            <Button type="button" size="sm" onClick={send} disabled={busy || !text.trim()}>
              <Send data-icon="inline-start" />
              {target ? '发送回复' : '发表评论'}
            </Button>
          </InputGroupAddon>
        </InputGroup>
        {!page && busy && <Skeleton className="h-12 w-full" />}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
            <AlertAction>
              <Button variant="outline" onClick={() => (request.current ? send() : load({ before: page?.items.at(-1)?.id }))}>
                重试
              </Button>
            </AlertAction>
          </Alert>
        )}
        {page?.total === 0 && <p className={meta}>还没有评论，来聊聊你的经验吧。</p>}
        {page?.items.map((item) => (
          <article className="flex min-w-0 items-start gap-3 border-t pt-4" key={item.id}>
            <Portrait name={item.name} avatarRef={item.avatarRef} />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className={cn(line, 'justify-between')}>
                <span className="truncate font-medium">{item.name}</span>
                <time className={cn(meta, 'shrink-0 tabular-nums')} dateTime={new Date(item.createdAt).toISOString()}>
                  {formatPostTime(new Date(item.createdAt).toISOString())}
                </time>
              </div>
              {item.reply && (
                <p className={cn(meta, 'practice-entry line-clamp-2 border-l-2 pl-2')}>
                  {'deleted' in item.reply ? '原评论已删除' : item.reply.name + ' · ' + item.reply.body}
                </p>
              )}
              <p className="practice-entry whitespace-pre-wrap leading-6">{item.body}</p>
              <div className={cn(line, 'justify-end')}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setTarget(item)
                    request.current = ''
                    document.getElementById('practice-comment')?.focus()
                  }}
                >
                  <Reply />
                  回复
                </Button>
                {item.mine && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setDeleting(item.id)
                      setDeleteError('')
                    }}
                  >
                    <Trash2 />
                    删除
                  </Button>
                )}
              </div>
            </div>
          </article>
        ))}
        <PostConfirmDialog
          request={
            deleting
              ? {
                  tone: 'destructive',
                  icon: 'delete',
                  title: '删除这条评论？',
                  description: '评论内容将被移除，已有的回复会保留。',
                  confirm: '删除',
                }
              : null
          }
          busy={busy}
          error={deleteError}
          onOpenChange={(open) => {
            if (!open) setDeleting(undefined)
          }}
          returnFocusTo={() => document.getElementById('practice-comment')}
          onConfirm={async () => {
            if (!deleting || busy) return
            setBusy(true)
            try {
              await deleteComment(id, deleting)
              setDeleting(undefined)
              if (target?.id === deleting) {
                setTarget(undefined)
                request.current = ''
              }
              setPage(undefined)
              await load({})
            } catch (reason) {
              setBusy(false)
              setDeleteError(postErrorMessage(reason, '评论删除失败，请重试'))
            }
          }}
        />
        {page?.more && (
          <Button variant="outline" disabled={busy} onClick={() => load({ before: page.items.at(-1)?.id })}>
            更多评论
          </Button>
        )}
      </FramePanel>
    </Frame>
  )
}
