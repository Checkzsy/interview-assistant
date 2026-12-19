import { useEffect, useRef } from 'react'
import { useInterviewStore } from '@/stores/configStore'
import { isStaleSttLegacyMessage } from '@/stores/slices/sttSlice'
import { useKbStore } from '@/stores/kbStore'
import { buildWsUrl } from '@/lib/backendUrl'
import { subscribeLeader } from '@/lib/wsLeader'

// 指数退避重连步长（ms）。最后一档是稳态，不再翻倍。
const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000]
// 客户端 ping 间隔（与服务端 25s 心跳错开，避免对撞）。
const CLIENT_PING_INTERVAL_MS = 25000
// pong 超时阈值：若超过该时长没收到任何服务端帧（pong/ping/普通广播），视为僵尸。
const PONG_TIMEOUT_MS = 60000
// 累计 ack 的节流窗口（ms）：合并高频事件，避免每个广播帧都上行一条 ack。
const ACK_THROTTLE_MS = 50

interface WsMsg {
  type: string
  scope?: string
  [k: string]: unknown
}

export function useInterviewWS(active = true) {
  const wsRef = useRef<WebSocket | null>(null)
  const reconnectTimer = useRef<number | null>(null)
  const reconnectAttempts = useRef(0)
  const shouldReconnect = useRef(true)
  const lastServerPongAt = useRef(0)
  // 协议 v2：已应用到 store 的最大传输序号 event_seq；重连时作为 last_seq 带回服务端。
  const lastAppliedSeq = useRef(0)
  // 已上行 ack 的最大传输序号，避免重复 ack。
  const ackedSeq = useRef(0)
  const ackTimer = useRef<number | null>(null)

  const scheduleReconnect = () => {
    if (!shouldReconnect.current) return
    if (reconnectTimer.current) clearTimeout(reconnectTimer.current)
    const idx = Math.min(reconnectAttempts.current, RECONNECT_BACKOFF_MS.length - 1)
    const delay = RECONNECT_BACKOFF_MS[idx]
    reconnectAttempts.current += 1
    reconnectTimer.current = window.setTimeout(connect, delay)
  }

  const flushAck = (ws: WebSocket) => {
    ackTimer.current = null
    const seq = lastAppliedSeq.current
    if (seq <= ackedSeq.current) return
    if (ws.readyState !== WebSocket.OPEN) return
    ackedSeq.current = seq
    try {
      ws.send(JSON.stringify({ type: 'ack', seq }))
    } catch (err) {
      console.warn('[ws] send ack failed', err)
    }
  }

  const scheduleAck = (ws: WebSocket) => {
    if (ackTimer.current) return
    ackTimer.current = window.setTimeout(() => flushAck(ws), ACK_THROTTLE_MS)
  }

  const buildProtocolUrl = () => {
    const base = buildWsUrl('/ws')
    const sep = base.includes('?') ? '&' : '?'
    const params = ['protocol=2']
    if (lastAppliedSeq.current > 0) params.push(`last_seq=${lastAppliedSeq.current}`)
    return `${base}${sep}${params.join('&')}`
  }

  const connect = () => {
    if (
      wsRef.current?.readyState === WebSocket.OPEN
      || wsRef.current?.readyState === WebSocket.CONNECTING
    ) return
    let ws: WebSocket
    try {
      ws = new WebSocket(buildProtocolUrl())
    } catch (err) {
      console.warn('[ws] failed to construct WebSocket', err)
      scheduleReconnect()
      return
    }
    wsRef.current = ws
    lastServerPongAt.current = Date.now()

    ws.onopen = () => {
      if (wsRef.current !== ws) return
      reconnectAttempts.current = 0
      useInterviewStore.getState().setWsConnected(true)
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current)
        reconnectTimer.current = null
      }
    }
    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return
      lastServerPongAt.current = Date.now()
      let data: WsMsg
      try {
        data = JSON.parse(event.data)
      } catch (err) {
        console.warn('[ws] JSON parse failed', err, typeof event.data === 'string' ? event.data.slice(0, 120) : event.data)
        return
      }
      if (!data || typeof data !== 'object') return
      // 服务端 ping → 主动回 pong 维持心跳
      if (data.type === 'ping') {
        try {
          ws.send(JSON.stringify({ type: 'pong' }))
        } catch (err) {
          console.warn('[ws] send pong failed', err)
        }
        return
      }
      if (data.type === 'pong') return
      // 传输层序号独立于业务字段：event_seq 用于去重/乱序/ack；消息自带的 seq
      // 是业务值（如翻译的转录行号），不参与排序。
      const seq = typeof data.event_seq === 'number' ? data.event_seq : null
      if (seq === null) {
        handleMessage(data)
        return
      }
      // resync 携带的是完整快照，先应用再看 seq。
      if (data.type === 'resync') {
        if (seq < lastAppliedSeq.current) {
          // 服务端重启后全局序号归零：快照是权威状态，序号必须跟着回退，
          // 否则后续 seq 更小的新事件会被当成重复帧丢弃，ack 也永远卡在旧值。
          lastAppliedSeq.current = seq
          if (ackedSeq.current > seq) ackedSeq.current = seq
        } else if (seq > lastAppliedSeq.current) {
          lastAppliedSeq.current = seq
        }
        handleMessage(data)
        scheduleAck(ws)
        return
      }
      // hello_ack 只告知服务端当前 seq，不能当作已应用：重连时后面的重放还没有到。
      if (data.type === 'hello_ack') return
      // 旧帧/重复帧：已应用过或乱序到达，丢弃。
      if (seq <= lastAppliedSeq.current) return
      // 序号空洞：主动断开，onclose 会带 last_seq 重连，由服务端重放补齐。
      if (lastAppliedSeq.current > 0 && seq > lastAppliedSeq.current + 1) {
        console.warn('[ws] seq gap detected; reconnecting for replay', lastAppliedSeq.current, seq)
        try { ws.close() } catch (err) { console.warn('[ws] close after seq gap failed', err) }
        return
      }
      lastAppliedSeq.current = seq
      handleMessage(data)
      scheduleAck(ws)
    }
    ws.onclose = (ev) => {
      if (wsRef.current !== ws) return
      wsRef.current = null
      if (ackTimer.current) {
        clearTimeout(ackTimer.current)
        ackTimer.current = null
      }
      useInterviewStore.getState().setWsConnected(false)
      if (!shouldReconnect.current) return
      if (ev && ev.code === 1008) {
        // policy violation (鉴权失败)，重试也无效，停止
        console.warn('[ws] closed by server with policy violation; stop reconnecting')
        shouldReconnect.current = false
        return
      }
      scheduleReconnect()
    }
    ws.onerror = (ev) => {
      console.warn('[ws] error event', ev)
      try { ws.close() } catch (err) { console.warn('[ws] close after error failed', err) }
    }
  }

  const handleMessage = (msg: WsMsg) => {
    const s = useInterviewStore.getState()
    // 笔试预检产生的 answer_* 事件只服务预检面板，不进主界面状态
    if (msg.type.startsWith('answer_') && (msg as { exam_preflight_id?: string }).exam_preflight_id) return
    switch (msg.type) {
      case 'init':
      case 'resync': {
        // resync 的 snapshot 与 init 同构，复用同一套状态重建逻辑。
        const snapshot: WsMsg = msg.type === 'resync'
          ? ((msg.snapshot as WsMsg | undefined) ?? { type: 'init' })
          : msg
        s.setInitData(snapshot as Parameters<typeof s.setInitData>[0])
        if (typeof snapshot.transcription_partial === 'string') {
          s.setTranscriptionPartial(snapshot.transcription_partial)
        }
        if (snapshot.stt_preparation) {
          s.applySttPreparation(
            snapshot.stt_preparation as Parameters<typeof s.applySttPreparation>[0],
            snapshot.stt_config_version as string | undefined,
          )
        } else if (snapshot.stt_config_version) {
          s.setSttConfigVersion(snapshot.stt_config_version as string)
        }
        break
      }
      case 'stt_preparation':
        // The snapshot root revision is authoritative and the store rejects
        // anything older, so a late frame can never move the UI backwards. The
        // version is applied together with the snapshot it belongs to, so a
        // dropped snapshot cannot leave a mismatched saved identity behind.
        if (msg.preparation) {
          s.applySttPreparation(
            msg.preparation as Parameters<typeof s.applySttPreparation>[0],
            msg.config_version as string | undefined,
          )
        }
        break
      case 'recording':
        s.setRecording(msg.value as boolean)
        break
      case 'paused':
        s.setPaused(msg.value as boolean)
        break
      case 'audio_level':
        s.setAudioLevel(msg.value as number)
        break
      case 'transcribing':
        s.setTranscribing(msg.value as boolean)
        break
      case 'transcription':
        s.addTranscription(msg.text as string)
        s.setTranscriptionPartial(null)
        break
      case 'transcription_partial':
        // 豆包流式部分结果：说话中实时上屏，段结束后由 transcription 清空。
        s.setTranscriptionPartial(msg.text as string | null)
        break
      case 'transcription_translated':
        // 契约：seq 需与后端 transcription 消息对齐；当前 transcription 消息不带 seq，
        // translations 只按序匹配最后一条预期。
        s.setTranslation(msg.seq as number, msg.text as string)
        break
      case 'transcription_translate_error':
        s.markTranslationError(msg.seq as number)
        break
      case 'candidate_transcription':
        s.addCandidateTranscription(msg.text as string, {
          segmentId: msg.segment_id as string | undefined,
          isFinal: msg.is_final as boolean | undefined,
        })
        break
      case 'session_cleared':
        s.clearSession()
        break
      case 'answer_start':
          s.startAnswer(msg.id as string, msg.question as string, {
          source: msg.source as string,
          modelName: msg.model_name as string,
        })
        break
      case 'answer_think_chunk':
          s.appendThinkChunk(msg.id as string, msg.chunk as string)
        break
      case 'answer_chunk':
          s.appendAnswerChunk(msg.id as string, msg.chunk as string)
        break
      case 'answer_done':
          s.finalizeAnswer(
          msg.id as string,
          msg.question as string,
          msg.answer as string,
          msg.think as string,
          msg.model_name as string,
          msg.first_token_ms as number | undefined,
          msg.total_ms as number | undefined,
        )
        break
      case 'answer_cancelled':
          s.cancelAnswer(msg.id as string)
        break
      case 'answer_error':
          {
          const message = (msg.message as string) || '答案处理失败'
          const prefix = msg.stage === 'persistence' ? '答案保存失败' : '答案生成失败'
          s.errorAnswer(msg.id as string, message)
          s.pushToast(message.startsWith(prefix) ? message : `${prefix}: ${message}`, 'error')
        }
        break
      case 'vision_verify':
        {
          const verdict = msg.verdict as Parameters<typeof s.setVisionVerify>[1]
          const reason = String(msg.reason || '').trim()
          const reasonHint = reason ? `：${reason.slice(0, 80)}` : ''
          if (verdict === 'FAIL') {
            s.pushToast(`截图自检不一致，请人工复核${reasonHint}`, 'warn', 6000)
          }
          s.setVisionVerify(
            msg.id as string,
            verdict,
            reason,
          )
        }
        break
      case 'stt_status':
        if (isStaleSttLegacyMessage(s, msg)) break
        s.setSttStatus((msg.loaded as boolean) ?? false, (msg.loading as boolean) ?? false, msg.provider as string | undefined)
        break
      case 'mic_device_lost':
        s.pushToast('麦克风已断开或失联，正在尝试自动恢复', 'warn', 5000)
        break
      case 'mic_device_recovered':
        s.pushToast('麦克风已自动恢复，录音继续', 'success', 4000)
        break
      case 'mic_device_failed':
        s.pushToast('麦克风自动恢复失败，请检查设备连接后重新选择设备', 'error', 8000)
        break
      case 'candidate_asr_status':
        if (isStaleSttLegacyMessage(s, msg)) break
        s.setCandidateSttStatus(
          (msg.loaded as boolean) ?? false,
          (msg.loading as boolean) ?? false,
          msg.provider as string | undefined,
        )
        if (msg.error) {
          s.pushToast(`会议软件可能独占麦克风，候选人口述记录已关闭，不影响面试录音: ${msg.error as string}`, 'warn')
        }
        break
      case 'model_health':
        s.setModelHealth(
          msg.index as number,
          msg.status as Parameters<typeof s.setModelHealth>[1],
          msg.detail as string | undefined,
          msg.latency_ms as number | undefined,
          msg.model_fingerprint as string | undefined,
        )
        break
      case 'token_update':
        s.setTokenUsage({
          prompt: msg.prompt as number,
          completion: msg.completion as number,
          total: msg.total as number,
          byModel: (msg.by_model as Record<string, { prompt: number; completion: number }>) ?? {},
        })
        break
      case 'model_fallback':
        s.setFallbackToast({ from: msg.from as string, to: msg.to as string, reason: msg.reason as string })
        break
      case 'stt_fallback':
        s.setFallbackToast({
          from: `STT:${msg.from as string}`,
          to: `STT:${msg.to as string}`,
          reason: msg.reason as string,
        })
        break
      case 'candidate_stt_fallback':
        s.pushToast(`候选人麦克风 ASR 已降级到 ${msg.to as string}`, 'warn')
        break
      case 'resume_opt_start':
        s.resetResumeOpt(typeof msg.job_id === 'string' ? msg.job_id : null)
        s.setResumeOptLoading(true)
        break
      case 'resume_opt_chunk':
        s.appendResumeOptChunk(msg.chunk as string, typeof msg.job_id === 'string' ? msg.job_id : null)
        break
      case 'resume_opt_done':
        s.setResumeOptResult(msg.text as string, typeof msg.job_id === 'string' ? msg.job_id : null)
        break
      case 'error':
        s.setLastWSError((msg.message as string) || '未知错误')
        setTimeout(() => useInterviewStore.getState().setLastWSError(null), 5000)
        break
      case 'gesture_rect': {
        const message = (msg.message as string) || ''
        if (message) {
          useInterviewStore.getState().pushToast(message, msg.ok ? 'success' : 'error')
        }
        break
      }
      case 'kb_hits':
        useKbStore.getState().appendHits({
          qa_id: msg.qa_id as string,
          latency_ms: (msg.latency_ms as number) ?? 0,
          degraded: !!msg.degraded,
          hit_count: (msg.hit_count as number) ?? (Array.isArray(msg.hits) ? (msg.hits as unknown[]).length : 0),
          hits: Array.isArray(msg.hits) ? (msg.hits as Parameters<ReturnType<typeof useKbStore.getState>['appendHits']>[0]['hits']) : [],
        })
        break
    }
  }

  useEffect(() => {
    let unsubscribe: (() => void) | null = null
    let pingTimer: ReturnType<typeof setInterval> | null = null

    const teardown = () => {
      shouldReconnect.current = false
      reconnectAttempts.current = 0
      if (ackTimer.current) {
        clearTimeout(ackTimer.current)
        ackTimer.current = null
      }
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current)
        reconnectTimer.current = null
      }
      if (wsRef.current) {
        try { wsRef.current.close() } catch (err) { console.warn('[ws] teardown close failed', err) }
        wsRef.current = null
      }
      useInterviewStore.getState().setWsConnected(false)
      useInterviewStore.getState().setWsIsLeader(false)
    }

    if (!active) {
      teardown()
      return teardown
    }

    unsubscribe = subscribeLeader((isLeader) => {
      useInterviewStore.getState().setWsIsLeader(isLeader)
      if (isLeader) {
        shouldReconnect.current = true
        reconnectAttempts.current = 0
        connect()
      } else {
        teardown()
      }
    })

    pingTimer = setInterval(() => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      // watchdog：长时间没收到任何服务端帧，认定连接已僵尸，主动重连。
      if (Date.now() - lastServerPongAt.current > PONG_TIMEOUT_MS) {
        console.warn('[ws] pong watchdog timeout, reconnecting')
        try { ws.close() } catch (err) { console.warn('[ws] watchdog close failed', err) }
        return
      }
      try {
        ws.send(JSON.stringify({ type: 'ping' }))
      } catch (err) {
        console.warn('[ws] client ping send failed', err)
      }
    }, CLIENT_PING_INTERVAL_MS)

    return () => {
      unsubscribe?.()
      if (pingTimer) clearInterval(pingTimer)
      teardown()
    }
    // 除 active 外，内部依赖都通过 ref/store getState 访问，不需要因 store 变化重建连接。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])
}
