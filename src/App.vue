<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { getArticle, getAuthorArticles, getComments, getHeadlines } from './api.js'

const sourceOptions = ref([])

const headlines = ref([])
const sourceInfo = ref(null)
const listLoading = ref(false)
const manualRefreshing = ref(false)
const listError = ref('')
const query = ref('')
const activeId = ref('')
const dataMode = ref('home')
const authorView = ref(null)
const authorLoading = ref(false)
const AUTHOR_PAGE_SIZE = 20

const article = ref(null)
const articleLoading = ref(false)
const articleError = ref('')
const comments = ref(null)
const commentsLoading = ref(false)
const commentsError = ref('')
const commentPage = ref(1)
const commentSize = 20

const AUTO_REFRESH_INTERVAL = 12 * 60 * 60 * 1000

let articleRequest = 0
let commentsRequest = 0
let authorRequest = 0
let refreshTimer = null
let lastAutoRefresh = 0

const filteredHeadlines = computed(() => {
  const keyword = query.value.trim().toLowerCase()
  if (!keyword) return headlines.value
  return headlines.value.filter((item) =>
    `${item.title} ${item.author}`.toLowerCase().includes(keyword),
  )
})

const activeHeadline = computed(
  () => headlines.value.find((item) => item.id === activeId.value) || null,
)

const authorUsername = computed(() => {
  const item = activeHeadline.value
  if (!item) return ''
  const match = String(item.url || '').match(
    /^https?:\/\/blog\.csdn\.net\/([A-Za-z0-9_.-]+)\/article\/details\/\d+/,
  )
  return match ? match[1] : ''
})

const sourceLabel = computed(() => {
  const source = sourceInfo.value?.source || ''
  if (source === 'home-live') return '首页实时'
  if (source === 'home-snapshot') return '首页快照'
  if (source === 'live') return '热榜实时'
  if (source === 'snapshot') return '热榜快照'
  if (source === 'author') return `${authorView.value?.author || '作者'}文章`
  const option = sourceOptions.value.find((item) => item.mode === dataMode.value)
  if (option && source.endsWith('-live')) return `${option.label}实时`
  if (option && source.endsWith('-snapshot')) return `${option.label}快照`
  return '连接中'
})

const sourceClass = computed(() => {
  const source = sourceInfo.value?.source || ''
  if (source.startsWith('home')) return 'home'
  if (source === 'author') return 'live'
  if (source === 'live' || source.endsWith('-live')) return 'live'
  if (source === 'snapshot' || source.endsWith('-snapshot')) return 'snapshot'
  return 'loading'
})

const periodText = computed(() => formatPeriod(sourceInfo.value?.period) || '最近更新')

const noticeText = computed(() =>
  [sourceInfo.value?.sourceNotice, sourceInfo.value?.notice].filter(Boolean).join(' '),
)

const listCountLabel = computed(() => {
  if (!authorView.value) return `共 ${headlines.value.length} 条`
  const total = authorView.value.total
  return total > headlines.value.length
    ? `已加载 ${headlines.value.length} / ${total} 篇`
    : `共 ${headlines.value.length} 篇`
})

const canLoadMore = computed(
  () => !!authorView.value && authorView.value.page < authorView.value.pageCount,
)

const refreshLabel = computed(() => {
  if (listLoading.value || authorLoading.value || manualRefreshing.value) return '加载中'
  return authorView.value ? '刷新文章' : '刷新头条'
})

const sourceMenuOptions = computed(() => [
  { mode: 'home', label: '首页头条' },
  { mode: 'hot', label: '热榜' },
  ...sourceOptions.value,
])

const sourceTrack = ref(null)
const canScrollLeft = ref(false)
const canScrollRight = ref(false)

function updateSourceScrollState() {
  const track = sourceTrack.value
  if (!track) return
  canScrollLeft.value = track.scrollLeft > 1
  canScrollRight.value = track.scrollLeft + track.clientWidth < track.scrollWidth - 1
}

function scrollSources(direction) {
  const track = sourceTrack.value
  if (!track) return
  const item = track.querySelector('.source-item')
  const step = item ? item.offsetWidth + 4 : track.clientWidth
  track.scrollBy({ left: direction * step, behavior: 'smooth' })
}

