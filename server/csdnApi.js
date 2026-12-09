import axios from 'axios'
import * as cheerio from 'cheerio'
import vm from 'node:vm'
import { getSnapshotHeadlines } from '../src/data/headlines.js'
import { getHomeHeadlines, HOME_PERIOD, HOME_SOURCE_URL } from '../src/data/homeHeadlines.js'
import { ARTICLE_SNAPSHOTS, COMMENT_SNAPSHOTS } from '../src/data/detailSnapshots.js'

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const http = axios.create({
  timeout: 8000,
  responseType: 'text',
  transformResponse: [(data) => data],
  headers: {
    'User-Agent': USER_AGENT,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Accept: 'application/json,text/plain,*/*',
  },
})

const CACHE_TTL = 5 * 60 * 1000
const HOME_CACHE_TTL = 60 * 1000
const ARTICLE_CACHE_TTL = 10 * 60 * 1000
const COMMENT_CACHE_TTL = 10 * 60 * 1000
const headlineCaches = new Map()
const articleCache = new Map()
const commentCache = new Map()
let challengeCookie = ''

function collectCookiePairs(...values) {
  const cookies = new Map()
  for (const value of values) {
    for (const item of String(value || '').split(';')) {
      const pair = item.trim()
      const equals = pair.indexOf('=')
      if (equals < 1) continue
      const name = pair.slice(0, equals).trim()
      const data = pair.slice(equals + 1).trim()
      if (!name || !data || /^(expires|domain|path|secure|httponly|max-age|samesite)$/i.test(name)) {
        continue
      }
      cookies.set(name, `${name}=${data}`)
    }
  }
  return [...cookies.values()].join('; ')
}

