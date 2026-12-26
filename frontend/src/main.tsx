import React, { Suspense, lazy, useEffect } from 'react'
import ReactDOM from 'react-dom/client'
import './lib/auth' // 抽取 URL 中的 ?t=<token>(必须先于其他 import 触发副作用)
import App from './App'
import { scheduleDeferredFonts } from './lib/deferredFonts'
import { isMobileAnswerView } from './lib/mobileAnswerView'
import { markStandalone } from './lib/wsLeader'
import './index.css'

// 独立视图按需加载其中的 Markdown/Prism 依赖，避免完整应用的入口预加载代码块渲染器。
const InterviewOverlay = lazy(() => import('./components/InterviewOverlay'))
const MobileAnswerView = lazy(() => import('./components/MobileAnswerView'))

function DeferredGlobalFonts() {
  useEffect(() => scheduleDeferredFonts(), [])
  return null
}

const isOverlayView = new URLSearchParams(window.location.search).get('overlay') === '1'
// 手机答题视图：跳过完整 App 启动（含 /api/config），只挂载答题面板
const isAnswerView = !isOverlayView && isMobileAnswerView(window.location.search)

// Overlay 窗口跳过 BroadcastChannel leader 选举，独立持有 WS。
// 见 lib/wsLeader.ts:markStandalone 注释。必须在 useInterviewWS 触发 init 之前。
if (isOverlayView) markStandalone()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Suspense fallback={null}>
      {isOverlayView ? <InterviewOverlay /> : isAnswerView ? <MobileAnswerView /> : <App />}
      <DeferredGlobalFonts />
    </Suspense>
  </React.StrictMode>,
)
