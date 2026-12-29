export const HOME_PERIOD = '2026-12-07'

export const HOME_SOURCE_URL = 'https://www.csdn.net/'

export const HOME_HEADLINES = [
  {
    id: 'home-1',
    articleId: '',
    title:
      '黄仁勋2028年离职概率升至近50%；腾讯致歉：取消对外部模型额度比例的限制；“B站空降助手”开源浏览器扩展宣布下架 | 极客头条',
    url: '',
    author: 'CSDN资讯',
    column: '极客头条',
    heat: '',
    comments: '0',
    views: '',
    likes: '',
  },
  {
    id: '171865766',
    articleId: '171865766',
    title:
      '入职即立项，40克的AI眼镜是怎么磨出来的？讯飞葛畅：在大厂里，我把自己当成创业者 | 万有引力',
    url: 'https://blog.csdn.net/tangxiaoyin/article/details/171865766',
    author: 'CSDN资讯',
    column: '万有引力',
    heat: '',
    comments: '3',
    views: '',
    likes: '',
  },
  {
    id: '171861607',
    articleId: '171861607',
    title: '智能体 2027 洞察：三个共识和五个反共识',
    url: 'https://blog.csdn.net/csdnnews/article/details/171861607',
    author: 'CSDN资讯',
    column: '资讯',
    heat: '',
    comments: '0',
    views: '',
    likes: '',
  },
  {
    id: '171850538',
    articleId: '171850538',
    title: '「自愿离职计划」启动！连IntelliJ IDEA的东家也开始调整团队了',
    url: 'https://blog.csdn.net/csdnnews/article/details/171850538',
    author: 'CSDN资讯',
    column: '资讯',
    heat: '',
    comments: '0',
    views: '',
    likes: '',
  },
  {
    id: '171850367',
    articleId: '171850367',
    title:
      '每天花1300美元调用Claude，竟被Anthropic突然封禁！AI公司“喊冤”：代码和日志都可以给，可解释一周无人回应',
    url: 'https://blog.csdn.net/csdnnews/article/details/171850367',
    author: 'CSDN资讯',
    column: '资讯',
    heat: '',
    comments: '0',
    views: '',
    likes: '',
  },
  {
    id: '171849822',
    articleId: '171849822',
    title: '突发！OpenAI、Anthropic、Google等8大科技巨头联合呼吁：加快升级加密技术',
    url: 'https://blog.csdn.net/csdnnews/article/details/171849822',
    author: 'CSDN资讯',
    column: '资讯',
    heat: '',
    comments: '0',
    views: '',
    likes: '',
  },
  {
    id: '171849103',
    articleId: '171849103',
    title:
      '黄仁勋：英伟达重视继任计划，无指定继承人；微信完成iPhone Duo适配，告别大黑边；小鹏人形机器人定价将超30万元 | 极客头条',
    url: 'https://blog.csdn.net/weixin_39786569/article/details/171849103',
    author: 'CSDN资讯',
    column: '极客头条',
    heat: '',
    comments: '0',
    views: '',
    likes: '',
  },
  {
    id: '171805872',
    articleId: '171805872',
    title:
      '做了15年PHP框架，Laravel用两个月推出Rust版，性能暴涨18倍！创始人发问：2027年还有多少新项目会选择PHP？',
    url: 'https://blog.csdn.net/csdnnews/article/details/171805872',
    author: 'CSDN资讯',
    column: '资讯',
    heat: '',
    comments: '0',
    views: '',
    likes: '',
  },
  {
    id: '171805806',
    articleId: '171805806',
    title: '“逐行手搓代码的时代已经过去！”微软高管：学习编程语法可能不再那么重要',
    url: 'https://blog.csdn.net/csdnnews/article/details/171805806',
    author: 'CSDN资讯',
    column: '资讯',
    heat: '',
    comments: '0',
    views: '',
    likes: '',
  },
]

/** 返回内置首页头条文字快照，补齐排名与周期字段（用于实时接口不可用时的降级展示）。 */
export function getHomeHeadlines() {
  return HOME_HEADLINES.map((item, index) => ({
    ...item,
    rank: index + 1,
    period: HOME_PERIOD,
  }))
}
