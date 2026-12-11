import '@testing-library/jest-dom/vitest'

// jsdom 不实现 ResizeObserver — 部分组件 (QuickPromptsRow 等) 依赖它做布局监测,
// 在测试环境下 polyfill 一个空实现,避免 ReferenceError.
if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverMock {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverMock as unknown as typeof ResizeObserver
}

// Node 22+ 暴露了实验性的 localStorage 全局, 未传 --localstorage-file 时为 undefined,
// 会覆盖 jsdom 的实现, 导致 zustand persist 写入失败。测试内提供内存实现。
if (typeof globalThis.localStorage === 'undefined') {
  const values = new Map<string, string>()
  const storage: Storage = {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => Array.from(values.keys())[index] ?? null,
    removeItem: (key) => {
      values.delete(key)
    },
    setItem: (key, value) => {
      values.set(key, String(value))
    },
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
  })
}
