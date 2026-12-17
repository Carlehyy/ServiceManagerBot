/**
 * 员工目录登录（Cookie 缺失或失效时的自助入口）：发起后服务端长轮询等待浏览器完成 SSO，
 * 这里每 2 秒轮询一次状态；登录成功后通知调用方重跑查询。发送页与消息路由页共用。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { cancelDirectoryLogin, getDirectoryLogin, startDirectoryLogin, type DirectoryLoginState } from './pushApi'
import { Button } from '@/components/ui/button'

export function useDirectoryLogin(onDone: () => void) {
  const [login, setLogin] = useState<DirectoryLoginState | null>(null)
  // 回调走 ref：轮询只跟登录状态走，调用方的回调每次渲染都是新函数也不必重建定时器。
  const doneRef = useRef(onDone)
  useEffect(() => { doneRef.current = onDone }, [onDone])

  const begin = useCallback(async () => {
    try {
      const next = await startDirectoryLogin()
      setLogin(next)
      if (next.status === 'waiting') window.open(next.loginUrl, '_blank', 'noopener,noreferrer')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '发起登录失败')
    }
  }, [])

  const cancel = useCallback(async () => {
    try { setLogin(await cancelDirectoryLogin()) } catch { /* 取消失败时保持当前状态 */ }
  }, [])

  useEffect(() => {
    if (login?.status !== 'waiting') return
    const timer = setInterval(() => {
      void getDirectoryLogin().then(next => {
        setLogin(next)
        if (next.status === 'done') {
          toast.success('员工目录登录成功')
          doneRef.current()
        } else if (next.status === 'failed') {
          toast.error(next.error)
        }
      }).catch(() => { /* 轮询失败时保持等待 */ })
    }, 2000)
    return () => clearInterval(timer)
  }, [login?.status])

  return { login, begin, cancel }
}

/** 「登录员工目录」入口：等待中显示登录页链接与取消；失败时显示原因。 */
export function DirectoryLoginPanel({ login, onBegin, onCancel }: {
  login: DirectoryLoginState | null
  onBegin: () => void
  onCancel: () => void
}) {
  return <div className="flex flex-col items-start gap-2 text-foreground" aria-live="polite">
    {login?.status === 'waiting'
      ? <>
        <p className="text-xs leading-5">请在打开的页面完成登录；若没有自动打开，请访问 <a className="underline" href={login.loginUrl} target="_blank" rel="noopener noreferrer">登录页</a>。</p>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>取消登录</Button>
      </>
      : <>
        {login?.status === 'failed' && <p className="text-xs leading-5">{login.error}</p>}
        <Button type="button" variant="outline" size="sm" onClick={onBegin}>登录员工目录</Button>
      </>}
  </div>
}