function solveChallenge(html, headers) {
  const script = (String(html || '').match(/<script[^>]*>([\s\S]*?)<\/script>/) || [])[1]
  const call = (script || '').match(/window\.onload\s*=\s*setTimeout\(\s*["'](\w+)\((\d+)\)["']/)
  if (!call) return ''
  const sandbox = {
    window: { location: {} },
    document: { cookie: '' },
    location: { href: '' },
    setTimeout: () => 0,
    clearTimeout: () => {},
    console: { log() {}, warn() {}, error() {} },
  }
  try {
    const context = vm.createContext(sandbox)
    vm.runInContext(script, context, { timeout: 1000 })
    const challenge = context[call[1]]
    if (typeof challenge === 'function') {
      try {
        challenge(Number(call[2]))
      } catch {
        // 挑战脚本末尾会尝试跳转，服务端无需执行，Cookie 已在此前写入
      }
    }
    return collectCookiePairs(
      headers?.['set-cookie']?.join(';'),
      sandbox.document.cookie,
    )
  } catch {
    return ''
  }
}

async function getCsdnPage(url, options = {}, attempt = 0) {
  const headers = { ...(options.headers || {}) }
  if (challengeCookie) headers.Cookie = challengeCookie
  const response = await http.get(url, { ...options, headers, validateStatus: () => true })
  if (response.status === 200) return response.data
  if (response.status === 521 && attempt < 2) {
    const captcha = /请进行安全验证|Security Verification/i.test(String(response.data))
    if (captcha) {
      challengeCookie = ''
      if (headers.Cookie) return getCsdnPage(url, options, attempt + 1)
    } else {
      const cookie = solveChallenge(response.data, response.headers)
      if (cookie) {
        challengeCookie = cookie
        return getCsdnPage(url, options, attempt + 1)
      }
    }
  }
  throw new Error(`Request failed with status code ${response.status}`)
}

function sendJson(res, status, payload) {
  if (res.headersSent) return
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(payload))
}

function parseJson(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim()
  if (!raw || raw[0] !== '{' && raw[0] !== '[') {
    throw new Error('CSDN 返回了非 JSON 内容')
  }
  return JSON.parse(raw)
}

function cleanText(value) {
  return String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function toDisplayNumber(value) {
  return value === undefined || value === null ? '' : String(value)
}

function normalizeHeadline(raw, index) {
  const url = String(raw.articleDetailUrl || raw.url || '')
  const idFromUrl = (url.match(/\/article\/details\/(\d+)/) || [])[1]
  return {
    id: String(raw.articleId || raw.productId || idFromUrl || ''),
    rank: index + 1,
    title: cleanText(raw.articleTitle || raw.title || '未命名头条'),
    url,
    author: cleanText(raw.nickName || raw.author || ''),
    heat: toDisplayNumber(raw.pcHotRankScore ?? raw.heat),
    comments: toDisplayNumber(raw.commentCount ?? raw.comments ?? '0'),
    views: toDisplayNumber(raw.viewCount ?? raw.views),
    likes: toDisplayNumber(raw.favorCount ?? raw.likes),
    period: raw.period || '',
  }
}

function normalizeHomeHeadline(raw, index) {
  const url = String(raw.url || '')
  const idFromUrl = (url.match(/\/article\/details\/(\d+)/) || [])[1]
  const articleId = String(raw.itemId || idFromUrl || '')
  const rawPeriod = String(raw.editTime || raw.publish || '')
  return {
    id: articleId || String(raw.id || ''),
    articleId,
    rank: index + 1,
    title: cleanText(raw.title || '未命名头条'),
    url,
    author: cleanText(raw.nickname || raw.username || ''),
    column: '',
    heat: '',
    comments: toDisplayNumber(raw.commentCount ?? raw.comments ?? '0'),
    views: toDisplayNumber(raw.viewCount ?? raw.views),
    likes: toDisplayNumber(raw.diggCount ?? raw.likes),
    period: rawPeriod.replace(' ', '-').slice(0, 13),
  }
}

async function fetchLiveHomeHeadlines() {
  const response = await http.get('https://cms-api.csdn.net/v1/web_home/select_content', {
    params: { componentIds: 'www-info-list-new', channel: 0 },
    headers: { Referer: 'https://www.csdn.net/' },
  })
  const payload = parseJson(response.data)
  const list = payload?.data?.['www-info-list-new']?.info?.list
  if (payload.code !== 200 || !Array.isArray(list) || list.length === 0) {
    throw new Error('CSDN 首页头条数据为空')
  }

  const seen = new Set()
  const items = list.map(normalizeHomeHeadline).filter((item) => {
    if (!item.id || seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
  if (items.length === 0) throw new Error('CSDN 首页头条数据为空')

  return {
    source: 'home-live',
    period: items[0].period,
    sourceUrl: HOME_SOURCE_URL,
    notice: '',
    items,
    updatedAt: new Date().toISOString(),
  }
}

async function fetchLiveHeadlines() {
  const response = await http.get('https://blog.csdn.net/phoenix/web/blog/hot-rank', {
    params: { page: 0, pageSize: 25 },
    headers: { Referer: 'https://www.csdn.net/' },
  })
  const payload = parseJson(response.data)
  if (payload.code !== 200 || !Array.isArray(payload.data) || payload.data.length === 0) {
    throw new Error('CSDN 热榜数据为空')
  }
  return {
    source: 'live',
    period: payload.data[0]?.period || '',
    sourceUrl: 'https://www.csdn.net/',
    notice: '',
    items: payload.data.map(normalizeHeadline),
    updatedAt: new Date().toISOString(),
  }
}

function getFallbackHeadlines() {
  return {
    source: 'snapshot',
    period: getSnapshotHeadlines()[0]?.period || '',
    sourceUrl: 'https://www.csdn.net/',
    notice: 'CSDN 暂时限制了实时榜单请求，当前显示内置文字快照；正文和评论仍会尝试实时获取。',
    items: getSnapshotHeadlines(),
    updatedAt: new Date().toISOString(),
  }
}

function getHomeFallbackHeadlines(error) {
  return {
    source: 'home-snapshot',
    period: HOME_PERIOD,
    sourceUrl: HOME_SOURCE_URL,
    notice: `CSDN 首页实时数据暂时不可用（${error?.message || '请求失败'}），当前显示内置文字快照；正文和评论仍会尝试实时获取。`,
    items: getHomeHeadlines(),
    updatedAt: new Date().toISOString(),
  }
}

async function getHeadlines(mode, force) {
  const isHome = mode === 'home'
  const key = isHome ? 'home' : 'hot'
  const ttl = isHome ? HOME_CACHE_TTL : CACHE_TTL
  const cached = headlineCaches.get(key)
  if (!force && cached && Date.now() - cached.at < ttl) {
    return cached.payload
  }

  let payload
  try {
    payload = isHome ? await fetchLiveHomeHeadlines() : await fetchLiveHeadlines()
  } catch (error) {
    payload = isHome ? getHomeFallbackHeadlines(error) : getFallbackHeadlines()
  }
  headlineCaches.set(key, { at: Date.now(), payload })
  return payload
}

function validateArticleUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || ''))
  } catch {
    throw new Error('缺少有效的原文链接')
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'blog.csdn.net' ||
    !/\/article\/details\/\d+\/?$/.test(parsed.pathname)
  ) {
    throw new Error('原文链接不属于 CSDN 博客文章')
  }
  return parsed.toString()
}

function capParagraphs(paragraphs, limit = 8000) {
  const result = []
  let total = 0
  for (const item of paragraphs) {
    const text = typeof item === 'string' ? item : item.text
    if (total + text.length > limit) {
      const rest = limit - total
      if (rest > 20) {
        const clipped = `${text.slice(0, rest)}…`
        result.push(typeof item === 'string' ? clipped : { ...item, text: clipped })
      }
      break
    }
    result.push(item)
    total += text.length
  }
  return result
}

function formatArticleDate(value) {
  const date = new Date(String(value || ''))
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date)
}

async function fetchArticle(rawUrl) {
  const articleUrl = validateArticleUrl(rawUrl)
  const html = await getCsdnPage(articleUrl, {
    headers: {
      Referer: 'https://www.csdn.net/',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  })
  const $ = cheerio.load(html)
  const root = $('#content_views').length ? $('#content_views') : $('#article_content')

  root
    .find('script,style,noscript,img,picture,svg,iframe,video,audio,canvas,button,input')
    .remove()

  const hasQuickSection = root
    .find('h1,h2,h3,h4,h5,h6')
    .toArray()
    .some((element) => /速览/.test(cleanText($(element).text())))
  const quickTitles = new Set()
  if (hasQuickSection) {
    root.find('li').each((_, element) => {
      const text = cleanText($(element).text())
      if (text) quickTitles.add(text)
    })
  }

  const seenParagraphs = new Set()
  const emittedHeadings = new Set()
  const paragraphs = []
  let inQuickSection = false
  root.find('p,h1,h2,h3,h4,h5,h6,blockquote,pre').each((_, element) => {
    const tag = String(element.tagName || '').toLowerCase()
    const text = cleanText($(element).text())
    if (!text) return

    if (/^h[1-6]$/.test(tag)) {
      inQuickSection = /速览/.test(text)
      paragraphs.push({ type: 'h', text })
      return
    }

    if (inQuickSection && quickTitles.has(text)) {
      paragraphs.push({ type: 'p', text })
      return
    }

    if (quickTitles.has(text) && !emittedHeadings.has(text)) {
      emittedHeadings.add(text)
      paragraphs.push({ type: 'h', text })
      return
    }

    if (seenParagraphs.has(text)) return
    seenParagraphs.add(text)
    paragraphs.push({ type: 'p', text })
  })

  if (paragraphs.length === 0) {
    const text = cleanText(root.text())
    if (text) paragraphs.push({ type: 'p', text })
  }
  if (paragraphs.length === 0) {
    throw new Error('未能从原文中提取文字内容')
  }

  const title = cleanText($('h1.title-article').first().text())
  const author =
    cleanText($('.blog-name').first().text()) ||
    cleanText($('.name[username]').first().text())
  const metaDate =
    $('meta[property="article:published_time"]').attr('content') ||
    $('meta[name="pubdate"]').attr('content') ||
    $('meta[name="publishdate"]').attr('content') ||
    ''
  const timeText =
    formatArticleDate(metaDate) ||
    cleanText($('.article-bar-top .time').first().text())
      .replace(/^最新推荐(?:文章|单位)?于\s*/, '')
      .replace(/^于\s*/, '')
      .replace(/\s*发布$/, '')
  const readText = cleanText($('.read-count').first().text())

  return {
    title,
    author,
    date: timeText,
    read: readText,
    paragraphs: capParagraphs(paragraphs),
    sourceUrl: articleUrl,
  }
}

function normalizeComment(item) {
  const info = item?.info || item || {}
  const sourceReplies = item?.sub || info.sub
  const replies = Array.isArray(sourceReplies)
    ? sourceReplies.slice(0, 3).map((reply) => normalizeComment(reply))
    : []
  return {
    id: String(info.commentId || ''),
    author: cleanText(info.nickName || info.userName || 'CSDN 用户'),
    time: cleanText(info.dateFormat || info.postTime || ''),
    content: cleanText(info.content || ''),
    likes: Number(info.digg || 0),
    region: cleanText(info.region || '').replace(/^IP[:：]\s*/, ''),
    replyTo: cleanText(info.parentNickName || info.parentUserName || ''),
    replies,
  }
}

async function fetchComments(articleId, page, size) {
  const text = await getCsdnPage(
    `https://blog.csdn.net/phoenix/web/v1/comment/list/${articleId}`,
    {
      params: { page, size, fold: 'unfold' },
      headers: { Referer: 'https://blog.csdn.net/' },
    },
  )
  const payload = parseJson(text)
  if (payload.code !== 200 || !payload.data) {
    throw new Error('评论接口暂时不可用')
  }
  return {
    total: Number(payload.data.count || 0),
    pageCount: Number(payload.data.pageCount || 1),
    page,
    size,
    list: (Array.isArray(payload.data.list) ? payload.data.list : []).map(normalizeComment),
  }
}

function getArticleIdFromUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''))
    return (parsed.pathname.match(/\/article\/details\/(\d+)/) || [])[1] || ''
  } catch {
    return ''
  }
}

