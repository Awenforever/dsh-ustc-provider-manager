# B 阶段试点方案（invictus，受控）

> 前提：A 阶段审计门连续三轮无高危（见 `AUDIT.md` 台账）。未满足前不得执行本文任何一步。

## 0. 边界

- **默认模型不变**：试点期间 `agent-default-model` 保持用户当前值，只手动选号池验证。
- 切默认必须经用户明确批准，且熔断与回滚演练都通过。
- 安装/卸载只走宿主接口（设置 → 插件，或 `dsh plugin --profile desktop ...`），不手改 profile、不覆盖 `node_modules`。
- 用 `dsh plugin` 前先确认没有运行中的会话；有则推迟并记录。

## 1. 安装（不动默认模型）

1. `npm pack` 出 tarball，记录文件名与 sha256。
2. 确认当前 `agent-default-model` 的值并存档（回滚要用）。
3. `dsh plugin --profile desktop add <tgz>`。
4. 打开 设置 → USTC 号池，确认：版本号正确、Key 列表非空、每把 key 有窗口用量。
5. 发一个**新会话**，模型手动选 `ustc-lb / deepseek-flash`，确认能正常回答、工具调用可用。

## 2. 验证清单（每项都要亲手看到结果）

| 项 | 期望 | 怎么看 |
|---|---|---|
| 新会话分号 | 两个新会话拿到不同 key | `/state` 的 `admission` + key 的 `served` |
| 子 agent 换号 | 子 agent 用另一把 key | 同上，scope 不同 |
| 多轮粘性 | 同一会话连续多轮用同一 key | `sticky` 计数与 `served` 增量 |
| 撞墙迁移 | 某窗口接近 90% 时自动换 key，用户无感 | `/state` 的 `migration` 字段 |
| 并发上限 | 同时请求不超过 `concurrency` | `/state` 每把 key 的 `inflight` |
| 额度可见 | 卡片显示 3h/12h/24h 与 key 名并发色 | 侧栏卡片 |

## 3. 熔断演练

1. 用一把临时错 key（或把某把 key 的凭据临时改错）触发连续失败。
2. 确认熔断触发：`/state.fuse.stage === "blocked"`，请求返回 `LB_TRIPPED` 且带 retryAfter。
3. 等冷却结束后确认半开探针成功、`stage === "pass"`、`failures === 0`。
4. 恢复原凭据。

## 4. 回滚演练

1. `scripts/rollback-default-model.ps1 -Provider <原直连 provider> -DryRun` 看会改哪些层。
2. 实跑一次，确认 `agent-default-model` 回到原值、模型保持原值。
3. 确认会话仍能工作（直连 provider）。
4. 本次试点**默认模型本就没改**，所以这一步是为了证明回滚可用，而不是真要回滚。

## 5. 切默认（需用户批准）

只有在 1–4 全部通过、且用户明确同意后才执行。

## 6. 出问题时的最短回滚

```
dsh plugin --profile desktop remove dsh-ustc-provider-manager
```

插件移除后会话回到 profile 原本的 provider；若默认模型曾被改过，用 `rollback-default-model.ps1` 恢复。

## 产品形态：号池作为普通 provider（2026-11-27 用户指令）

目标：`ustc-lb` 成为模型配置页里**一条普通 provider**，聊天中可像任何 provider 一样切换；
设置页保留独立的「USTC 号池」页面管理各把 key，并提供「从现有 provider 一键导入 ustc key」。

### 为什么现在做不到

宿主 `dsh-llm-pi-ai` 的 `Config.providers` 是 `{ id: profile }`；同一个路由 id 只能有一个提供者。
本插件通过 `ctx.llm.registerAdapter(['ustc-lb'], adapter)` 提供该路由，如果同时写入 `providers['ustc-lb']`，
pi-ai 也会去注册同一路由，宿主会以重复路由拒绝（历史上表现为 `DUPLICATE_ADAPTER` 掉整组）。
所以当前实现改成「每把 key 一条 `ustc-<id>` 行」，`ustc-lb` 故意不落行。

### 推荐路径 A：本地兼容端点

1. 插件在自身 `webServer` 上暴露 OpenAI 兼容端点（如 `/plugins/dsh-ustc-provider-manager/v1`），
   由它完成选 key、重试、熔断、额度墙；
2. 写一条 `providers.ustc-lb`，`baseURL` 指向上面的本地端点，`apiKeyEnv` 指向一个插件自管的本地令牌；
3. 协议、`max_tokens`、`effort`、流式、工具调用等全部交给 pi-ai 原生路径处理。

需要额外解决：本地端点的鉴权（只用 Host/peer 守卫不够，因为 pi-ai 是以本机身份调用）、
SSE 透传与错误映射、以及「一键导入」时的凭据迁移（provider 的 `apiKeyEnv` → 号池 ref）。

### 参数语义待确认

`max_tokens` 与推理强度是请求级参数，通常应原样透传给上游；若用户指的是「每把 key 支持的模型与上限不同」，
则属于 `models` / `modelOverrides` 的配置范围。落地前需确认，避免把请求级参数错做成 key 级配置。
