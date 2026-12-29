// Local API helpers for the CSDN text preview.
/** 统一的本地接口请求封装：解析 JSON，网络失败或返回错误时抛出异常。 */
async function request(path) {
  let response
  try {
    response = await fetch(path)
  } catch {
    throw new Error('网络请求失败，请确认本地服务正在运行后重试')
  }
  const payload = await response.json().catch(() => null)

  if (!response.ok || payload?.error) {
    throw new Error(payload?.error || `请求失败（${response.status}）`)
  }
  return payload
}

/** 获取指定来源的头条列表，force 为 true 时绕过后端缓存。 */
export function getHeadlines(force = false, source = 'home') {
  const params = new URLSearchParams()
  if (source) params.set('source', source)
  if (force) params.set('force', '1')
  const query = params.toString()
  return request(`/api/headlines${query ? `?${query}` : ''}`)
}

/** 根据原文链接获取文章纯文字正文与元信息。 */
export function getArticle(url) {
  return request(`/api/article?url=${encodeURIComponent(url)}`)
}

/** 按文章 ID 与页码获取评论分页数据。 */
export function getComments(articleId, page = 1, size = 20) {
  return request(
    `/api/comments?id=${encodeURIComponent(articleId)}&page=${page}&size=${size}`,
  )
}

/** 按作者用户名分页获取其全部文章，force 为 true 时绕过后端缓存。 */
export function getAuthorArticles(username, author = '', page = 1, size = 20, force = false) {
  const params = new URLSearchParams()
  params.set('username', username)
  if (author) params.set('author', author)
  params.set('page', String(page))
  params.set('size', String(size))
  if (force) params.set('force', '1')
  return request(`/api/author-articles?${params.toString()}`)
}