async function loadArticle(rawUrl) {
  const articleId = getArticleIdFromUrl(rawUrl)
  const cached = articleCache.get(rawUrl)
  if (cached && Date.now() - cached.at < ARTICLE_CACHE_TTL) {
    return cached.payload
  }
  try {
    const payload = await fetchArticle(rawUrl)
    articleCache.set(rawUrl, { at: Date.now(), payload })
    return payload
  } catch (error) {
    const snapshot = ARTICLE_SNAPSHOTS[articleId]
    if (snapshot) {
      return { title: '', source: 'snapshot', ...snapshot }
    }
    throw new Error(`${error.message}；该头条暂无内置文字快照`)
  }
}

async function loadComments(articleId, page, size) {
  const key = `${articleId}:${page}:${size}`
  const cached = commentCache.get(key)
  if (cached && Date.now() - cached.at < COMMENT_CACHE_TTL) {
    return cached.payload
  }
  try {
    const payload = await fetchComments(articleId, page, size)
    commentCache.set(key, { at: Date.now(), payload })
    return payload
  } catch (error) {
    const snapshot = COMMENT_SNAPSHOTS[articleId]
    if (snapshot) {
      return {
        ...snapshot,
        page,
        size,
        list: page === 1 ? snapshot.list : [],
        notice: snapshot.notice,
        source: 'snapshot',
      }
    }
    throw new Error(`${error.message}；该头条暂无内置评论快照`)
  }
}

