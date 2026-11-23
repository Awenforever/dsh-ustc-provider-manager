# 额度墙前的迁移策略（用户需求，由实现方定义"即将撞墙"）

## 目标

对话不要因为当前 key 撞额度墙而中断；同时不要提前太久浪费额度。两者冲突时优先"不中断"，
但只在**必要**的最后窗口内迁移。

## 定义

对每把 key、每个窗口（3h/12h/24h）维护：

- `used` / `limit`（来自 quota 快照，30s 一次）
- `ratio = used / limit`
- `burnRate = d(used)/dt`（用最近 10 分钟的两点差分，带指数平滑）
- `ttw = (limit - used) / burnRate`（time-to-wall，秒）

**"即将撞墙"判定**（满足任一即迁移）：

1. `ratio >= 0.90` —— 绝对下限，与 pool 的 wallFraction 一致；
2. `ttw <= lookahead`，其中
   `lookahead = max(90s, 3 × p95(requestLatency) + 上次重试耗时)`
   —— 留出"当前请求 + 1 次重试 + 一次模型往返"的余量；
3. 收到 `QUOTA`/`RATE_LIMIT` 错误 —— 立即迁移（已有逻辑）。

**不浪费**：阈值只在 2 号条件的最后窗口内触发；不满足时继续用原 key（缓存与成本都最优）。

## 迁移语义

不是"后台搬对话"，而是**下一次请求时换 key**：

- 会话在 pool 里的 sticky 绑定失效（unbind），下一次 `admit()` 选当前最闲且未接近墙的 key；
- 同一 session、同一历史、同一模型，用户无感；
- 记录 `migration` 日志（session、from、to、ttw、ratio）。

## 数据来源

- 额度：读本机 quota 插件的 `/plugins/dsh-ustc-quota/snapshot`（30s 一次，已有缓存）；
- 延迟：adapter 自己统计每次请求耗时；
- 用量：SSE 的 `usage` 分块给出 token 数，可与额度差分交叉验证。
