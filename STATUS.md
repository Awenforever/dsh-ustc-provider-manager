# 状态（2026-11-22 01:00 +0800）

## 已完成并在 VM 真机验证

| 项 | 证据 |
|---|---|
| 进程内 LLM 适配器契约 | 探针实测方法序列：providerInfo / providerRetryPolicy / listModels / resolveModel / prepareCall→{model,stream} |
| 请求携带会话身份 | `stream(options)` 含 `sessionId`，内部调用另带 `purpose`（如 session-title） |
| 明文 HTTP 本地端点 | 已否决（echo 收不到任何请求；HTTPS 正常） |
| 池核心 | 16/16 单测（并发原子性、wall、TTW、冷却、权重、粘性、RPM、undefined-limit 回归） |
| 5 把真实 key 并发均衡 | 6 并发 → wmw:2 / wjh:1 / lja:1 / lxy:1 / flh:1，6/6 成功（1.5s） |
| 额度墙（ratio ≥ 0.9） | lja 注入 0.95 → 8 并发全部避开它，8/8 成功 |
| 近墙（TTW）迁移 | lja used 50→95/limit 100 → ttw≈233ms → eligible=near-wall；4 并发全部避开 |
| 429 冷却 | lxy 冷却 + lja 近墙 → 4 并发只用 wmw/wjh/flh，4/4 成功 |
| 端到端对话 | 真实会话经 ustc-lb 完成（9s），流式文本正常渲染 |

## VM 测试专线（重要）

VM 到 `api.llm.ustc.edu.cn`（114.214.240.204）443 不通，但 invictus 可达。方案：
1. invictus 起 TCP 透传：`192.168.231.1:443 → 114.214.240.204:443`（TLS 原样）
2. VM hosts 加 `192.168.231.1 api.llm.ustc.edu.cn`（已备份 `.bak-lb-*`）

## 尚未完成

- 客户端 UI：号池设置分区（增删 key、状态、测试）+ 卡片
- 配置自举：从现有 5 个 provider 自动迁移 key
- 破坏性升级矩阵：旧版→新版、回滚、共存、npm 1.1.59 升级路径
- npm 发布与 invictus 安装（需用户批准）

## 已知实现细节

- `credentials.resolve()` 返回 `{ value, source }`
- 插件 bundle patch 必须是 `- insert:` 形式，且 `dsh.bundle.patch` 指向的 YAML 必须是顶层数组
- profile 插件无法 `import '@deepseek-ai/dsh-llm'`，只能鸭子类型
- 适配器模型元数据：catalog 与 exact 两种形状，exact 用 `context.contextWindow`、`defaultMaxTokens`、`reasoning.efforts`
