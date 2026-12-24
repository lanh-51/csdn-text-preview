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

const TWELVE_HOURS = 12 * 60 * 60 * 1000
const CACHE_TTL = TWELVE_HOURS
const HOME_CACHE_TTL = TWELVE_HOURS
const ARTICLE_CACHE_TTL = TWELVE_HOURS
const COMMENT_CACHE_TTL = TWELVE_HOURS
const SOURCE_CACHE_TTL = TWELVE_HOURS
const CSDN_REQUEST_GAP = 1200
const BASE_SOURCE_CONFIGS = {
  home: { mode: 'home', label: '首页头条', kind: 'home' },
  hot: { mode: 'hot', label: '热榜', kind: 'hot' },
}
const LEGACY_LABEL_ALIASES = { 资讯: 'news' }
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
const headlineCaches = new Map()
const authorArticleCache = new Map()
const articleCache = new Map()
const commentCache = new Map()
let challengeCookie = ''
let homeCookie = ''
let lastCsdnRequestAt = 0
let homePageHtml = ''
let sourceState = { at: 0, items: [], notice: '', updatedAt: '' }

function collectCookiePairs(...values) {
  const cookies = new Map()
  for (const value of values) {
    for (const item of String(value || '').split(';')) {
      const pair = item.trim().replace(/^,+/, '').trim()
      const equals = pair.indexOf('=')
      if (equals < 1) continue
      const name = pair.slice(0, equals).trim()
      const data = pair.slice(equals + 1).trim()
      if (
        !name ||
        !data ||
        /^(expires|domain|path|secure|httponly|max-age|samesite|waf_captcha_marker)$/i.test(name)
      ) {
        continue
      }
      cookies.set(name, `${name}=${data}`)
    }
  }
  return [...cookies.values()].join('; ')
}

async function fetchHomePage(force = false) {
  if (homePageHtml && !force) return homePageHtml
  const headers = {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'User-Agent': BROWSER_UA,
  }
  const remember = (html, responseHeaders) => {
    homePageHtml = String(html || '')
    const values = responseHeaders?.['set-cookie'] || []
    homeCookie = collectCookiePairs(...(Array.isArray(values) ? values : [values]))
    return homePageHtml
  }
  try {
    const response = await http.get(HOME_SOURCE_URL, { headers, validateStatus: () => true })
    if (response.status === 200) return remember(response.data, response.headers)
    if (response.status === 521) {
      const cookie = solveChallenge(response.data, response.headers)
      if (cookie) {
        homeCookie = collectCookiePairs(homeCookie, cookie)
        const retry = await http.get(HOME_SOURCE_URL, {
          headers: { ...headers, Cookie: homeCookie },
          validateStatus: () => true,
        })
        if (retry.status === 200) return remember(retry.data, retry.headers)
      }
    }
  } catch {
    // 首页不可达时保留上一次成功获取的内容
  }
  return homePageHtml
}

async function ensureHomeCookie(force = false) {
  if (homeCookie && !force) return homeCookie
  await fetchHomePage(force)
  return homeCookie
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

async function waitForCsdnRequestSlot() {
  const remaining = CSDN_REQUEST_GAP - (Date.now() - lastCsdnRequestAt)
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining))
  lastCsdnRequestAt = Date.now()
}