export function createCsdnMiddleware() {
  return async function csdnMiddleware(req, res, next) {
    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = url.pathname.replace(/\/+$/, '') || '/'

    if (!pathname.startsWith('/api/')) {
      next()
      return
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: '仅支持 GET 请求' })
      return
    }

    try {
      if (pathname === '/api/headlines') {
        const mode = url.searchParams.get('source') === 'hot' ? 'hot' : 'home'
        sendJson(res, 200, await getHeadlines(mode, url.searchParams.get('force') === '1'))
        return
      }

      if (pathname === '/api/article') {
        sendJson(res, 200, await loadArticle(url.searchParams.get('url')))
        return
      }

      if (pathname === '/api/comments') {
        const articleId = String(url.searchParams.get('id') || '')
        if (!/^\d{1,20}$/.test(articleId)) {
          sendJson(res, 400, { error: '无效的文章 ID' })
          return
        }
        const page = Math.min(100, Math.max(1, Number(url.searchParams.get('page')) || 1))
        const size = Math.min(50, Math.max(1, Number(url.searchParams.get('size')) || 20))
        sendJson(res, 200, await loadComments(articleId, page, size))
        return
      }

      sendJson(res, 404, { error: '接口不存在' })
    } catch (error) {
      sendJson(res, 500, { error: error?.message || '请求 CSDN 数据失败' })
    }
  }
}
