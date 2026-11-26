# 穷举矩阵：状态 × 窗口 × 时机

> 每条给出「情形 → 期望行为 → 覆盖方式」。`T:` 指单测名，`C:` 指代码位置。

## A. 单 key 状态

| 情形 | 期望 | 覆盖 |
|---|---|---|
| enabled=true，无预算数据 | 可用，tier 1（不确定，但可服务） | T: keys without any budget data |
| enabled=false | 绝不选（硬阻断） | T: disabled keys are skipped |
| 冷却中（429） | 绝不选；到期自动恢复 | T: one key is enough… |
| 冷却中（凭据坏/AUTH） | 10 分钟长冷却，不中断其它 key | C: index.js longRest |
| 并发已满 | 硬阻断；全部满 → null | T: when nothing is eligible… |
| RPM 超限 | 硬阻断，滚动窗口过后恢复 | T: rpm limit is enforced |
| 3h 窗口 >90% | soft wall:3h，非降级时不选 | T: a key at the wall of any window |
| 12h 窗口 >90% | soft wall:12h | 同上 |
| 24h 窗口 >90% | soft wall:24h | 同上 |
| 恰好 90% | **仍可用**（规则是 ">90%"） | T: exactly at the boundary |
| 超支 used>limit | ratio>1 → wall；剩余按 0 计 | C: remainingBudget clamp |
| 近墙（ttw ≤ lookahead） | soft near-wall:<最小 ttw 窗口> | T: inside the lookahead window |
| 窗口重置（used 下降） | 清空该窗口 ttw + 清空 burnRate，不伪造墙 | T: a window reset clears… |
| burnRate=0 | ttw=null，不触发近墙 | C: updateBudgets |
| 多个窗口同时撞墙 | 严重度取**最长**窗口（24h > 12h > 3h） | T: severity follows the longest |
| 预算数据过期 | tier 1（不确定），不与新鲜 key 争;全部过期仍可服务 | T: a stale budget is uncertain |
| 无预算数据 | tier 1 | T: keys without any budget |
| 重复 id / 空 id / null 条目 | 去重与丢弃 | T: duplicate ids collapse |
| 权重 ≤0 / 非数字 | 回退 1 | C: makeKey |

| 平台封禁（额度快照 blocked:true） | 硬阻断 blocked，即使窗口比例很低 | T: a key the provider reports as blocked |
| 额度刷新失败（ok:false 但有值） | 仍认 ratio 与墙，但不推进 burnRate/ttw | T: a frozen sample keeps the wall |
| 缓存回放持续超过老化窗口 | 不删窗口（resetAt 在未来），墙保持 | T: a long replay period does not erase |

## B. 池组成

| 情形 | 期望 | 覆盖 |
|---|---|---|
| 0 把 key | admit=null；上层报 NO_KEY，不静默 | C: admit |
| 1 把 key | 可用；撞墙→降级仍用它；冷却→null；恢复→再用 | T: one key is enough |
| 2~N 把 key | 分层：新鲜未撞墙 → 不确定 → 撞墙 | T: 多条 |
| 全部撞墙 | **降级仍服务**，按 3h<12h<24h + 负载 + 余量 | T: when every key is past the wall |
| 全部冷却/禁用/满载 | null（唯一正确的拒绝） | T: every key cooled down |
| 全部"不确定" | 服务（tier 1），不降级标记 | T: stale budget |
| key 被移除 | sticky 清理；下一次重新分配 | C: configure / admit key-gone |

## C. 会话/粘性

| 情形 | 期望 | 覆盖 |
|---|---|---|
| 会话首次请求 | 选当前最优 key 并绑定 | T: a conversation stays on its key |
| 原 key 仍可用 | 继续用（缓存友好） | 同上 |
| 原 key 进入更好层之外 | 解绑 + 迁移，记录 lastMigration | T: migrates on its next request |
| 原 key 硬阻断 | 解绑 + 迁移 reason=key-gone | C: admit |
| 全部撞墙 | **不迁移**（不churn） | T: does not churn |
| 同会话并发多请求 | 同一 key，受并发上限约束；超出→null | C: sticky + hardBlock |
| 粘性表超上限 | 逐出最老绑定 | C: bind() |
| 会话结束 | 无显式清理（表有上限，靠逐出） | C: bind() 设计说明 |

## D. 请求/失败时机

