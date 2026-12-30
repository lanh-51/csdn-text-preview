import axios from 'axios'
import * as cheerio from 'cheerio'
import crypto from 'node:crypto'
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
// 官网首页前端用于调用 web-api.csdn.net 网关的签名凭据与签名头规则。
const OFFICIAL_APP_KEY = '171297556'
const OFFICIAL_APP_SECRET = '22J7rekNpVBUxYEFFIF6s0yyGcbldCWJ'
const OFFICIAL_ACCEPT = 'application/json, text/plain, */*'
const OFFICIAL_SIGNED_HEADERS = ['x-ca-key', 'x-ca-nonce', 'x-ca-timestamp']
const OFFICIAL_GATEWAY = 'https://web-api.csdn.net/'
const headlineCaches = new Map()
const authorArticleCache = new Map()
const articleCache = new Map()
const commentCache = new Map()
let challengeCookie = ''
let homeCookie = ''
let lastCsdnRequestAt = 0
let homePageHtml = ''
let sourceState = { at: 0, items: [], notice: '', updatedAt: '' }

/** 合并多组 Set-Cookie 字符串，过滤属性字段并去重，返回可直接用于 Cookie 请求头的字符串。 */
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

/** 获取并缓存 CSDN 首页 HTML；遇到 521 校验时求解 JS 挑战并重试，失败时保留上次成功内容。 */
async function fetchHomePage(force = false) {
  if (homePageHtml && !force) return homePageHtml
  const headers = {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'User-Agent': BROWSER_UA,
  }
  /** 缓存首页 HTML，并从响应头提取 Cookie 供后续请求复用。 */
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

/** 确保已拿到首页 Cookie，必要时触发首页抓取；force 为 true 时强制刷新。 */
async function ensureHomeCookie(force = false) {
  if (homeCookie && !force) return homeCookie
  await fetchHomePage(force)
  return homeCookie
}

/** 解析 521 页面的 JS 挑战脚本，在沙箱中执行以生成校验 Cookie，失败返回空串。 */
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

/** 请求节流：保证相邻两次 CSDN 请求的间隔不小于 CSDN_REQUEST_GAP。 */
async function waitForCsdnRequestSlot() {
  const remaining = CSDN_REQUEST_GAP - (Date.now() - lastCsdnRequestAt)
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining))
  lastCsdnRequestAt = Date.now()
}

/** 统一的 CSDN 请求入口：带节流、Cookie 复用及 521 挑战自动重试（最多 4 次）。 */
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

