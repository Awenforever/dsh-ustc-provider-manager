# 交接状态（2026-11-28）

读者：接手这条线的 agent 或人。用途：一屏看清「哪些已验证、哪些没验证、哪些是已知缺陷」。

## 一、代码与产物

| 项 | 值 |
|---|---|
| 版本 | **0.6.28** |
| 单测 | **202 / 202 通过** |
| 提交 | 156 |
| 远端 | `https://github.com/Awenforever/dsh-ustc-provider-manager`（`main` 与 tag 均已推送）|
| 产物 | `dsh-ustc-provider-manager-0.6.27.tgz` 88680 B，SHA-256 `CD7C16AE…E3005630` |
| 发布门 | `node scripts/preflight-release.mjs` exit 0 |
| 额度卡 | 1.3.36（62/62），tag `v1.3.35` 已推 `origin` |

## 二、产品形态（本线的主要变更）

`ustc-lb` 是**一条普通 provider**，出现在「设置-模型」里，聊天中可像任何模型一样切换；
它背后是本插件在 `webServer` 上开的 OpenAI 兼容端点（`/plugins/dsh-ustc-provider-manager/v1`），
端点内部选 key、重试、熔断、算额度墙。key 的增删/启停/导入在「设置-USTC号池」。

pi-ai 拥有该路由（一个 provider id 只能有一个提供者），因此插件**不再注册 adapter**；
边缘令牌自铸并写入 `USTC_POOL_LB_EDGE_TOKEN`，端点按同机来源 + Bearer 双重校验。

## 三、已验证（有实测证据）

- 真机安装 → `dump-config` 只有一条 `ustc-lb` → 真实请求 200（两次独立实例）；
- 3 把 key / 6 次请求 → 6/6 成功，**3 把 key 全部用到**；一把 key 恒 500 → 6/6 仍成功；
- 上游中途断流 → HTTP 200 + 已交付文本 + `{"error":…}` 帧，**不再谎报 `finish_reason:"stop"`**；
- 18 次启动时序（冷启/二启/三启/端口开放 2ms 即请求/崩溃重启/令牌被删）→ providers 恒为 1 条、无假 key、0 次 503；
- 熔断：5×失败后拒绝且不计上游调用；`/reset` 后恢复；
- 迁移：旧 per-key 行在首启与重启后均被撤回；
- 回滚脚本：正反向切换默认模型、保留 model 行、写 `.bak`、切换后无需重启即生效。

## 四、**未验证**（不要当成已通过）

- **审计停止条件已达成**（第 56、57、58 轮连续 0 高危，三轮方法彼此独立：配置生命周期 / 面板渲染 / 随机不变量）。
  此前第 50–55 轮的高危均已修复，其中第 52 轮那条在真宿主复验。
- ~~`anotherKeyAvailable` 修复（0.6.20）只有单测~~ → **已于真宿主复验**（k1 500 → k2 401 → k1 200，`status=200 hasRecovered=True`）；
- 额度墙路径只有单元级验证（`exhaustionError`），**未用真实额度插件做端到端**；
- 桌面窗口视觉验收只做过设置面板截面（自建实例），未在用户桌面实例上看过；
- `desktop` profile 的默认模型**从未改动**；用户在 2026-11-28 明确选择「先不切，我自己再观察」，因此保持 `ustc-wjh` 直连。

## 五、已知缺陷 / 风险（未修）

1. ~~adapter 模式下端点路由仍注册~~ → **已在 0.6.6 修复**（`if (edgeMode)` 才注册），并有测试守护；
2. 边缘令牌明文存于共享凭据库 `.credentials.yaml`，ACL 允许同机同用户读取（**宿主设计如此**，插件无法自加密而不引入新密钥）；
3. 手工改 `.credentials.yaml` 后必须重启实例（凭据库启动时缓存）；已写入 README；
4. `/state` 中 `provider`、`baseURL`、整份 `keys` 副本前端不读，每 8 秒重复传输（**保留**：诊断时这是唯一的运行时快照）；
5. `meta.sawEof` / `state.sawDone` / `key.burnRate` 生产代码零读取。

## 六、接手第一步

1. `node --test test/*.test.js`（193 条）与 `node scripts/preflight-release.mjs`；
2. 读 `AUDIT.md` 末尾「停止条件台账」；
3. 若要继续审计：优先真机路径（启动时序、坏情况、多 key 交互），单测已证明覆盖不到这些。
