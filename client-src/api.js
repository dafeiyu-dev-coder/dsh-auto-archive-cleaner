// 宿主 API 访问；网络错误、非 JSON 响应和 HTTP 错误都在这里归一为可读文案。
const API = '/auto-archive-cleaner/api'

async function request(path, init) {
  let res
  try {
    res = await fetch(API + path, Object.assign({ credentials: 'same-origin' }, init || {}))
  } catch (error) {
    throw new Error('网络请求失败：' + errText(error))
  }
  let text = ''
  try {
    text = await res.text()
  } catch (error) {
    throw new Error(`读取响应失败（HTTP ${res.status}）：` + errText(error))
  }
  let data = null
  if (text) {
    try { data = JSON.parse(text) } catch (error) { data = null }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    data = {
      ok: false,
      error: res.status === 401
        ? '未授权或登录已失效，请重新登录后再试'
        : `服务器返回了无法解析的内容（HTTP ${res.status}）`,
    }
  }
  return { status: res.status, httpOk: res.ok, data }
}

function httpError(result) {
  const data = (result && result.data) || {}
  if (data.error) return String(data.error)
  if (result && result.status === 401) return '未授权或登录已失效，请重新登录后再试'
  if (result && result.status === 409) return '另一个实例正在清理，稍后再试'
  return `请求失败（HTTP ${result ? result.status : '?'}）`
}

async function getJson(path) {
  const result = await request(path, { method: 'GET' })
  // 个别只读接口（候选/概况/洞察）需要读取 HTTP 200 的业务失败体里的 scanErrors 或 blocked；
  // 只对这些接口放行带 scanErrors（或 blocked:true）的 ok:false 响应，其他接口仍统一抛错。
  const data = result.data
  const readOnlyDiagnostic = path === '/stats' || path.indexOf('/candidates?') === 0
  const businessScanFailure = readOnlyDiagnostic && data.ok === false
    && Object.prototype.hasOwnProperty.call(data, 'scanErrors')
  const insightsBlocked = path.indexOf('/insights?') === 0 && data.ok === false
    && (data.blocked === true || Object.prototype.hasOwnProperty.call(data, 'scanErrors'))
  if (!result.httpOk || (data.ok !== true && !businessScanFailure && !insightsBlocked)) {
    throw new Error(httpError(result))
  }
  return data
}

function postJson(path, body) {
  return request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body === undefined ? {} : body),
  })
}