/** 以 JSON 形式返回 HTTP 响应，并设置 no-store 禁止缓存。 */
function sendJson(res, status, payload) {
  if (res.headersSent) return
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** 去除 BOM 后解析 CSDN 返回的 JSON 文本，非 JSON 内容时抛错。 */
function parseJson(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim()
  if (!raw || raw[0] !== '{' && raw[0] !== '[') {
    throw new Error('CSDN 返回了非 JSON 内容')
  }
  return JSON.parse(raw)
}

/**
 * 按官网前端网关规则为 GET 请求生成 x-ca 签名头：
 * 签名串为 METHOD/Accept/Content-MD5/Content-Type/签名头/规范化路径与参数，
 * 再以 appSecret 做 HMAC-SHA256 并 Base64 编码。
 */
function buildOfficialSignedHeaders(fullUrl) {
  const parsed = new URL(fullUrl)
  const caHeaders = {
    'x-ca-key': OFFICIAL_APP_KEY,
    'x-ca-nonce': crypto.randomUUID(),
    'x-ca-timestamp': String(Date.now()),
  }
  const query = Object.create(null)
  for (const [, rawKey, rawValue] of parsed.search.matchAll(/[?&]([^=&#]+)=([^&#]*)/g)) {
    if (rawValue === undefined) continue
    const key = decodeURIComponent(rawKey)
    const value = decodeURIComponent(rawValue.split('=')[0])
    query[key] = query[key] ? [].concat(query[key], value) : value
  }
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((key) => (query[key] === '' ? key : `${key}=${query[key]}`))
    .join('&')
  const canonical =
    `GET\n${OFFICIAL_ACCEPT}\n\n\n\n` +
    OFFICIAL_SIGNED_HEADERS.map((key) => `${key}:${caHeaders[key]}\n`).join('') +
    parsed.pathname +
    (canonicalQuery ? `?${canonicalQuery}` : '')
  const signature = crypto
    .createHmac('sha256', Buffer.from(OFFICIAL_APP_SECRET, 'utf8'))
    .update(Buffer.from(canonical, 'utf8'))
    .digest('base64')
  return {
    Accept: OFFICIAL_ACCEPT,
    'User-Agent': BROWSER_UA,
    Referer: 'https://www.csdn.net/',
    ...caHeaders,
    'x-ca-signature': signature,
    'x-ca-signature-headers': OFFICIAL_SIGNED_HEADERS.join(','),
  }
}

/** 调用官网签名网关 GET 接口，解析 JSON 并在安全校验或失败时重试。 */
async function getOfficialApi(path, params = {}, attempt = 0) {
  await waitForCsdnRequestSlot()
  const url = new URL(path, OFFICIAL_GATEWAY)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
  }
  const response = await http.get(url.href, {
    headers: buildOfficialSignedHeaders(url.href),
    validateStatus: () => true,
  })
  const text = String(response.data || '')
  if (response.status === 200 && /^[\s\S]*?[{[]/.test(text)) {
    try {
      return parseJson(text)
    } catch {
      // 响应非 JSON 时按失败重试处理
    }
  }
  if (attempt < 3) return getOfficialApi(path, params, attempt + 1)
  throw new Error(`官网接口请求失败（${response.status}）`)
}

/** 清洗文本：去除 HTML 标签、Markdown 图片与控制字符，压缩空白。 */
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

/** 从 Next.js flight 载荷中按分组名提取 items 数组，兼容转义 JSON 字符串。 */
function extractFlightGroupItems(html, groupName) {
  const source = String(html || '')
  const marker = `\\"${groupName}\\":{\\"items\\":[`
  const start = source.indexOf(marker)
  if (start < 0) return null
  const bodyStart = start + marker.length
  let depth = 1
  let escaped = false
  let end = -1
  for (let index = bodyStart; index < source.length; index += 1) {
    const char = source[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (char === '[') depth += 1
    else if (char === ']') {
      depth -= 1
      if (depth === 0) {
        end = index
        break
      }
    }
  }
  if (end < 0) return null
  try {
    return JSON.parse(`[${source.slice(bodyStart, end).replace(/\\(.)/g, '$1')}]`)
  } catch {
    return null
  }
}

/** 从首页 __INITIAL_STATE__ 或新版 Next.js flight 载荷读取顶部菜单与频道配置。 */
function parseHomeMenuSources(html) {
  const source = String(html || '')
  const legacy = source.match(
    /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;\s*<\/script>/,
  )
  let tabs = []
  let channels = []
  if (legacy) {
    let state
    try {
      state = JSON.parse(legacy[1])
    } catch {
      throw new Error('首页初始数据解析失败')
    }
    const data = state?.pageData?.data || {}
    tabs = Array.isArray(data['www-nav-tab']) ? data['www-nav-tab'] : []
    channels = Array.isArray(data['www-list-channe']) ? data['www-list-channe'] : []
  } else {
    tabs = extractFlightGroupItems(source, 'www-nav-tab') || []
    channels = extractFlightGroupItems(source, 'www-list-channe') || []
  }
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

/** 调用官网频道菜单接口，获取 OpenClaw/DeepSeek/MCP 等动态频道及其 channel 编号。 */
async function fetchOfficialDynamicChannels() {
  const payload = await getOfficialApi('blog/phoenix/api/v1/channel/list-channel')
  if (payload.code !== 200 || !Array.isArray(payload.data)) return []
  return payload.data
    .map((item) => ({
      title: cleanText(item?.title),
      description: String(item?.description ?? '').trim(),
    }))
    .filter((item) => item.title && /^\d+$/.test(item.description))
}

/** 获取并缓存动态榜单菜单；解析失败时回退旧菜单并附带提示信息。 */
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
  // 官网动态频道（OpenClaw/DeepSeek/MCP）由独立频道接口提供，与首页菜单合并。
  try {
    const channels = await fetchOfficialDynamicChannels()
    if (channels.length && items.length) {
      const dynamic = channels
        .map((item) => ({
          kind: 'tag',
          mode: `tag-${item.description}`,
          channel: Number(item.description),
          label: item.title,
          aliases: [
            `tag-${item.description}`,
            item.title.toLowerCase().replace(/[^a-z0-9]/g, ''),
          ].filter(Boolean),
        }))
        .filter((item) => !items.some((existing) => existing.mode === item.mode))
      const insertAt = Math.min(2, items.length)
      items = [...items.slice(0, insertAt), ...dynamic, ...items.slice(insertAt)]
    }
  } catch {
    // 动态频道接口不可用时保留首页菜单中已解析的频道
  }
  sourceState = { at: Date.now(), items, notice, updatedAt: new Date().toISOString() }
  return sourceState
}

/** 根据 source 参数匹配榜单配置（支持别名），未命中则回退首页头条。 */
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

/** 将数值字段转为展示字符串，null/undefined 转为空串。 */
function toDisplayNumber(value) {
  return value === undefined || value === null ? '' : String(value)
}

/** 统一发布时间为 YYYY-MM-DD HH:mm:ss 格式，与正文 article.date 保持一致。 */
function normalizePublishTime(value) {
  const text = cleanText(value)
  const match = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/)
  if (match) return `${match[1]} ${match[2]}`
  return formatArticleDate(text)
}

/** 归一化热榜原始条目为标准头条对象，并从链接中提取文章 ID。 */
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

/** 归一化首页头条/栏目推荐流原始条目为标准对象。 */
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
    date: normalizePublishTime(rawPeriod),
  }
}

/** 归一化分类（silkroad）推荐流原始条目为标准对象。 */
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
    date: normalizePublishTime(rawPeriod),
  }
}

/** 归一化作者文章原始条目，链接统一为标准博客地址并补充发布时间 date。 */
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

/** 调用 CSDN 作者文章列表接口，获取指定分页文章及总数、总页数。 */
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

/** 带缓存的作者文章加载，按 username:page:size 缓存，force 为 true 跳过缓存。 */
async function loadAuthorArticles(username, authorLabel, page, size, force = false) {
  const key = `${username}:${page}:${size}`
  const cached = authorArticleCache.get(key)
  if (!force && cached && Date.now() - cached.at < CACHE_TTL) return cached.payload
  const payload = await fetchAuthorArticles(username, authorLabel, page, size)
  authorArticleCache.set(key, { at: Date.now(), payload })
  return payload
}

/** 实时抓取 CSDN 首页头条列表并按 ID 去重。 */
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

/** 实时抓取 CSDN 热榜列表并归一化。 */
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

/** 对归一化后的列表按 ID 去重并校验非空，空列表时抛错。 */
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

/**
 * 按官网真实取值方式获取栏目/分类文章：
 * 频道走签名网关 list-recommend（每次返回不同的推荐流），分类走 pc_feed_blog 推荐流。
 */
async function fetchSelectorHeadlines(config, mode) {
  const isTag = config.kind === 'tag'
  const path = isTag
    ? 'blog/phoenix/api/v1/channel/list-recommend'
    : 'silkroad-api/api/v2/assemble/list/channel/pc_feed_blog'
  const params = isTag
    ? { channel: config.channel, page: 1 }
    : { cate1: config.cate1 }
  const payload = await getOfficialApi(path, params)
  const list = isTag ? payload?.data?.list : payload?.data
  if (payload.code !== 200 || !Array.isArray(list)) {
    throw new Error(isTag ? 'CSDN 栏目数据为空' : 'CSDN 分类数据为空')
  }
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

/** 返回热榜内置文字快照数据及降级提示。 */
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

/** 返回首页/栏目内置文字快照数据及包含错误原因的降级提示。 */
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

/** 将动态榜单菜单及其提示、更新时间附加到榜单响应中。 */
function attachSources(payload, sources) {
  return {
    ...payload,
    sources: sources.items,
    sourceNotice: sources.notice,
    sourcesUpdatedAt: sources.updatedAt,
  }
}

/** 榜单统一入口：按来源读取缓存或实时抓取，异常时回退内置文字快照。 */
async function getHeadlines(requested, force) {
  const sources = await getHomeSources(force)
  const config = resolveSourceConfig(requested, sources.items)
  const key = config.mode
  // 官网栏目与分类为推荐流，每次切换都可能得到不同文章；仅首页头条和热榜走缓存。
  const isDynamic = config.kind === 'tag' || config.kind === 'cate'
  const ttl = key === 'home' ? HOME_CACHE_TTL : CACHE_TTL
  const cached = headlineCaches.get(key)
  if (!force && !isDynamic && cached && Date.now() - cached.at < ttl) {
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

/** 校验原文链接是否为合法的 CSDN 博客文章地址，非法则抛错。 */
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

/** 将日期按东八区格式化为 YYYY-MM-DD HH:mm:ss，无效日期返回空串。 */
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

/** 抓取并解析 CSDN 文章正文：过滤图片与脚本、去重段落及速览标题，返回纯文字与元信息。 */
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

/** 归一化单条评论并递归处理子回复，folded 标记是否为折叠评论。 */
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

/** 请求 CSDN 评论列表接口，fold 为 unfold/fold 控制展开或折叠评论。 */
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

/** 获取展开评论并在首页合并折叠评论，去重归一化后返回分页结果。 */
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

/** 从文章链接中提取数字文章 ID，解析失败返回空串。 */
function getArticleIdFromUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''))
    return (parsed.pathname.match(/\/article\/details\/(\d+)/) || [])[1] || ''
  } catch {
    return ''
  }
}

/** 带缓存的正文加载，实时抓取失败时回退内置正文快照。 */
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

/** 带缓存的评论加载，实时抓取失败时回退内置评论快照。 */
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

/** 创建 Vite 中间件工厂，将 /api/* 请求分发到对应处理逻辑。 */
export function createCsdnMiddleware() {
  /** 实际的 HTTP 请求分发中间件：校验方法、路由各 API 并统一处理异常。 */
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
