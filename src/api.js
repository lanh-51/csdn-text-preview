// Local API helpers for the CSDN text preview.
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

export function getHeadlines(force = false, source = 'home') {
  const params = new URLSearchParams()
  if (source) params.set('source', source)
  if (force) params.set('force', '1')
  const query = params.toString()
  return request(`/api/headlines${query ? `?${query}` : ''}`)
}

export function getArticle(url) {
  return request(`/api/article?url=${encodeURIComponent(url)}`)
}

export function getComments(articleId, page = 1, size = 20) {
  return request(
    `/api/comments?id=${encodeURIComponent(articleId)}&page=${page}&size=${size}`,
  )
}

export function getAuthorArticles(username, author = '', page = 1, size = 20, force = false) {
  const params = new URLSearchParams()
  params.set('username', username)
  if (author) params.set('author', author)
  params.set('page', String(page))
  params.set('size', String(size))
  if (force) params.set('force', '1')
  return request(`/api/author-articles?${params.toString()}`)
}