function handleSourceWheel(event) {
  const track = sourceTrack.value
  if (!track || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return

  const maxScroll = track.scrollWidth - track.clientWidth
  if (maxScroll <= 0) return

  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? track.clientWidth : 1
  const target = Math.max(0, Math.min(maxScroll, track.scrollLeft + event.deltaY * unit))
  if (target === track.scrollLeft) return

  event.preventDefault()
  const previousBehavior = track.style.scrollBehavior
  track.style.scrollBehavior = 'auto'
  track.scrollLeft = target
  track.style.scrollBehavior = previousBehavior
}

watch(sourceMenuOptions, () => nextTick(updateSourceScrollState))

async function loadHeadlines(force = false) {
  if (authorView.value) return
  if (force) {
    lastAutoRefresh = Date.now()
    resetHeadlineListScroll()
  }
  listLoading.value = true
  listError.value = ''
  try {
    const payload = await getHeadlines(force, dataMode.value)
    const nextSources = Array.isArray(payload.sources) ? payload.sources : []
    if (nextSources.length || !sourceOptions.value.length) sourceOptions.value = nextSources
    if (
      dataMode.value !== 'home' &&
      dataMode.value !== 'hot' &&
      nextSources.length &&
      !nextSources.some((item) => item.mode === dataMode.value)
    ) {
      dataMode.value = 'home'
    }
    headlines.value = payload.items || []
    sourceInfo.value = payload
    if (!headlines.value.some((item) => item.id === activeId.value)) {
      activeId.value = headlines.value[0]?.id || ''
    }
    if (activeId.value) await selectHeadline(activeHeadline.value || headlines.value[0])
  } catch (error) {
    listError.value = error.message || '加载头条失败'
  } finally {
    listLoading.value = false
  }
}

async function refreshManually() {
  if (listLoading.value || authorLoading.value || manualRefreshing.value) return
  manualRefreshing.value = true
  try {
    if (authorView.value) await loadAuthorArticles(1, false, true)
    else await loadHeadlines(true)
  } finally {
    manualRefreshing.value = false
  }
}

function cancelAuthorRequest() {
  authorRequest += 1
  authorLoading.value = false
}

function retryList() {
  if (authorView.value) loadAuthorArticles(authorView.value.page, false, true)
  else loadHeadlines(true)
}

async function switchMode(mode) {
  if (!authorView.value && mode === dataMode.value) return
  if (authorView.value) cancelAuthorRequest()
  dataMode.value = mode
  authorView.value = null
  resetHeadlineListScroll()
  activeId.value = ''
  article.value = null
  comments.value = null
  await loadHeadlines()
}

async function openAuthorArticles() {
  const username = authorUsername.value
  if (!username || authorLoading.value) return
  authorView.value = {
    username,
    author: String(activeHeadline.value?.author || '').trim() || username,
    page: 1,
    pageCount: 1,
    total: 0,
  }
  query.value = ''
  await loadAuthorArticles(1)
}

async function loadAuthorArticles(page, append = false, force = false) {
  const view = authorView.value
  if (!view) return
  const current = ++authorRequest
  authorLoading.value = true
  listError.value = ''
  try {
    const payload = await getAuthorArticles(
      view.username,
      view.author,
      page,
      AUTHOR_PAGE_SIZE,
      force,
    )
    if (current !== authorRequest || authorView.value !== view) return
    const items = Array.isArray(payload.list) ? payload.list : []
    if (append) {
      const next = [...headlines.value]
      const seen = new Set(next.map((item) => item.id))
      for (const item of items) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        next.push(item)
      }
      headlines.value = next
    } else {
      headlines.value = items
      activeId.value = ''
      article.value = null
      comments.value = null
      resetHeadlineListScroll()
    }
    authorView.value = {
      ...view,
      page,
      pageCount: Number(payload.pageCount) || 1,
      total: Number(payload.total) || 0,
    }
    sourceInfo.value = {
      source: 'author',
      period: '全部文章 · 按发布时间',
      notice: '',
    }
    if (!headlines.value.some((item) => item.id === activeId.value)) {
      activeId.value = headlines.value[0]?.id || ''
    }
    if (activeId.value) await selectHeadline(activeHeadline.value || headlines.value[0])
  } catch (error) {
    if (current === authorRequest) listError.value = error.message || '加载作者文章失败'
  } finally {
    if (current === authorRequest) authorLoading.value = false
  }
}

async function exitAuthorView() {
  if (!authorView.value) return
  cancelAuthorRequest()
  authorView.value = null
  sourceInfo.value = null
  activeId.value = ''
  article.value = null
  comments.value = null
  await loadHeadlines()
}

function resetScroll() {
  nextTick(() => {
    window.scrollTo(0, 0)
    document.querySelector('.comments-area')?.scrollTo(0, 0)
  })
}