| 情形 | 期望 | 覆盖 |
|---|---|---|
| 401/403 | 长冷却该 key + 换 key 重试 | C: retryable |
| 402 QUOTA | 冷却 + 换 key | C: retryable |
| 429 | 冷却 + 换 key | C: retryable |
| 5xx | 换 key 重试（轮数 = 池大小，选中的 key 被 `exclude` 排除） | C: /^HTTP_5/ |
| TRANSPORT | 换 key 重试 | C: retryable |
| **已产出内容后再失败** | **绝不换 key 重试**（避免重复内容），直接抛错 | C: yielded>0 |
| 调用方 abort | 抛 ABORTED，释放名额 | C: attempt / finally |
| 所有 key 都试过 | 抛最后一个错误，带 code | C: streamImpl |
| 全部 key 不可用 | NO_KEY 错误，用户可见 | C: exhausted |

## E. 配置/策略边界

| 情形 | 期望 | 覆盖 |
|---|---|---|
| wallFraction ∉ (0,1] | 回退 0.9 | T: out-of-range policy values |
| budgetFreshMs ≤0 | 回退 120s | 同上 |
| lookaheadMs <0 | 回退 90s | C: 构造器 |
| 单窗口 limit ≤0 或非数字 | 跳过该窗口 | C: updateBudgets |
| 采样时间倒退 | 本次不更新速率（`measuredDt=null`，保留上一次 `burnRate`，`budgetAt` 不前进） | C: updateBudgets |

## F. 上游/协议

| 情形 | 期望 | 覆盖 |
|---|---|---|
| SSE 分帧跨 chunk | 缓冲区按 \n\n 切分 | C: postStream |
| 单帧 JSON 残缺 | 忽略，不影响后续 | C: try/catch |
| [DONE] | 正常结束 | C: postStream |
| 缺 usage | 不产出 usage chunk | C: streamImpl |
| finish_reason=tool_calls/length/content_filter | 映射为 tool-calls/length/content-filter | C: streamImpl |
| tools 为空 | 不发送 tools 字段 | C: buildBody |
| 内容含图片分块 | 只取 text 部分 | C: buildBody |

## G. 已知取舍（不是漏洞，是决定）

1. **满载时排队而不是直接失败**：全部 key 的并发/RPM 同时打满时，请求最多等 `queueTimeoutMs`（默认 20s），槽位一空就发出；超时才报错。实测 `concurrency=1`（总 5 槽）下 8 并发全部成功，最长等待 2.4s。
2. **粘性表不随会话结束主动清理**：靠 512 上限逐出；影响仅是内存，不影响正确性。
3. **未知预算按 tier 1**：宁可服务也不空转；代价是可能在数据过期时撞墙（有 429 兜底）。
4. **降级只花 3h 优先**：这是"恢复成本最小"的启发式，不是保证；若 3h 先撞也已计入。


## H. 审计后修复（2026-11-22，v0.2.6）

| 严重度 | 问题 | 修复 |
|---|---|---|
| 高 | 新 key 从未观测额度却被判 fresh | `makeKey` 初始化 `budgetAt: null`；`budgetFreshness` 用 `Number.isFinite` |
| 高 | `/hold` 传对象给 `release(keyId)` → 槽位泄漏 | 传 `key.id`，实测 hold 3 → inflight 3 → 0 |
| 高 | `/rawtest` 不释放槽位 | `finally pool.release(key.id)` |
| 高 | 熔断半开探针异常结束会永久卡住 | 所有结束路径清 `fuse.probing` |
| 高 | 重试固定 4 轮，第 5+ 把 key 永远用不上 | 轮数 = 池大小，`admit(now, scope, exclude)` |
| 中 | 预算轮询按 apply 期 key 快照过滤 | 改用 `pool.keys` |
| 中 | 一次请求内每个失败 key 都计入熔断 | 整轮耗尽只记一次 |
| 中 | 截断流（无 finish_reason）被当正常完成 | 记 `sawFinish`，缺失 → `TRUNCATED`（未出字节可重试） |
| 中 | `currentKeys()` 丢 weight/concurrency/rpm，任意编辑重置全池 | 保留全部字段 |
| 中 | 持久化失败仍回 ok，且不回滚内存 | 失败 → `ok:false` + 恢复旧配置 |
| 中 | 坏 JSON 的 `enabled` 被当 true，静默重启禁用 key | 只接受布尔，否则 400 |
| 中 | 非 ASCII label 归一到同一 ref，覆盖他人 secret | 添加前检查 ref 占用 |
| 中 | 调试路由无鉴权、可烧额度/触发熔断 | 默认关闭，`debug: true` 才注册 |
| 中 | 忙碌时丢粘性（缓存不友好） | 借用其它 key，保留绑定；释放后回到原 key |
| 中 | 三个窗口共用一个 burnRate | 每窗口独立 rate，reset 只清本窗口 |
| 中 | 陈旧预算的墙永不失效 | 只有新鲜观测才算墙 |
| 低 | 冷却不写 lastError | 待办 |
| 低 | 删除不清理凭据 | 已加 `credentials.delete`（尽力） |
