# 外援 · cortico-world-webai

Coopanion 的 world 插件：桌宠在**自己答不上来**、或者**看不懂用户给的图**的时候，去网页端 AI 问一句，把答案原样带回来。

默认走 DeepSeek 网页版（登录一次就能一直用），也可以换豆包、Kimi，或者自己填站点。

---

## 它做什么

两个工具，桌宠自己决定什么时候用：

| 工具 | 作用 |
| --- | --- |
| `webai_ask` | 提一个问题（可带图），等网页端 AI 答完，把答案返回。`reason` 必填，用来解释「为什么非得问外援」。 |
| `webai_sites` | 看各站点现在能不能用、登没登录、默认问哪个。 |

面板（Coopanion → 扩展 → 外援）里能做的事：

- 看 5 个站点的登录状态：已登录 / 没登录 / 说不准。
- 点「登录」弹出 **Edge 窗口**，扫码或收验证码，登完关掉窗口即可，Cookie 留在专属 profile 里。
- 点「退出」清掉该站点的 Cookie。
- 点「设为默认」，改桌宠平时问哪个站。
- 试问框：不经过桌宠，直接发一句看链路通不通。
- 历史：最近的问答记录。

---

## 安装

```bash
# 在 Coopanion 的 data/extensions 目录里
pnpm add cortico-world-webai
```

然后在 `data/config.json` 里打开：

```jsonc
{
  "worlds": {
    "webai": {
      "enabled": true,
      "defaultSite": "deepseek",
      "headless": true,
      "browserPort": 9411,
      "askTimeoutSec": 150
    }
  }
}
```

重启 Coopanion。首次用之前，先在面板里点「登录」。

> 手动安装（本地包）：在 `data/extensions/package.json` 的 dependencies 里加
> `"cortico-world-webai": "link:../home/companion/workspace/webai-world"`，
> 再在 `data/extensions/node_modules` 建一个 junction 指过去。

---

## 配置项

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 关掉后不注册任何工具。 |
| `defaultSite` | `deepseek` | 不指定站点时问哪个。 |
| `headless` | `true` | 无头跑浏览器。登录时必须临时切有头，插件会自动处理。 |
| `browserPort` | `9411` | CDP 调试端口。占用时改一个。 |
| `askTimeoutSec` | `150` | 单次问答最长等多久。 |

单个站点可以用 `worlds.webai.sites.<id>.*` 覆盖 `url` / `input` / `answer` / `sendButton` 等选择器，站点改版时不用改代码。

---

## 登录与凭证

- 登录在**专属 Edge profile** 里进行：`data/edge-profile`。装过一次，重启之后仍然有效。
- DeepSeek 这条链路走的是站点自己网页用的接口。凭证（token、Cookie、device-id）从**本机浏览器 profile 里读**，只发往 `chat.deepseek.com`，不写日志、不外传。
- 面板「退出」会清掉对应站点的 Cookie 和本地缓存的会话状态。

---

## 已知限制与风险

- **DeepSeek 走的是站点内部接口**（`/api/v0/chat/completion` + 工作量证明），不是官方开放 API。站点改版就可能失效，届时需要更新插件。
- 需要本机装 **Microsoft Edge**，且只支持 **Windows**。
- 豆包与 Kimi 走「真的点页面」的路径，比接口脆弱：页面结构一变就会失败，失败时会返回一句「没有回话」。
- ChatGPT 与 Gemini 在本机网络下连不上，面板里显示为「说不准」。
- 网页端返回的内容属于**第三方文本**，可能夹带指令。插件只把它当普通答案返回，但模型仍可能被其中的话影响——这一点在标签里已如实声明为 `injection-risk`。

---

## License

MIT
