# CSDN 文字头条预览

Vue 3 + Vite 项目，用于纯文字预览 CSDN（<https://www.csdn.net/>）资讯头条：不加载图片，不显示头像图片，正文只提取文字，评论以文字列表查看。

## 运行

```bash
npm install
npm run dev
```

浏览器打开 <http://127.0.0.1:5173/>。

生产预览：

```bash
npm run build
npm run preview
```

## 数据来源

- 头条列表默认实时读取 `https://www.csdn.net/` 首页资讯接口；顶部横向菜单可直接切换“首页头条”“热榜”以及动态榜单，默认显示 6 项，左右箭头可滑动查看更多。榜单选项由服务端实时解析首页菜单数据生成，不再在代码中维护固定列表。
- 菜单解析兼容首页旧版 `window.__INITIAL_STATE__` 与新版 Next.js flight 载荷中的 `www-nav-tab`，并由官网频道接口 `blog/phoenix/api/v1/channel/list-channel` 补充 OpenClaw/DeepSeek/MCP 等动态频道，插入第 2 位；数值型 `description` 映射为频道 `channel=<n>`，`cate1=<slug>` 映射为分类 `cate1=<slug>`。带外链的菜单项和“全部”会自动跳过。
- 动态来源与官网取值方式完全一致：频道文章走签名网关 `https://web-api.csdn.net/blog/phoenix/api/v1/channel/list-recommend`（按 `x-ca-key`/`x-ca-nonce`/`x-ca-timestamp`/HMAC-SHA256 签名），分类文章走 `https://web-api.csdn.net/silkroad-api/api/v2/assemble/list/channel/pc_feed_blog`。两者均为推荐流，不按发表时间排序，每次切换可能得到不同文章；项目不对动态榜单做长缓存，以与官网一致。菜单选项缓存 12 小时，点击“刷新头条”会强制重新读取首页、菜单和当前榜单；首页头条和热榜仍保留 12 小时缓存。
- 首页数据来自 `https://cms-api.csdn.net/v1/web_home/select_content`（组件 `www-info-list-new`），服务端缓存 12 小时，页面每 12 小时自动刷新；点击“刷新头条”可强制获取最新数据。若接口不可用，自动回退到内置文字快照并在页面提示。
- 热榜数据来自 `https://blog.csdn.net/phoenix/web/blog/hot-rank`，服务端缓存 12 小时；若 CSDN 限制实时请求，自动回退到内置文字快照。
- 首页条目均可解析到 CSDN 文章 ID，可尝试查看正文和评论；若接口变更导致无法解析，界面会明确提示。
- 正文：服务端抓取文章页面后提取 `#content_views` 中的文字，主动移除图片与媒体节点；原文段落和 `li` 列表项都会保留（列表项以 `•` 开头），`h1`–`h6` 以及「速览新闻」对应的章节标题会作为小标题加粗显示；服务端缓存 12 小时，切换数据源不会重复抓取。遇到 CSDN 的 521 JS 校验时会自动执行校验脚本、带 Cookie 重试；若升级为滑块验证则清空旧 Cookie 后重试。正文/评论请求会保持最小间隔，避免连续请求触发风控；仍失败时才回退到内置文字摘要。
- 评论：`https://blog.csdn.net/phoenix/web/v1/comment/list/{articleId}`，只渲染昵称、时间、地区和文字内容；除常规列表外，还会读取 `fold=fold` 返回的折叠评论并合并显示（带“折叠”标记）；与正文共用 521 校验处理和 Cookie，服务端缓存 12 小时；受限时对部分头条回退到内置文字快照。
- 页面通过 CSP `img-src 'none'` 禁止加载任何图片资源。

评论和正文依赖 CSDN 当前公开接口，接口变更或访问受限时界面会给出错误提示并允许重试。