function resetHeadlineListScroll() {
  nextTick(() => {
    document.querySelector('.headline-list')?.scrollTo(0, 0)
  })
}

async function selectHeadline(item) {
  if (!item || item.id === activeId.value && article.value) return
  activeId.value = item.id
  resetScroll()
  comments.value = null
  commentsError.value = ''
  commentPage.value = 1
  await Promise.all([loadArticle(), loadComments(1)])
}

async function loadArticle() {
  const item = activeHeadline.value
  if (!item) return
  const current = ++articleRequest
  articleLoading.value = true
  articleError.value = ''
  article.value = null
  try {
    if (!item.url) throw new Error('该首页头条没有可关联的 CSDN 原文链接')
    const payload = await getArticle(item.url)
    if (current === articleRequest) article.value = payload
  } catch (error) {
    if (current === articleRequest) articleError.value = error.message || '正文加载失败'
  } finally {
    if (current === articleRequest) articleLoading.value = false
  }
}

async function loadComments(page = 1) {
  const item = activeHeadline.value
  if (!item) return
  const current = ++commentsRequest
  commentPage.value = page
  commentsLoading.value = true
  commentsError.value = ''
  try {
    const articleId = item.articleId || item.id
    if (!/^\d+$/.test(articleId)) {
      throw new Error('该首页头条没有可关联的 CSDN 文章 ID，暂不支持查看评论')
    }
    const payload = await getComments(articleId, page, commentSize)
    if (current === commentsRequest) comments.value = payload
  } catch (error) {
    if (current === commentsRequest) commentsError.value = error.message || '评论加载失败'
  } finally {
    if (current === commentsRequest) commentsLoading.value = false
  }
}

function changePage(page) {
  if (page < 1 || page > (comments.value?.pageCount || 1)) return
  loadComments(page)
}

function formatPeriod(value) {
  const text = String(value || '').trim()
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:-(\d{2}))?$/)
  if (!match) return text
  const [, year, month, day, hour] = match
  const date = `${year}年${Number(month)}月${Number(day)}日`
  return hour ? `${date} ${hour}:00` : date
}

function formatViews(value) {
  const text = String(value ?? '')
  if (!text) return '—'
  if (/w$/i.test(text)) return text
  const number = Number(text)
  return Number.isFinite(number) ? number.toLocaleString('zh-CN') : text
}

function headlineDate(item) {
  if (!item) return ''
  if (item.id === activeId.value && article.value?.date) return article.value.date
  return item.date || ''
}

function paragraphText(item) {
  return typeof item === 'string' ? item : item?.text || ''
}

function initial(name) {
  return Array.from(String(name || '').trim())[0]?.toUpperCase() || 'C'
}

function avatarStyle(name) {
  let hash = 0
  for (const char of String(name || '')) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  }
  return { '--avatar-hue': String(hash % 360) }
}

function autoRefresh() {
  if (document.hidden || listLoading.value) return
  if (Date.now() - lastAutoRefresh < AUTO_REFRESH_INTERVAL) return
  lastAutoRefresh = Date.now()
  loadHeadlines()
}

function handleVisibilityChange() {
  if (!document.hidden) autoRefresh()
}

onMounted(() => {
  loadHeadlines()
  lastAutoRefresh = Date.now()
  refreshTimer = window.setInterval(autoRefresh, AUTO_REFRESH_INTERVAL)
  document.addEventListener('visibilitychange', handleVisibilityChange)
  window.addEventListener('resize', updateSourceScrollState)
  nextTick(updateSourceScrollState)
})

onUnmounted(() => {
  window.clearInterval(refreshTimer)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  window.removeEventListener('resize', updateSourceScrollState)
})
</script>