async function getCsdnPage(url, options = {}, attempt = 0) {
  await waitForCsdnRequestSlot()
  const headers = { ...(options.headers || {}) }
  if (challengeCookie) headers.Cookie = challengeCookie
  let response
  try {
    response = await http.get(url, { ...options, headers, validateStatus: () => true })
  } catch (error) {
    if (attempt < 4) return getCsdnPage(url, options, attempt + 1)
    throw error
  }
  if (response.status === 200) return response.data
  if (response.status === 521 && attempt < 4) {
    const captcha = /请进行安全验证|Security Verification/i.test(String(response.data))
    if (captcha) {
      challengeCookie = ''
      return getCsdnPage(url, options, attempt + 1)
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

function parseHomeMenuSources(html) {
  const match = String(html || '').match(
    /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;\s*<\/script>/,
  )
  if (!match) throw new Error('首页初始数据未找到')

  let state
  try {
    state = JSON.parse(match[1])
  } catch {
    throw new Error('首页初始数据解析失败')
  }

  const data = state?.pageData?.data || {}
  const tabs = Array.isArray(data['www-nav-tab']) ? data['www-nav-tab'] : []
  const channels = Array.isArray(data['www-list-channe']) ? data['www-list-channe'] : []
  if (!tabs.length) throw new Error('首页菜单数据为空')

  const menu = [...tabs]
  menu.splice(2, 0, ...channels)
  const options = []
  const seen = new Set()
  for (const item of menu) {
    const label = cleanText(item?.title)
    const description = String(item?.description ?? '').trim()
    const url = String(item?.url || '').trim()
    if (!label || url) continue

    let config
    if (/^\d+$/.test(description)) {
      config = { kind: 'tag', mode: `tag-${description}`, channel: Number(description) }
    } else {
      const category = description.match(/^cate1=(.+)$/)
      if (!category) continue
      const cate1 = category[1].trim()
      if (!cate1) continue
      config = { kind: 'cate', mode: `cate-${cate1}`, cate1 }
    }
    if (seen.has(config.mode)) continue
    seen.add(config.mode)

    const aliases = [config.mode]
    if (config.kind === 'cate') {
      aliases.push(config.cate1, config.cate1.replace(/-/g, ''))
    } else {
      const ascii = label.toLowerCase().replace(/[^a-z0-9]/g, '')
      if (ascii) aliases.push(ascii)
      if (LEGACY_LABEL_ALIASES[label]) aliases.push(LEGACY_LABEL_ALIASES[label])
    }
    options.push({ ...config, label, aliases })
  }
  if (!options.length) throw new Error('首页可用菜单为空')
  return options
}

async function getHomeSources(force = false) {
  if (!force && sourceState.items.length && Date.now() - sourceState.at < SOURCE_CACHE_TTL) {
    return sourceState
  }
  let items = sourceState.items
  let notice = ''
  try {
    const html = await fetchHomePage(force)
    items = parseHomeMenuSources(html)
  } catch (error) {
    notice = `首页菜单暂时无法解析（${error.message}），当前仅显示首页头条和热榜。`
  }
  sourceState = { at: Date.now(), items, notice, updatedAt: new Date().toISOString() }
  return sourceState
}

function resolveSourceConfig(requested, items) {
  const raw = String(requested || 'home')
  if (BASE_SOURCE_CONFIGS[raw]) return BASE_SOURCE_CONFIGS[raw]
  const key = raw.toLowerCase()
  const match = items.find(
    (item) =>
      item.mode.toLowerCase() === key ||
      item.aliases.some((alias) => alias.toLowerCase() === key),
  )
  return match || BASE_SOURCE_CONFIGS.home
}

function toDisplayNumber(value) {
  return value === undefined || value === null ? '' : String(value)
}

function normalizePublishTime(value) {
  const text = cleanText(value)
  const match = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/)
  if (match) return `${match[1]} ${match[2]}`
  return formatArticleDate(text)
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

function normalizeSilkroadHeadline(raw, index) {
  const url = String(raw.url || '')
  const idFromUrl = (url.match(/\/article\/details\/(\d+)/) || [])[1]
  const articleId = String(raw.product_id || idFromUrl || '')
  const rawPeriod = String(raw.created_at || '')
  return {
    id: articleId,
    articleId,
    rank: index + 1,
    title: cleanText(raw.title || '未命名文章'),
    url,
    author: cleanText(raw.nickname || raw.user_name || ''),
    column: '',
    heat: '',
    comments: toDisplayNumber(raw.comments ?? '0'),
    views: toDisplayNumber(raw.views),
    likes: toDisplayNumber(raw.digg),
    period: rawPeriod.replace(' ', '-').slice(0, 13),
  }
}

function normalizeAuthorArticle(raw, index, username, authorLabel) {
  const rawUrl = cleanText(raw.url || '')
  const idFromUrl = (rawUrl.match(/\/article\/details\/(\d+)/) || [])[1]
  const articleId = String(raw.articleId || idFromUrl || '')
  const rawPeriod = String(raw.formatTime || raw.postTime || '')
  const canonicalUrl = articleId
    ? `https://blog.csdn.net/${username}/article/details/${articleId}`
    : rawUrl
  return {
    id: articleId || String(raw.id || ''),
    articleId,
    rank: index + 1,
    title: cleanText(raw.title || '未命名文章'),
    url: canonicalUrl,
    author: cleanText(authorLabel || username || ''),
    column: '作者文章',
    heat: '',
    comments: toDisplayNumber(raw.commentCount ?? raw.comments ?? '0'),
    views: toDisplayNumber(raw.viewCount ?? raw.views),
    likes: toDisplayNumber(raw.diggCount ?? raw.digg ?? raw.likes),
    period: rawPeriod.replace(' ', '-').slice(0, 13),
    date: normalizePublishTime(raw.postTime || ''),
  }
}

async function fetchAuthorArticles(username, authorLabel, page, size) {
  const text = await getCsdnPage(
    'https://blog.csdn.net/community/home-api/v1/get-business-list',
    {
      params: {
        page,
        size,
        businessType: 'blog',
        orderby: '',
        noMore: 'false',
        year: '',
        month: '',
        username,
      },
      headers: {
        Referer: `https://blog.csdn.net/${username}`,
        Accept: 'application/json,text/plain,*/*',
      },
    },
  )
  const payload = parseJson(text)
  if (payload.code !== 200 || !payload.data || !Array.isArray(payload.data.list)) {
    throw new Error('作者文章接口暂时不可用')
  }
  const total = Math.max(0, Number(payload.data.total || 0))
  return {
    total,
    pageCount: Math.max(1, Math.ceil(total / size)),
    page,
    size,
    list: payload.data.list.map((raw, index) =>
      normalizeAuthorArticle(raw, index, username, authorLabel),
    ),
  }
}

async function loadAuthorArticles(username, authorLabel, page, size, force = false) {
  const key = `${username}:${page}:${size}`
  const cached = authorArticleCache.get(key)
  if (!force && cached && Date.now() - cached.at < CACHE_TTL) return cached.payload
  const payload = await fetchAuthorArticles(username, authorLabel, page, size)
  authorArticleCache.set(key, { at: Date.now(), payload })
  return payload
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

function finalizeSelectorItems(list, normalizer, label) {
  const seen = new Set()
  const items = list.map(normalizer).filter((item) => {
    if (!item.id || seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
  if (items.length === 0) throw new Error(`${label}数据为空`)
  return items
}

async function fetchSelectorHeadlines(config, mode) {
  const isTag = config.kind === 'tag'
  // 官网的 OpenClaw/DeepSeek 展示小 id 精选列表；资讯/MCP 和分类菜单展示完整推荐流。
  // 前两个频道偶尔先返回 id 为空的推荐占位列表，需重试到精选数据再展示。
  const preferCurated = isTag && [3, 7].includes(Number(config.channel))
  const componentId = isTag ? 'www-selected-article-tag' : 'silkroad-pre-home-list'
  const params = isTag
    ? { componentIds: componentId, channel: config.channel, page: 1 }
    : { componentIds: componentId, cate1: config.cate1 }

  const request = async (refreshCookie = false) => {
    const cookie = await ensureHomeCookie(refreshCookie)
    const headers = { Referer: 'https://www.csdn.net/', 'User-Agent': BROWSER_UA }
    if (cookie) headers.Cookie = cookie
    const response = await http.get('https://cms-api.csdn.net/v1/web_home/select_content', {
      params,
      headers,
    })
    const payload = parseJson(response.data)
    const list = isTag
      ? payload?.data?.[componentId]?.info?.list
      : payload?.data?.[componentId]?.info
    if (payload.code !== 200 || !Array.isArray(list)) {
      throw new Error(isTag ? 'CSDN 栏目数据为空' : 'CSDN 分类数据为空')
    }
    return list
  }

  const isCuratedItem = (item) => {
    const id = Number(item?.id)
    return Number.isFinite(id) && id > 0 && id < 1000000
  }
  const hasCurated = (items) => items.some(isCuratedItem)
  let list = await request()
  if (preferCurated) {
    for (let attempt = 0; attempt < 10 && !hasCurated(list); attempt += 1) {
      list = await request()
    }
  }
  if (list.length === 0) list = await request(true)
  if (preferCurated && hasCurated(list)) list = list.filter(isCuratedItem)
  const items = finalizeSelectorItems(
    isTag ? list : list.map((item) => item?.extend || item),
    isTag ? normalizeHomeHeadline : normalizeSilkroadHeadline,
    isTag ? 'CSDN 栏目' : 'CSDN 分类',
  )
  return {
    source: `${mode}-live`,
    period: items[0].period,
    sourceUrl: HOME_SOURCE_URL,
    notice: '',
    items,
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

function attachSources(payload, sources) {
  return {
    ...payload,
    sources: sources.items,
    sourceNotice: sources.notice,
    sourcesUpdatedAt: sources.updatedAt,
  }
}

async function getHeadlines(requested, force) {
  const sources = await getHomeSources(force)
  const config = resolveSourceConfig(requested, sources.items)
  const key = config.mode
  const ttl = key === 'home' ? HOME_CACHE_TTL : CACHE_TTL
  const cached = headlineCaches.get(key)
  if (!force && cached && Date.now() - cached.at < ttl) {
    return attachSources(cached.payload, sources)
  }

  let payload
  try {
    if (config.kind === 'home') payload = await fetchLiveHomeHeadlines()
    else if (config.kind === 'hot') payload = await fetchLiveHeadlines()
    else payload = await fetchSelectorHeadlines(config, key)
  } catch (error) {
    payload =
      config.kind === 'home'
        ? getHomeFallbackHeadlines(error)
        : config.kind === 'hot'
          ? getFallbackHeadlines()
          : getHomeFallbackHeadlines(error)
  }
  headlineCaches.set(key, { at: Date.now(), payload })
  return attachSources(payload, sources)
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

  const paragraphSelector = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,pre'
  const paragraphNodes = root
    .find(paragraphSelector)
    .toArray()
    .filter((element) => {
      const tag = String(element.tagName || '').toLowerCase()
      if (tag !== 'blockquote' && tag !== 'pre') return true
      return $(element).find(paragraphSelector).length === 0
    })
  const quickTitles = new Set()
  let collectingQuickTitles = false
  for (const element of paragraphNodes) {
    const tag = String(element.tagName || '').toLowerCase()
    const text = cleanText($(element).text())
    if (!text) continue
    if (/^h[1-6]$/.test(tag)) {
      collectingQuickTitles = /速览/.test(text)
      continue
    }
    if (collectingQuickTitles && tag === 'li') quickTitles.add(text)
  }

  const seenParagraphs = new Set()
  const emittedHeadings = new Set()
  const paragraphs = []
  let inQuickSection = false
  paragraphNodes.forEach((element) => {
    const tag = String(element.tagName || '').toLowerCase()
    const text = cleanText($(element).text())
    if (!text) return

    if (/^h[1-6]$/.test(tag)) {
      inQuickSection = /速览/.test(text)
      paragraphs.push({ type: 'h', text })
      return
    }

    if (inQuickSection && quickTitles.has(text)) {
      if (seenParagraphs.has(text)) return
      seenParagraphs.add(text)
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
    paragraphs.push({ type: 'p', text: tag === 'li' ? `• ${text}` : text })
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
    paragraphs,
    sourceUrl: articleUrl,
  }
}

function normalizeComment(item, folded = false) {
  const info = item?.info || item || {}
  const sourceReplies = item?.sub || info.sub
  const replies = Array.isArray(sourceReplies)
    ? sourceReplies.map((reply) => normalizeComment(reply))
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
    folded,
  }
}

async function requestCommentList(articleId, page, size, fold) {
  const text = await getCsdnPage(
    `https://blog.csdn.net/phoenix/web/v1/comment/list/${articleId}`,
    {
      params: { page, size, fold },
      headers: { Referer: 'https://blog.csdn.net/' },
    },
  )
  const payload = parseJson(text)
  if (payload.code !== 200 || !payload.data) {
    throw new Error('评论接口暂时不可用')
  }
  return payload.data
}

async function fetchComments(articleId, page, size) {
  const data = await requestCommentList(articleId, page, size, 'unfold')

  const foldedCount = Math.max(0, Number(data.foldCount || 0))
  let foldedItems = []
  if (page === 1 && foldedCount > 0) {
    const foldedPageSize = Math.min(100, foldedCount)
    for (let foldedPage = 1; foldedItems.length < foldedCount && foldedPage <= 10; foldedPage += 1) {
      const foldedData = await requestCommentList(articleId, foldedPage, foldedPageSize, 'fold')
      const batch = Array.isArray(foldedData.list) ? foldedData.list : []
      if (!batch.length) break
      foldedItems.push(...batch)
    }
  }

  const foldedSet = new Set(foldedItems)
  const seenIds = new Set()
  const list = [...(Array.isArray(data.list) ? data.list : []), ...foldedItems]
    .filter((item) => {
      const id = String(item?.info?.commentId || item?.commentId || '')
      if (!id || seenIds.has(id)) return false
      seenIds.add(id)
      return true
    })
    .map((item) => normalizeComment(item, foldedSet.has(item)))

  return {
    total: Number(data.count || 0),
    pageCount: Number(data.pageCount || 1),
    page,
    size,
    list,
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
        const requested = url.searchParams.get('source') || 'home'
        sendJson(res, 200, await getHeadlines(requested, url.searchParams.get('force') === '1'))
        return
      }

      if (pathname === '/api/article') {
        sendJson(res, 200, await loadArticle(url.searchParams.get('url')))
        return
      }

      if (pathname === '/api/author-articles') {
        const username = String(url.searchParams.get('username') || '')
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(username)) {
          sendJson(res, 400, { error: '无效的作者用户名' })
          return
        }
        const author = cleanText(url.searchParams.get('author') || '')
        const page = Math.min(100, Math.max(1, Number(url.searchParams.get('page')) || 1))
        const size = Math.min(100, Math.max(1, Number(url.searchParams.get('size')) || 20))
        const force = url.searchParams.get('force') === '1'
        sendJson(res, 200, await loadAuthorArticles(username, author, page, size, force))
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
