# 参考站点视觉规格与素材来源

核对日期：2026-10-23。参考站点：[天工工作台](https://www.skyproduction.cn/)。

仅读取站点公开 HTML、CSS 和 JavaScript 文本以辨认布局及图标，不执行下载的脚本，不调用站点后台接口，不复制登录状态。根据用户确认，首版去掉四张视频示例卡、会员、积分和社区。

## 公开资源依据

- 页面入口：`https://www.skyproduction.cn/`
- 全局样式：`https://static.skyproduction.cn/frontend/skyproduction-web/prod/assets/index-B_b_1I5M.css`
- 首页组件：`https://static.skyproduction.cn/frontend/skyproduction-web/prod/assets/index-C5Q_sHV1.js`
- 首页样式：`https://static.skyproduction.cn/frontend/skyproduction-web/prod/assets/index-CfzyXSv4.css`
- 工作台布局：`https://static.skyproduction.cn/frontend/skyproduction-web/prod/assets/workbench-layout-B9bug4tt.js`
- 图标集合：`https://static.skyproduction.cn/frontend/skyproduction-web/prod/assets/index-Bos4PVCX.js`

## 布局与颜色

- 侧栏宽度 `218px`，左右内边距 `12px`，底部内边距 `8px`，背景 `#131313`，右边框 `0.5px solid #343435`。
- 侧栏品牌区高度 `50px`，图标 `28px`，图标与文本间隔 `8px`，品牌文本 `16px`、字重 `600`。
- 新建画布按钮最小高度 `34px`，上外边距 `8px`，下外边距 `16px`，圆角 `8px`，背景 `#fdfbfc`，文字 `#0b080b`。
- 导航按钮内边距 `8px`、图文间距 `8px`、图标 `20px`、字号 `14px`、行高 `22px`。选中背景 `#2b2b2b`，普通文字 `#cccacb`。
- 顶栏高度 `50px`，背景 `#0b080b`，左内边距 `12px`、右内边距 `24px`。
- 主体背景 `#0b080b`；内容左右内边距 `24px`；居中内容最大宽度 `1180px`；区域垂直间距 `40px`。
- 主文字 `#fdfbfc`，次级文字 `#cccacb`，说明文字 `#a1a0a3`，边框 `#343435`，普通卡片底色 `#131313`。
- 页面主标题 `32px`、字重 `500`、行高 `1.4`；区域标题 `18px`、字重 `500`、行高 `1.6`。

## 主画布卡片

原站在桌面端使用 `minmax(280px,403px)` 主卡片列；卡片最小高度 `348px`（窄屏 `332px`），圆角 `16px`，边框 `1px solid #343435`，背景 `#121212`。

发光内阴影：

```css
box-shadow:
  0 0 30px 0 rgba(255, 255, 255, 0.40) inset,
  0 0 30px 5px rgba(255, 255, 255, 0.40) inset;
```

卡片内容左右内边距 `32px`，纵向居中；画布图标 `28px`，与文案间隔 `12px`；文案最大宽度 `340px`，字号 `32px`、字重 `500`、行高 `1.4`；进入按钮上外边距 `32px`、最小高度 `34px`、圆角 `8px`、左右内边距 `12px`。

原站点阵以 `23px` 为间距、圆点半径 `1px`，基础白色透明度 `0.18`。可用 CSS 径向渐变保留静态视觉；原站另有鼠标附近点阵动画。

## Agent 工具卡片

桌面端每行四列，列间距 `8px`、行间距 `8px`，区域标题与卡片间距 `16px`。卡片最小高度 `145px`，内边距 `20px`，圆角 `16px`，内容上下分布。图标 `24px`；工具类型标签右上对齐；主标题 `16px`、字重 `500`、行高 `1.4`；说明 `12px`、行高 `1.4`，单行省略。

```css
border: 1px solid transparent;
background:
  linear-gradient(#131313, #131313) padding-box,
  linear-gradient(135deg, #ffffff80, #ffffff0d 21.7976%, #ffffff4d) border-box;
box-shadow: inset 4px 0 16px #ffffff26;
```

悬停时内阴影增强为 `inset 0 0 10px #fff3, inset 0 0 40px #ffffff47`。原站边框另有四秒旋转渐变动画；实现时尊重 `prefers-reduced-motion`。

`NEW` 标签为 `linear-gradient(90deg, #f0ff94, #74ff53)`，文字 `#0b080b`，字重 `700`，字号 `12px`，圆角 `4px`。

## 本地 SVG 素材

18 个 SVG 从公开图标集合中按名称提取，保存在 `public/reference/`，详细来源见 `public/reference/sources.json`。没有下载或存储视频。

- 画布：`ic-canvas.svg`。品牌标识已改为巨豹自有商标：界面使用 `public/assets/jubao-logo.png`（192px），网页图标使用 `public/assets/jubao-favicon.png`（64px），不再使用参考站 Logo。
- 导航及操作：`ic-home-fill.svg`、`ic-project-fill.svg`、`ic-assets-fill.svg`、`ic-trash.svg`、`ic-add.svg`、`ic-question-mark-circle.svg`、`ic-right.svg`、`ic-chevron-right.svg`、`ic-book-open-fill.svg`。
- AI 视频生成：`ic-home-video-color.svg`。
- AI 分镜图：`ic-home-pic-color.svg`。
- 剧本拉片：`ic-home-video-parse-color.svg`。
- Agent 自主创作：`ic-home-agent-color.svg`。
- 剧本评分：`ic-home-script-scoring-color.svg`。
- 小说转剧本：`ic-home-novel-color.svg`。
- 剧本翻译：`ic-home-script-color.svg`。
- 短剧质检：`ic-home-video-qc-color.svg`。

素材保留原始 `viewBox`。单色 SVG 根节点设置 `color="#fdfbfc"`，作为 `img` 展示时无需依赖外部 CSS；彩色图标保留原站渐变。
