/**
 * 帖子阅读页。读者看到的是已发布的版本；作者打开自己的帖子时看到的是工作副本，并有作者才有的操作。
 * 地址 #best-practices/post/<id> 可以刷新、分享；别人看不到的帖子（草稿、已下线、不存在）在这里都是「不存在」。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, BookOpen, Copy, PenLine, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { EmptyState } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { copyText } from '@/lib/clipboard'
import { editPostHash, LIST_HASH } from './bestPracticesRoute'
import { PostBody } from './PostBody'
import { formatPostTime, isApiError, isPostNotFound, postBadge, postErrorMessage } from './postFormat'
import { fetchPost, type PostDetailView } from './postsApi'

type LoadError = { message: string, missing: boolean }

export function PostDetail({ id }: { id: string }) {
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
      .then(next => {
        if (controller.signal.aborted) return
        setPost(next)
        setError(null)
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setError({ message: postErrorMessage(reason, '请稍后重试'), missing: isPostNotFound(reason) || (isApiError(reason) && reason.status === 403) })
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
    if (post) titleRef.current?.focus()
  }, [post])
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

  return <div className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-3">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Button type="button" variant="ghost" size="sm" asChild><a href={LIST_HASH}><ArrowLeft data-icon="inline-start" aria-hidden="true" />返回列表</a></Button>
      {post ? <div className="flex min-w-0 flex-wrap items-center gap-2 lg:ml-auto">
        {post.status === 'published' ? <Button type="button" variant="outline" onClick={() => { void copyLink() }}>
          <Copy data-icon="inline-start" aria-hidden="true" />复制链接
        </Button> : null}
        {mine ? <Button asChild><a href={editPostHash(post.id)}><PenLine data-icon="inline-start" aria-hidden="true" />{post.status === 'draft' ? '继续写' : '编辑'}</a></Button> : null}
      </div> : null}
    </div>
    <p role="status" className="sr-only">{loading ? '正在加载帖子' : error ? '帖子加载失败' : post ? '帖子已加载' : ''}</p>

    {!post && loading ? <div aria-hidden="true" className="flex flex-col gap-3">
      <Skeleton className="h-7 w-3/5" />
      <Skeleton className="h-4 w-48" />
      <div className="flex flex-col gap-3 pt-4">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div> : null}

    {error ? (error.missing
      ? <EmptyState
        icon={<BookOpen aria-hidden="true" />}
        title="帖子不存在或你没有权限查看"
        desc="它可能已被作者删除或下线，链接也可能不对"
        action={<Button asChild variant="outline"><a href={LIST_HASH}>返回列表</a></Button>}
      />
      : <div ref={errorRef} tabIndex={-1} className="outline-none">
        <Alert variant="destructive">
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>帖子加载失败</AlertTitle>
          <AlertDescription>{error.message}</AlertDescription>
          <AlertAction>
            <Button type="button" variant="outline" size="sm" onClick={load} disabled={loading}>重试</Button>
          </AlertAction>
        </Alert>
      </div>) : null}

    {post ? <article aria-labelledby="post-title">
      <Card>
        <CardHeader className="gap-2">
          <h2 id="post-title" ref={titleRef} tabIndex={-1} className="min-w-0 text-2xl font-semibold tracking-tight [overflow-wrap:anywhere] outline-none">
            {post.title}
          </h2>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {mine && badge ? <Badge variant={badge.variant}><span className="max-w-full truncate">{badge.label}</span></Badge> : null}
            <span className="min-w-0 [overflow-wrap:anywhere]">{post.author.displayName || '同事'}</span>
            {post.publishedAt ? <time dateTime={post.publishedAt} className="tabular-nums">发布于 {formatPostTime(post.publishedAt)}</time>
              : <time dateTime={post.updatedAt} className="tabular-nums">写于 {formatPostTime(post.updatedAt)}</time>}
          </div>
          {mine ? <p className="text-xs text-muted-foreground">{ownerNotice(post)}</p> : null}
        </CardHeader>
        <CardContent>
          <PostBody doc={post.doc} />
        </CardContent>
      </Card>
    </article> : null}
  </div>
}

/** 作者看自己的帖子时，说明现在读者能不能看到它。 */
export function ownerNotice(post: Pick<PostDetailView, 'status' | 'hasUnpublishedChanges'>): string {
  if (post.status === 'draft') return '这篇帖子还没有发布，只有你自己能看到'
  if (post.status === 'unpublished') return '这篇帖子已下线，其他同事看不到；在编辑页可以重新发布'
  if (post.hasUnpublishedChanges) return '有修改还没有发布：这里显示的和其他同事看到的一样，是上一次发布的版本'
  return '这篇帖子已发布，所有同事都能看到'
}
