/**
 * 手机端“答案专用视图”的 URL 约定。
 *
 * 手机与电脑在同一局域网时，扫码直达 `?view=answer`：
 * 该视图只挂载答题面板，不加载完整 App 启动流程，因此不会拉取
 * 含 STT 密钥的 /api/config。`?t=` 鉴权 token 必须原样保留。
 */
export const MOBILE_ANSWER_VIEW_PARAM = 'view'
export const MOBILE_ANSWER_VIEW_VALUE = 'answer'

export function isMobileAnswerView(search: string): boolean {
  return new URLSearchParams(search).get(MOBILE_ANSWER_VIEW_PARAM) === MOBILE_ANSWER_VIEW_VALUE
}

export function buildMobileAnswerViewUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  url.searchParams.set(MOBILE_ANSWER_VIEW_PARAM, MOBILE_ANSWER_VIEW_VALUE)
  return url.toString()
}
