async function request(path) {
  const response = await fetch(path)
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
