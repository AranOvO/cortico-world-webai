# Changelog

## 0.1.4

发布准备：补 README、CHANGELOG、LICENSE，补 npm 元数据（`license`、`author`、`repository`、`os`、`engines`），去掉 `private`，声明市场标签。

## 0.1.3

- 修面板加载失败：`ctx.ui.section()` 返回的是标题节点，不是 `{ el, body }`，之前按后者 append 导致整个面板挂载抛错。
- 面板改两段渲染：先用 `state` 把站点画出来，再等 `sites` 回填登录状态，不再空白几十秒。
- 站点状态并行探测，每次用独立标签页，查完即关。

## 0.1.2

- DeepSeek 改走站点接口：PoW + `/api/v0/chat/completion`，支持多轮承接与带图提问，不再依赖点击页面。
- 修复 SSE 分片解析：`response/fragments/-1/content` 的正则漏掉负号，导致分片丢字。
- 答案过滤掉「由 AI 生成，请仔细甄别」这类免责声明。

## 0.1.1

- 发送链路重写：按位置找发送按钮，逐个候选尝试（真鼠标点击 → 页面内派发 → 回车），发送前清空输入框。
- 登录墙识别：`from_logout=1`、可见对话框、页面尾部文案三路判断。

## 0.1.0

首个可用版本：CDP 驱动 Edge，支持 DeepSeek / 豆包 / Kimi / ChatGPT / Gemini 五个站点，带登录状态检查、面板试问与历史记录。