<template>
  <div class="app-shell">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark">C</div>
        <div class="brand-text">
          <h1>CSDN 文字头条</h1>
          <p>www.csdn.net · 仅文字预览 · 不加载图片</p>
        </div>
      </div>
      <div class="top-actions">
        <div class="source-nav" role="group" aria-label="榜单切换" @wheel="handleSourceWheel">
          <button
            class="source-arrow left"
            type="button"
            aria-label="向左滑动榜单"
            :disabled="!canScrollLeft"
            @click="scrollSources(-1)"
          >
            ‹
          </button>
          <div
            ref="sourceTrack"
            class="source-track"
            @scroll="updateSourceScrollState"
          >
            <button
              v-for="option in sourceMenuOptions"
              :key="option.mode"
              class="source-item"
              :class="{ active: dataMode === option.mode }"
              type="button"
              :aria-pressed="dataMode === option.mode"
              @click="switchMode(option.mode)"
            >
              {{ option.label }}
            </button>
          </div>
          <button
            class="source-arrow right"
            type="button"
            aria-label="向右滑动榜单"
            :disabled="!canScrollRight"
            @click="scrollSources(1)"
          >
            ›
          </button>
        </div>
        <span class="source-badge" :class="sourceClass">
          {{ sourceLabel }}
        </span>
        <button
          class="refresh-button"
          type="button"
          title="每 12 小时自动刷新，点击立即刷新"
          :disabled="listLoading || authorLoading || manualRefreshing"
          @click="refreshManually"
        >
          <span class="refresh-glyph">↻</span>
          {{ refreshLabel }}
        </button>
      </div>
    </header>

    <div v-if="noticeText" class="notice-bar">{{ noticeText }}</div>
    <div v-if="listError" class="error-bar">
      {{ listError }}
      <button type="button" @click="retryList">重试</button>
    </div>

    <main class="workspace">
      <section class="panel list-panel">
        <div class="panel-head">
          <div>
            <h2>{{ authorView ? `${authorView.author}的文章` : '资讯头条' }}</h2>
            <p>{{ periodText }} · {{ listCountLabel }}</p>
          </div>
          <button
            v-if="authorView"
            class="back-button"
            type="button"
            @click="exitAuthorView"
          >
            ← 返回榜单
          </button>
        </div>

        <label class="search-box">
          <span class="search-glyph">⌕</span>
          <input v-model="query" type="search" placeholder="搜索标题或作者" />
          <button v-if="query" type="button" aria-label="清空搜索" @click="query = ''">×</button>
        </label>

        <div v-if="listLoading && !headlines.length" class="skeleton-list">
          <div v-for="index in 8" :key="index" class="skeleton-item">
            <span class="skeleton-rank"></span>
            <span class="skeleton-line long"></span>
            <span class="skeleton-line short"></span>
          </div>
        </div>

        <ul v-else class="headline-list">
          <li
            v-for="(item, index) in filteredHeadlines"
            :key="item.id"
            class="headline-item"
            :class="{ active: item.id === activeId }"
          >
            <button
              class="headline-button"
              type="button"
              :aria-pressed="item.id === activeId"
              @click="selectHeadline(item)"
            >
              <span class="rank" :class="{ top: index < 3 }">{{ String(index + 1).padStart(2, '0') }}</span>
              <span class="headline-body">
                <span class="headline-title" :title="item.title">{{ item.title }}</span>
                <span class="headline-meta">
                  <span class="author-dot" :style="avatarStyle(item.author)">{{ initial(item.author) }}</span>
                  <span class="author-name">{{ item.author }}</span>
                  <template v-if="item.heat">
                    <span class="dot">·</span>
                    <span>热度 {{ item.heat }}</span>
                  </template>
                  <template v-else>
                    <span class="dot">·</span>
                    <span>{{ item.column || '首页头条' }}</span>
                  </template>
                  <template v-if="headlineDate(item)">
                    <span class="dot">·</span>
                    <span class="headline-date">{{ headlineDate(item) }}</span>
                  </template>
                </span>
                <span class="headline-stats">
                  <template v-if="item.heat || item.column === '作者文章'">
                    评论 {{ item.comments || 0 }} · 浏览 {{ formatViews(item.views) }} · 赞 {{ item.likes || 0 }}
                  </template>
                  <template v-else>来自 www.csdn.net 首页</template>
                </span>
              </span>
            </button>
          </li>
        </ul>

        <p v-if="!listLoading && !filteredHeadlines.length" class="empty-inline">
          {{ authorView ? '没有匹配的文章' : '没有匹配的头条' }}
        </p>

        <div v-if="canLoadMore" class="load-more">
          <button
            type="button"
            :disabled="authorLoading"
            @click="loadAuthorArticles(authorView.page + 1, true)"
          >
            {{ authorLoading ? '加载中…' : '加载更多' }}
          </button>
        </div>
      </section>

      <section class="panel detail-panel">
        <template v-if="activeHeadline">
          <div class="detail-head">
            <div class="detail-meta">
              <span class="author-dot large" :style="avatarStyle(activeHeadline.author)">
                {{ initial(activeHeadline.author) }}
              </span>
              <button
                v-if="authorUsername"
                class="author-link"
                type="button"
                :title="`查看 ${activeHeadline.author} 的全部文章`"
                @click="openAuthorArticles"
              >{{ activeHeadline.author }}</button>
              <span v-else>{{ activeHeadline.author }}</span>
              <template v-if="activeHeadline.heat">
                <span class="dot">·</span>
                <span>热度 {{ activeHeadline.heat }}</span>
              </template>
              <span class="dot">·</span>
              <a
                v-if="activeHeadline.url"
                :href="activeHeadline.url"
                target="_blank"
                rel="noopener noreferrer"
              >
                查看原文 ↗
              </a>
              <span v-else>首页条目 · 未提供原文链接</span>
            </div>

          </div>

          <div class="detail-body">
            <div class="content-area article-area">
              <div v-if="articleLoading" class="skeleton-article">
                <span v-for="index in 10" :key="index" class="skeleton-line"></span>
              </div>
              <div v-else-if="articleError" class="empty-state">
                <strong>正文暂时无法读取</strong>
                <p>{{ articleError }}</p>
                <button type="button" @click="loadArticle">重试</button>
              </div>
              <article v-else-if="article" class="article-text">
                <div class="article-subhead">
                  <span>{{ article.date || '时间未知' }}</span>
                  <span v-if="article.read">{{ article.read }}</span>
                  <span v-if="article.notice" class="snapshot-note">{{ article.notice }}</span>
                </div>
                <template v-for="(paragraph, index) in article.paragraphs" :key="index">
                  <h3 v-if="paragraph?.type === 'h'" class="article-subtitle">{{ paragraphText(paragraph) }}</h3>
                  <p v-else>{{ paragraphText(paragraph) }}</p>
                </template>
                <div class="end-mark">正文预览结束 · 已过滤全部图片</div>
              </article>
              <div v-else class="empty-state">正在准备正文…</div>
            </div>

            <aside class="content-area comments-area">
              <div class="comments-toolbar">
                <span>共 {{ comments?.total || 0 }} 条评论</span>
                <span v-if="comments?.notice" class="snapshot-note">{{ comments.notice }}</span>
                <button v-if="comments" type="button" @click="loadComments(commentPage)">重新加载</button>
              </div>

              <div v-if="commentsLoading" class="skeleton-article">
                <span v-for="index in 6" :key="index" class="skeleton-line"></span>
              </div>
              <div v-else-if="commentsError" class="empty-state">
                <strong>评论暂时无法读取</strong>
                <p>{{ commentsError }}</p>
                <button type="button" @click="loadComments(commentPage)">重试</button>
              </div>
              <div v-else-if="comments && comments.list.length" class="comment-list">
                <div v-for="comment in comments.list" :key="comment.id" class="comment-item">
                  <div class="comment-avatar" :style="avatarStyle(comment.author)">
                    {{ initial(comment.author) }}
                  </div>
                  <div class="comment-main">
                    <div class="comment-head">
                      <strong>{{ comment.author }}</strong>
                      <span v-if="comment.folded" class="comment-folded">折叠</span>
                      <span>{{ comment.time }}</span>
                      <span v-if="comment.region">{{ comment.region }}</span>
                    </div>
                    <p class="comment-text">{{ comment.content }}</p>
                    <div v-if="comment.likes" class="comment-likes">赞 {{ comment.likes }}</div>
                    <div v-if="comment.replies.length" class="reply-list">
                      <div v-for="reply in comment.replies" :key="reply.id" class="reply-item">
                        <strong>{{ reply.author }}</strong><template v-if="reply.replyTo"> 回复 <span class="reply-to">@{{ reply.replyTo }}</span></template><span v-if="reply.time" class="reply-time">· {{ reply.time }}</span>：{{ reply.content }}
                      </div>
                    </div>
                  </div>
                </div>
                <div class="pagination">
                  <button type="button" :disabled="commentPage <= 1" @click="changePage(commentPage - 1)">上一页</button>
                  <span>{{ commentPage }} / {{ comments.pageCount || 1 }}</span>
                  <button
                    type="button"
                    :disabled="commentPage >= (comments.pageCount || 1)"
                    @click="changePage(commentPage + 1)"
                  >
                    下一页
                  </button>
                </div>
              </div>
              <div v-else class="empty-state">这条头条还没有评论</div>
            </aside>
          </div>
        </template>

        <div v-else class="empty-state detail-placeholder">
          <strong>选择左侧头条</strong>
          <p>正文与评论都会以纯文字方式显示。</p>
        </div>
      </section>
    </main>

    <div v-if="manualRefreshing" class="refresh-overlay" role="status" aria-live="polite">
      <div class="refresh-card">
        <span class="refresh-spinner" aria-hidden="true"></span>
        <strong>正在刷新头条</strong>
        <p>正在重新获取最新内容…</p>
      </div>
    </div>
  </div>
</template>
