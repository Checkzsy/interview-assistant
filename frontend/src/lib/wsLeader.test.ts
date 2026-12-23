import { afterEach, describe, expect, it, vi } from 'vitest'

type BcMessage = { type: 'announce' | 'heartbeat' | 'leaving' | 'takeover'; id: string }

class FakeChannel {
  static instances: FakeChannel[] = []
  postMessage = vi.fn()
  close = vi.fn()
  onmessage: ((event: MessageEvent<BcMessage>) => void) | null = null

  constructor(public name: string) {
    FakeChannel.instances.push(this)
  }

  receive(data: BcMessage) {
    this.onmessage?.({ data } as MessageEvent<BcMessage>)
  }
}

function installFakeChannel(): FakeChannel[] {
  FakeChannel.instances = []
  vi.stubGlobal('BroadcastChannel', FakeChannel as unknown as typeof BroadcastChannel)
  return FakeChannel.instances
}

// 通过动态 import 重新加载模块，让每个用例看到独立的模块状态。
async function freshModule() {
  vi.resetModules()
  return await import('./wsLeader')
}

afterEach(() => {
  vi.useRealTimers()
  vi.resetModules()
  vi.unstubAllGlobals()
})

describe('wsLeader.markStandalone', () => {
  it('立即把当前 tab 标记为 leader, 后续 init 不再注册 BroadcastChannel', async () => {
    // 监控 BroadcastChannel: 必须确保 markStandalone 之后没有人 new 它。
    const ChannelSpy = vi.fn()
    vi.stubGlobal('BroadcastChannel', ChannelSpy as unknown as typeof BroadcastChannel)

    const mod = await freshModule()
    mod.markStandalone()

    expect(mod.isLeaderTab()).toBe(true)
    expect(ChannelSpy).not.toHaveBeenCalled()

    // subscribeLeader 在 standalone 模式下应同步告知 isLeader=true，
    // 这是 useInterviewWS 在 overlay 窗口里立刻 connect WS 的前提。
    const handler = vi.fn()
    const unsubscribe = mod.subscribeLeader(handler)
    expect(handler).toHaveBeenCalledWith(true)
    unsubscribe()
  })

  it('未调用 markStandalone 时 init 仍会创建 BroadcastChannel (main 窗口路径)', async () => {
    // ctor 必须可 new — 这里用 class 而不是 vi.fn() 实现
    const calls: string[] = []
    class FakeChannel {
      postMessage = vi.fn()
      close = vi.fn()
      onmessage: ((ev: MessageEvent) => void) | null = null
      constructor(name: string) {
        calls.push(name)
      }
    }
    vi.stubGlobal('BroadcastChannel', FakeChannel as unknown as typeof BroadcastChannel)

    const mod = await freshModule()
    mod.subscribeLeader(() => {})

    expect(calls).toEqual(['ia-ws-leader-v1'])
    mod.shutdownLeader()
  })
})

describe('wsLeader election lifecycle', () => {
  it('elects the smaller tab id, answers announces with a heartbeat, and promotes on leader leaving', async () => {
    const instances = installFakeChannel()
    const mod = await freshModule()
    const roles: boolean[] = []
    mod.subscribeLeader((isLeader) => roles.push(isLeader))

    const channel = instances[0]
    const tabId = mod.getTabId()
    expect(roles).toEqual([true])
    expect(channel.postMessage).toHaveBeenCalledWith({ type: 'announce', id: tabId })

    // A larger peer id cannot take leadership; the current leader answers its announce.
    channel.receive({ type: 'announce', id: `${tabId}f` })
    expect(mod.isLeaderTab()).toBe(true)
    expect(roles).toEqual([true])
    expect(channel.postMessage).toHaveBeenLastCalledWith({ type: 'heartbeat', id: tabId })

    // A smaller peer id wins election without any extra announcement from this tab.
    channel.receive({ type: 'announce', id: '0' })
    expect(mod.isLeaderTab()).toBe(false)
    expect(roles).toEqual([true, false])

    // When the elected leader leaves, the follower promotes and announces itself.
    channel.receive({ type: 'leaving', id: '0' })
    expect(mod.isLeaderTab()).toBe(true)
    expect(roles).toEqual([true, false, true])
    expect(channel.postMessage).toHaveBeenLastCalledWith({ type: 'announce', id: tabId })

    mod.shutdownLeader()
  })

  it('promotes a follower after missing heartbeats past the leader timeout', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const instances = installFakeChannel()
    const mod = await freshModule()
    const roles: boolean[] = []
    mod.subscribeLeader((isLeader) => roles.push(isLeader))

    const channel = instances[0]
    channel.receive({ type: 'announce', id: '0' })
    expect(mod.isLeaderTab()).toBe(false)

    // Heartbeat within the 5s timeout keeps the follower from promoting.
    vi.advanceTimersByTime(4000)
    channel.receive({ type: 'heartbeat', id: '0' })
    vi.advanceTimersByTime(4000)
    expect(mod.isLeaderTab()).toBe(false)

    // No heartbeat for more than 5s; the next tick promotes this tab.
    vi.advanceTimersByTime(2000)
    expect(mod.isLeaderTab()).toBe(true)
    expect(roles).toEqual([true, false, true])

    mod.shutdownLeader()
  })

  it('broadcasts takeover as a follower and promotes on a microtask', async () => {
    const instances = installFakeChannel()
    const mod = await freshModule()
    const roles: boolean[] = []
    mod.subscribeLeader((isLeader) => roles.push(isLeader))

    const channel = instances[0]
    const tabId = mod.getTabId()
    channel.receive({ type: 'heartbeat', id: '0' })
    expect(mod.isLeaderTab()).toBe(false)

    mod.requestTakeover()
    expect(channel.postMessage).toHaveBeenLastCalledWith({ type: 'takeover', id: tabId })
    expect(mod.isLeaderTab()).toBe(false)

    await Promise.resolve()
    expect(mod.isLeaderTab()).toBe(true)
    expect(roles).toEqual([true, false, true])

    channel.postMessage.mockClear()
    mod.requestTakeover()
    expect(channel.postMessage).not.toHaveBeenCalled()

    mod.shutdownLeader()
  })

  it('cleans up the channel and heartbeat timer on shutdown and can reinitialize', async () => {
    vi.useFakeTimers()
    const instances = installFakeChannel()
    const mod = await freshModule()
    const channel = (() => {
      mod.subscribeLeader(() => {})
      return instances[0]
    })()
    const tabId = mod.getTabId()

    channel.postMessage.mockClear()
    vi.advanceTimersByTime(2000)
    expect(channel.postMessage).toHaveBeenCalledWith({ type: 'heartbeat', id: tabId })

    channel.postMessage.mockClear()
    mod.shutdownLeader()
    expect(channel.postMessage).toHaveBeenCalledWith({ type: 'leaving', id: tabId })
    expect(channel.close).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(6000)
    expect(channel.postMessage).toHaveBeenCalledTimes(1)

    mod.subscribeLeader(() => {})
    expect(instances).toHaveLength(2)
    expect(instances[1].postMessage).toHaveBeenCalledWith({ type: 'announce', id: tabId })

    mod.shutdownLeader()
  })
})
