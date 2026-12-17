import { useCallback, useEffect, useRef, useState } from 'react'
import { HotTopicsList } from './HotTopicsList'
import { HotTopicsError, HotTopicsSkeleton } from './HotTopicsStates'
import { DEFAULT_HOT_TOPICS_PAGE_SIZE, fetchHotTopics, type HotTopicsPageSize, type HotTopicsResult } from './hotTopicsApi'
import { hotTopicsAnnouncement, hotTopicsErrorMessage } from './hotTopicsFormat'

/** 热点话题数据区域：请求状态留在区域内，翻页失败不清空上次成功结果。 */
export function HotTopicsPanel() {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<HotTopicsPageSize>(DEFAULT_HOT_TOPICS_PAGE_SIZE)
  const [list, setList] = useState<HotTopicsResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // 每次拿到数据换一次 key 让列表重新挂载；第一次到达不淡入，交给标签面板的揭示动效，避免连着淡两次。
  const [reveal, setReveal] = useState({ key: 0, animate: false })
  const activeRequest = useRef<AbortController | null>(null)
  const requestSerial = useRef(0)
  const errorRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  const load = useCallback(() => {
    const serial = ++requestSerial.current
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    setLoading(true)
    let correctingPage = false
    fetchHotTopics({ page, pageSize }, controller.signal)
      .then(result => {
        if (controller.signal.aborted || serial !== requestSerial.current) return
        const lastPage = Math.max(1, result.pageCount)
        if (page > lastPage) {
          correctingPage = true
          setPage(lastPage)
          return
        }
        setList(result)
        setError(null)
        setReveal(value => ({ key: value.key + 1, animate: value.key > 0 }))
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || serial !== requestSerial.current) return
        setError(hotTopicsErrorMessage(reason))
      })
      .finally(() => {
        if (!controller.signal.aborted && serial === requestSerial.current && !correctingPage) setLoading(false)
      })
  }, [page, pageSize])

  useEffect(() => {
    load()
    return () => activeRequest.current?.abort()
  }, [load])

  // 列表很长，翻页按钮在最底下；换页或改每页条数后回到顶部，并把焦点交给新内容的第一个日期标题，
  // 不让键盘焦点留在屏外的分页按钮上。key 为 0 是挂载、1 是第一次到达，都不动（首次进入交给壳层）。
  useEffect(() => {
    if (reveal.key > 1) {
      document.getElementById('admin-main')?.scrollTo({ top: 0 })
      const target = contentRef.current?.querySelector<HTMLElement>('h2') ?? contentRef.current
      target?.focus()
    }
  }, [reveal.key])

  // 出错提示在数据区上方：回到顶部并把焦点交给提示，重试按钮随之进入视野且保持可聚焦。
  useEffect(() => {
    if (error) {
      document.getElementById('admin-main')?.scrollTo({ top: 0 })
      errorRef.current?.focus()
    }
  }, [error])

  const changePageSize = (nextPageSize: HotTopicsPageSize) => {
    setPageSize(nextPageSize)
    setPage(1)
  }
  // 画面上还是旧页、等的是新页时，旧列表变淡表示正在更新；分页高亮跟随请求中的页。
  const refreshing = loading && (list?.page !== page || list?.pageSize !== pageSize)

  return <section aria-label="热点话题" className="flex min-w-0 flex-col gap-4">
    {/* 常驻的读屏播报：错误交给 Alert 自己播报，这里不重复；加载与到达都说清页码。 */}
    <p role="status" className="sr-only">{hotTopicsAnnouncement({ list, loading, error, page })}</p>
    {error ? <div ref={errorRef} tabIndex={-1} className="outline-none">
      <HotTopicsError message={error} onRetry={load} pending={loading} />
    </div> : null}
    <div ref={contentRef} tabIndex={-1} className="flex min-w-0 flex-col gap-4 outline-none">
      {!list && loading ? <HotTopicsSkeleton /> : null}
      {list ? <HotTopicsList
        result={list}
        page={page}
        pageSize={pageSize}
        loading={loading}
        refreshing={refreshing}
        reveal={reveal}
        onPageChange={setPage}
        onPageSizeChange={changePageSize}
      /> : null}
    </div>
  </section>
}