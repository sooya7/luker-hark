# Auto Retry & RPM Limit（SillyTavern 扩展）

生成请求出错时自动识别并重试，同时可以限制每分钟请求数（RPM）。

## 能识别哪些错误

| 情况 | 例子 |
|---|---|
| HTTP 错误状态码 | 429、500、502、503、504、529… |
| ST 把上游错误包成 200 + `error` | `{"error":{"message":"Too Many Requests"}}`（ST 对 OpenAI 兼容源的非流式请求就是这样返回的，原始状态码会丢） |
| 流式开头就报错 | `data: {"error":{...}}` |
| **中转把错误当成正常回复**（直接显示在聊天框里） | `Custom OpenAI endpoint failed with status 429: No capacity available for model ...` |
| 空回复 | 内容为空、只有 `[DONE]`、Gemini 被拦截无候选 |
| 只有思维链 | 回复结束时只有 reasoning / thinking（或正文开头未跟正文的 `<think>` 块），没有正文。开启后流式会等正文出现才放行 |
| 网络错误 | 连不上、断开 |
| 超时（可选） | 流式多少秒没出第一个字 / 非流式多少秒没响应 |

不会重试：无效 key / 401 / 额度用尽（insufficient_quota）/ 上下文超长等重试也没用的错误（名单可改）。

文字里带的等待时间会被采用：`reset after 14s`、`Please retry in 3.5s`、Gemini 的 `retryDelay`、`Retry-After` 头（最长 120 秒）。

## RPM 限速

按 60 秒滑动窗口计数，**重试也算一次请求**。满了就排队，右上角显示倒计时；0 表示不限速。

## 安装

把整个文件夹放到 `SillyTavern/data/default-user/extensions/st-auto-retry`（需要包含 `manifest.json`、`index.js`、`core.js`、`style.css`），刷新页面。
设置在「扩展」面板里的「自动重试 / RPM 限速」。

也可以在 ST 的「扩展 → 安装扩展」里填：`https://github.com/sooya7/st-auto-retry`

## 工作方式

在前端包装 `window.fetch`，只拦截文本生成接口：

- `/api/backends/chat-completions/generate`
- `/api/backends/text-completions/generate`
- `/api/backends/kobold/generate`
- `/api/novelai/generate`

默认**只对正文生效**（发送、重新生成、滑动、继续、代写）：其它扩展和脚本在后台发的生成请求（记忆总结、填表、JS-Slash-Runner 脚本等）原样放行，不重试、不计入 RPM、不弹提示。
Chat Completion 按请求体里的生成类型判断（`quiet` 或没有 `type` 的算后台）；其它接口的请求体没有类型，按“当前是否正在生成正文”近似判断。
在设置里关掉「只对正文生效」后，ST 本体和其它扩展发的生成请求都会经过它，ST 只会拿到最终那次结果。

流式请求会先预读开头（默认 100 字）判断是不是报错，确认正常后原样放行，打字机效果不受影响。
点「停止」会立刻取消等待中的重试。

判定顺序：不重试关键词 → 重试关键词 / 重试状态码 → 不重试状态码 → 模式（默认「除排除项外都重试」）。

## 测试

```bash
npm test                       # 纯逻辑单元测试（Node 18+）

# 实机测试：假上游 + 隔离数据目录的 ST，不影响自己的聊天记录
node test/mock-upstream.mjs 5055
node <ST目录>/server.js --dataRoot ./.st-test-data --port 8123 --listen false --browserLaunchEnabled false
python test/e2e.py             # 需要 playwright
```

## License

MIT
