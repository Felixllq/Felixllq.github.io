---
title: "Decode-First Routing：Availability Gate 与候选选点设计"
date: 2026-12-10
lastmod: 2026-12-10
draft: false
tags: ["Drafts", "MindIE Motor", "DFR", "Coordinator", "PD Disaggregation"]
categories: ["Design Drafts"]
summary: "将 DFR 前移到 Router 选择层，通过 Availability Gate 形成合格 Decode 集合，再由 DFRLoadBalance 完成选点。"
---

- RFC：[Ascend/MindIE-Motor#913](https://gitcode.com/Ascend/MindIE-Motor/issues/913)
- 实现 PR：[#1870](https://gitcode.com/Ascend/MindIE-Motor/pull/1870)、[#1871](https://gitcode.com/Ascend/MindIE-Motor/pull/1871)、[#1872](https://gitcode.com/Ascend/MindIE-Motor/pull/1872)、[#1873](https://gitcode.com/Ascend/MindIE-Motor/pull/1873)

## 1. 背景与目标

Decode-First Routing（DFR）面向池化 vLLM、PD 分离部署中的长前缀、高命中、少量补算请求。对合格请求，Coordinator 跳过 Prefill，将裸请求直接派给 Decode；Decode 从共享池读取前缀，在本地补算剩余 token 并解码。

设计需要同时满足：

- DFR 是一条可选执行路径，不是普通 P→D 的替代实现；
- 请求只有在存在合格物理 Decode Endpoint 时才进入 DFR；
- 后续负载均衡只能使用通过 DFR 过滤的 Endpoint；
- 探测失败、无合格候选或目标分配失败时，请求回退普通 P→D，不因 DFR 自身不可用在入口返回 503；
- 已派发请求继续遵守请求会话、资源释放和首包提交边界；
- 默认关闭，用户配置保持简单并支持热更新。

## 2. 现有机制与设计选择

### 2.1 路由级 Availability Gate

`motor/coordinator/router/dispatch.py::select_router_class()` 调用 `evaluate_routing_availability()`，根据实时拓扑决定：

- 存在协议兼容且未熔断的 P/D pair：`UnifiedPDRouter`；
- 没有可用 P/D pair、但允许降级：`PDHybridRouter`，后续按 U → P → 支持 `decode_colocation` 的 D 选择；
- 没有任何可路由路径：HTTP 503。

该判定只选择执行路径，不查询 Conductor，不选择最终 Endpoint，也不执行 SHM 扣账。

### 2.2 KV Cache Affinity 是 Policy 内门控

KV Cache Affinity（KVA）在进入 `UnifiedPDRouter` 后，由 P/U 角色的 `KvCacheAffinityPolicy` 查询 Conductor，再根据命中率和负载排序 P/U 候选。低命中或查询不可用时回退 LoadBalance，请求仍然走普通 P→D。

KVA 的 `hit_rate_threshold` 是请求级门槛，`load_gated` 是 Endpoint 级 TopN 过滤，但两者都服务于 P/U 选点，不能直接完成 DFR 的“是否跳过 Prefill”判定。

### 2.3 最终分配门

普通 Policy 只提议候选。真正的资源提交由 Worker 在 SHM 上完成，最终检查 slot、`VALID`、`BLOCKED`、generation 和 expected load，并通过 CAS 扣账。因此，入口路由判定不能替代分配前的证据复核。

### 2.4 设计结论

在 `select_router_class` 的 `unified_pd` 分支增加 DFR Availability Gate：

- 不修改 `evaluate_routing_availability()`。该函数还被 readiness 和内部精度探测复用，不能引入请求 token 依赖和 `/query` 副作用；
- DFR Gate 只处理具有有效用户 `req_info`、且适合直派的请求；
- Gate 不只返回布尔值，还必须返回合格候选集合及其版本化证据，供后续 LoadBalance 和分配复核使用；
- 不引入通用 Filter Chain 框架，也不改变既有 KVA、Hybrid 和 readiness 语义。

#### DFR 选路类图

`dispatch` 表示 Coordinator Worker 的 `router/dispatch.py` 模块。图中 `DFRAvailabilityGate`、`DFRFilter`、`DFRLoadBalance` 和 `RouteSelection` 表示草案中的职责与数据结构。Gate 判断请求能否进入直派路径，Filter 给出能承接整个 batch 的物理 D 集合 `Q`，随后由 `DFRLoadBalance` 在 `Q` 内选点。

{{< mermaid >}}
classDiagram
    direction TB
    class dispatch {
        select_router_class() RouteSelection
    }
    class DFRAvailabilityGate {
        请求级准入
    }
    class DFRFilter {
        每条物理输入筛选端点
        批内取交集 Q
    }
    class PoolPrefixProber {
        probe()
    }
    class RouteSelection {
        router_type
        Q
        evidence
    }
    class DecodeFirstRouter {
        handle_request()
    }
    class DFRLoadBalance {
        从 Q 中选一个物理 D
    }
    class DecodeOnlyDispatcher
    class SchedulingFacade {
        allocate_decode_first()
    }

    dispatch ..> DFRAvailabilityGate : 仅 unified_pd 分支调用
    DFRAvailabilityGate ..> DFRFilter : 前置检查通过后调用
    DFRFilter ..> PoolPrefixProber : 按 prompt 查询池前缀
    dispatch ..> RouteSelection : 返回路由结果
    DecodeFirstRouter ..> RouteSelection : 接收 Q 和证据
    DecodeFirstRouter ..> DFRLoadBalance : 选定唯一目标
    DecodeFirstRouter ..> DecodeOnlyDispatcher : 委托直派
    DecodeOnlyDispatcher ..> SchedulingFacade : 指定端点扣账
{{< /mermaid >}}

#### 选路伪代码

在 PR #1873 的提交 `a6738b6d` 中，`select_router_class()` 返回 Router 类。在 `unified_pd` 分支，只要 DFR 已开启且有 `req_info`，就先返回 `DecodeFirstRouter`，池探测与候选筛选在进入 Router 后执行。草案将筛选前移，并用 `RouteSelection` 把结果交给请求入口。[PR 的选路分支](https://gitcode.com/linchen42/MindIE-Motor/blob/a6738b6d30ffde8a5a0e07ad1df46aa454eca610/motor/coordinator/router/dispatch.py#L274) · [PR 的直派入口](https://gitcode.com/linchen42/MindIE-Motor/blob/a6738b6d30ffde8a5a0e07ad1df46aa454eca610/motor/coordinator/router/decode_first/dispatcher.py#L171)

```python
async def select_router_class(scheduler, req_info, config, *, dfr_gate) -> RouteSelection:
    decision = await evaluate_routing_availability(scheduler, config)
    if decision.router_name == "hybrid":
        return RouteSelection(router_type=PDHybridRouter)
    if decision.router_name != "unified_pd":
        raise HTTPException(status_code=503, detail=decision.detail)

    # Gate 先检查开关、请求形态、调度约束和熔断状态。
    # 前置检查通过后才调用 Filter 查池，取所有物理 prompt 的候选交集。
    qualified = await dfr_gate.evaluate(req_info, config, scheduler)
    if qualified is None or not qualified.candidates:
        return RouteSelection(router_type=UnifiedPDRouter)

    return RouteSelection(
        router_type=DecodeFirstRouter,
        Q=qualified.candidates,
        evidence=qualified.evidence,
    )
```

例如，批内两条 prompt 的合格端点分别为 `{D0, D1}` 和 `{D1, D2}`，入口就把 `Q = {D1}` 及证据传给 `DecodeFirstRouter`。若交集为空或池探测超时，入口直接选择普通 P→D。只有基础拓扑本身无可路由路径时，上述选路逻辑才返回 503。

## 3. 组件职责

| 组件 | 职责 | 明确不负责 |
| --- | --- | --- |
| `select_router_class` | 在基础拓扑为 `unified_pd` 后调用 DFR Gate；选择 DecodeFirst 或 UnifiedPD 路径 | 不直接读写引擎，不执行 CAS |
| DFR Availability Gate | 请求级前置检查；调用 Filter；根据合格集合是否为空决定路径 | 不做候选负载排序 |
| DFR Filter | 探测池前缀，过滤全部物理 D Endpoint，形成批内交集 `Q` | 不选择最终 Endpoint |
| `RouteSelection` | 传递 Router 类型、候选集合 `Q` 和版本化证据 | 不把候选隐式写入可变 `req_info` |
| `DFRLoadBalance` | 只在 `Q` 内按 Waiting、KVUsage、Random 选出一个物理 Endpoint | 不再扩大候选池，不隐式恢复被过滤候选 |
| `DecodeFirstRouter` | 裸 D 派发、响应处理、资源释放和普通 PD 接续 | 不重复执行入口池探测 |
| `allocate_decode_first` | 扣账前复核选定目标；只对唯一 `(instance_id, endpoint_id)` 尝试一次 CAS | 不改选其他 DP，不执行普通负载均衡 |

### 3.1 请求级前置检查

只有基础拓扑为 `unified_pd`，并满足以下条件时才进行池探测：

- `decode_first.enabled=true`；
- 当前调用具有有效用户 `req_info`；
- 请求类型、Render 模式和实际物理 token 满足直派要求；
- 不带客户端 `kv_transfer_params`；
- 不属于内部精度探测或其他 `SchedulingConstraint` 请求；
- DFR health fuse 允许尝试。

任一条件不满足时直接选择 `UnifiedPDRouter`，不调用 Conductor。

### 3.2 DFR Filter

Filter 对每个物理 prompt 使用实际 token、模型、租户和缓存身份调用 KV Conductor 既有 `POST /query`，再逐个评估物理 D Endpoint：

- Endpoint、进程、物理 DP、角色和名册归属可信；
- P/D 协议、引擎和并行维度满足 DFR 部署约束；
- Endpoint 能读取该请求所需的池介质与可达域；
- 每条物理 prompt 均满足 `hit_ratio > min_hit_ratio`；
- 每条物理 prompt 均满足 `uncached_tokens <= max_uncached_tokens`；
- 排队样本新鲜且能够归属到当前物理进程和 DP；
- `waiting <= max_waiting_requests`。

设第 `i` 条物理 prompt 的合格集合为 `Q_i`，批量请求最终候选为：

```text
Q = Q_1 ∩ Q_2 ∩ ... ∩ Q_n
```

不能将“每条 prompt 各自存在一个合格 D”误当成整批可直派；必须由同一个物理 D 承接批内全部 prompt。

结果处理：

- `Q` 非空：返回 `DecodeFirstRouter + Q + evidence`；
- `Q` 为空、探测超时、探测异常、熔断或证据不足：返回 `UnifiedPDRouter`；
- 不允许先凭全局最大命中率选择 DFR，再把原始全量 D 池交给 LoadBalance。

### 3.3 DFRLoadBalance

DFRLoadBalance 只在合格集合 `Q` 内排序：

1. 保留 `waiting` 最小的 Endpoint；
2. 如果最小 `waiting=0`，在可信 KVUsage 读数中选择最低值；
3. 如果只有部分 Endpoint 具有可信 KVUsage，未知读数不参与这组最低值比较；
4. 如果全部缺少可信 KVUsage，保留全部零等待候选；
5. 仍并列时等概率随机选择一个物理 Endpoint。

沿用当前边界：非零且相同的 `waiting` 直接 Random；KVUsage 只在最小等待数为零时参与比较。

## 4. 变更后的 DFR 时序

{{< mermaid >}}
sequenceDiagram
    autonumber
    participant H as handle_request
    participant S as select_router_class
    participant A as evaluate_routing_availability
    participant G as DFR Gate / Filter
    participant C as KV Conductor
    participant R as DecodeFirstRouter
    participant L as DFRLoadBalance
    participant SC as SchedulerClient
    participant SHM as Workload SHM
    participant D as Decode Engine
    participant PD as UnifiedPDRouter

    H->>S: req_info + config + scheduler + DFR services
    S->>A: 判断基础拓扑可用性
    A-->>S: unified_pd / hybrid / unavailable

    alt hybrid 或 unavailable
        S-->>H: 保持现有 Router 或 HTTP 503
    else unified_pd
        S->>G: enabled、请求形态、内部约束、health fuse 前置检查

        opt 前置检查通过
            G->>C: 每个物理 prompt 调用 POST /query
            C-->>G: 池前缀与介质证据
            G->>G: 过滤全部物理 D Endpoint
            Note over G: 池可达性、命中率、补算量<br/>负载证据、waiting 上限
            G->>G: 求批内合格集合交集 Q
        end

        alt 前置失败、探测异常或 Q 为空
            S-->>H: UnifiedPDRouter
            H->>PD: 走既有普通 P→D
        else Q 非空
            S-->>H: RouteSelection(DecodeFirstRouter, Q, evidence)
            Note over S,H: 同时传递 Router 和候选证据<br/>避免进入 Router 后重复查询

            H->>R: 创建 Router 并处理请求
            R->>L: 提交合格集合 Q
            L->>L: waiting 最小 → 零等待比较 KVUsage → Random
            L-->>R: 唯一 (instance_id, endpoint_id)

            R->>SC: allocate_decode_first(target, validate)
            SC->>SC: 同步复核名册、进程、池和负载证据
            SC->>SHM: 仅对 target 尝试一次 CAS

            alt CAS 成功
                SC-->>R: D allocation
                R->>D: 发送裸请求，不携带 P→D 传输参数
                D-->>R: 读池、本地补算并 Decode
            else CAS 失败或证据失效
                SC-->>R: 空分配
                R->>PD: 回退普通 P→D
            end
        end
    end
{{< /mermaid >}}

`Q` 非空只代表初始路径可用。名册、进程、负载、池证据或配置在 CAS 前发生变化时，仍必须放弃直派并回退普通 PD。

## 5. 当前 KV Cache Affinity 时序

{{< mermaid >}}
sequenceDiagram
    autonumber
    participant H as handle_request
    participant S as select_router_class
    participant A as evaluate_routing_availability
    participant U as UnifiedPDRouter
    participant SC as SchedulerClient
    participant K as KvCacheAffinityPolicy
    participant C as KV Conductor
    participant LB as LoadBalancePolicy
    participant SHM as Workload SHM
    participant PD as P/D Engines

    H->>S: req_info + config + scheduler
    S->>A: 判断基础拓扑可用性
    A-->>S: unified_pd
    S-->>H: UnifiedPDRouter.class

    Note over S,C: 此阶段不查询 Conductor<br/>也不计算前缀命中

    H->>U: 创建 Router 并处理请求
    U->>SC: select_and_allocate(P, req_info)

    SC->>SC: 刷新名册、SHM 负载和 KVUsage
    SC->>SC: Role、Engine、Capability、Priority 等公共过滤
    SC->>K: 对过滤后的 P/U 候选执行 rank

    K->>C: 按实际 token 调用 POST /query
    C-->>K: 各 Instance/DP 的分层命中块

    alt Conductor 不可用
        K-->>SC: None
        SC->>LB: 回退普通 LoadBalance
    else 最大加权命中率 <= hit_rate_threshold
        K-->>SC: 空候选
        SC->>LB: 回退普通 LoadBalance
    else 命中率门控通过
        alt mode = unified
            K->>K: 按补算成本 + 实时负载综合评分
        else mode = load_gated
            K->>K: 保留最低负载 TopN<br/>再按命中量、负载排序
        end
        K-->>SC: 返回排序后的 P 候选
    end

    SC->>SC: 按新鲜负载进行权威复核/重选
    SC->>SHM: 普通 CAS 分配，冲突时按既有规则重试
    SHM-->>SC: 分配结果
    SC-->>U: 返回 P allocation

    Note over U,PD: 后续仍按既有 Handoff / Trigger 流程<br/>完成 P/D 分配、KV 传输和 Decode
{{< /mermaid >}}

## 6. DFR 与 KVA 的改动边界

| 阶段 | 当前 KVA | 变更后的 DFR |
| --- | --- | --- |
| `/query` 所在位置 | 已选择 `UnifiedPDRouter`，进入 P Policy 后 | `select_router_class` 内、最终选择 Router 前 |
| 查询目的 | 给 P/U 候选做亲和排序 | 判断是否存在可裸派的 D，并形成合格集合 `Q` |
| 判定对象 | P/U Endpoint | 物理 D Endpoint |
| 输出 | 排序后的 P 候选 | `DecodeFirstRouter + Q + evidence` |
| 低命中或查询失败 | P 侧回退 LoadBalance，仍走 P→D | 直接选择 UnifiedPDRouter |
| 分配方式 | 普通 `select_and_allocate`，允许权威重选和 CAS 重试 | `allocate_decode_first`，唯一目标、一次 CAS |
| 最终执行 | 仍执行 Prefill、KV 传输和 Decode | 跳过 P，D 读池、本地补算并 Decode |

主要改动不是复用 KVA 的排序器，而是将命中探测从 P Policy 前移到路由门控，并将输出从“P 候选排序”改为“DFR 路径及其合格 D 集合”。

## 7. 用户配置

此次变更只调整内部组件和调用时序，不新增用户配置项，也不将 `dfr_load_balance` 暴露为普通 `decode_scheduler_type`。

在现有 `user_config.json` 中合并以下片段；未展示的字段保持原值：

```json
{
  "motor_coordinator_config": {
    "scheduler_config": {
      "prefill_scheduler_type": "kv_cache_affinity",
      "decode_scheduler_type": "load_balance",
      "decode_first": {
        "enabled": true,
        "min_hit_ratio": 0.8,
        "max_uncached_tokens": 512,
        "max_waiting_requests": 3
      }
    }
  }
}
```

配置语义：

- `prefill_scheduler_type` 保持现场原值；上例中的 `kv_cache_affinity` 与 DFR 可以独立启用；
- `decode_scheduler_type` 继续控制普通 P→D 的 D 选点，通常为 `load_balance`；
- `decode_first.enabled` 是 DFR 总开关，回滚时改为 `false`；
- `min_hit_ratio` 和 `max_uncached_tokens` 用于 DFR Filter；
- `max_waiting_requests` 是合格候选的等待数上限，DFRLoadBalance 再比较合格候选的具体等待数；
- `DFRLoadBalance` 是 DFR 内部固定选点器，只有未来存在第二种 DFR 选点算法时才需要额外配置。

部署前置保持不变：

- vLLM PD 分离和共享 KV 池可用；
- Decode 开启前缀缓存；
- Decode 连接器允许读池，并按需要开启补算前缀写回；
- P/D 的 TP、PP、PCP、DCP 一致；
- 池注册模型、block size、后端和地址与实际部署一致；
- Obs 能采集物理 D 的 Waiting 和 KVUsage；
- MemCache CPU 共享池需要显式配置 `kv_conductor_config.global_hit=true`。

## 8. 回退与资源安全不变量

1. 入口 Gate 只决定初始路径，不构成最终分配授权；CAS 前和发往引擎前都要复核证据。
2. DFRLoadBalance 只能返回 `Q` 中的 Endpoint，不得恢复被过滤候选。
3. 选定目标后只尝试一次指定端点 CAS；失败时回普通 PD，不更换另一个 D 直派。
4. 裸 D 与普通 P→D 共用一个 `PDDispatchSession`，请求只登记、注销一次，并共用客户端响应。
5. 首个可见输出前发生允许回退的错误时，先确认 D 额度已经释放，再由普通 PD 接续。
6. 本地登记失败时，也必须先确认本次扣账已经回滚；请求取消或释放结果不明时不分配 P。
7. 已产生可见输出，或非流式 D 已完成但本地响应整形失败时，不再发起第二次推理。
8. 成功 JSON 不因释放失败被覆盖，SSE `[DONE]` 后不追加错误。
9. 回退后的 P 按原策略独立选点；KV 亲和自行查询 Conductor，不复用 DFR 探测回包。
10. DFR 配置热更新改变有效值时，尚未发往 D 的请求回普通 PD；已发往引擎的请求按既有生命周期收尾。

## 9. 实施与验证范围

实施时需要保持以下行为可观察、可测试：

- `enabled=false`、非用户请求、内部精度探测和不支持的请求形态不会触发 `/query`；
- readiness 和基础拓扑判定不依赖 DFR 池探测；
- `Q` 为空、探测超时、探测异常和熔断均进入普通 PD；
- 批量请求只有在所有 prompt 的合格集合交集非空时才进入 DFR；
- Router 收到的候选与 Gate 输出一致，不发生第二次池探测；
- Waiting 上限、零等待 KVUsage、缺失 KVUsage 和 Random 的边界保持既有语义；
- 扣账前证据变化、CAS 竞争和目标失效不会改选另一个 D；
- 首包前失败能够安全接续普通 PD，首包后不会双推；
- 普通 PD 的 P/D 策略、重试预算、会话绑定和释放语义不因 DFR 改变；
- 配置热更新和关闭开关后，新请求恢复普通 PD。
