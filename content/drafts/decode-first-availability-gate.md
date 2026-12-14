---
title: "Decode-First Routing：选路与选点"
date: 2026-12-10
lastmod: 2026-12-14
draft: false
tags: ["Drafts", "MindIE Motor", "DFR", "Coordinator", "PD Disaggregation"]
categories: ["Design Drafts"]
summary: "DFR Gate 判断整批请求能否跳过 Prefill。PDHybridRouter 将合格的物理端点作为 allowed_endpoints 交给 Scheduler，后者统一过滤候选，再按 decode_scheduler_type 选点。"
---

在 Prefill（P）和 Decode（D）分离的集群里，一条续问包含 8,192 个 token，其中前 7,936 个 token 的 KV 已保存在共享池中。能读到这段前缀的 D 只需补算 256 个 token。如果这个 D 的队列也足够短，可以直接让它完成推理，省去 P 侧排队和 P→D 的 KV 传输。

假设实例 7 上有两个独立接收请求的端点。端点 0 已有 4 个请求在排队，端点 1 的队列为空。直派允许的排队上限是 3。若路由层只告诉调度器“实例 7 可以用”，调度器下一次轮询就可能把请求送到端点 0。

本文提出的 Decode-First Routing（DFR）方案把这个决定分成三步。

1. **能否跳过 P？** 在申请 P 之前，Availability Gate 检查每条输入，求出整批都能使用的物理端点集合 `Q`。交集为空就走普通 PD。
2. **现在还能用哪些端点？** `PDHybridRouter` 申请一个 D，把 `Q` 作为 `allowed_endpoints` 传给 Scheduler。Scheduler 将它与当前可用端点求交，生成本次请求的只读实例视图。
3. **由谁执行？** Scheduler 根据 `decode_scheduler_type` 选择策略。配置为 `round_robin` 就在视图内轮询，配置为新增的 `dfr_load_balance` 就优先比较等待数。只有扣账成功且发送前复核通过，Router 才会发出请求。

> 本文是 [RFC #913](https://gitcode.com/Ascend/MindIE-Motor/issues/913) 的设计修订稿。现有实现以 [PR #1873 的 `64bfb840`](https://gitcode.com/linchen42/MindIE-Motor/commit/64bfb84023764c178f44b8c0a2d52a60056fc105) 为基准。下文的请求级约束、策略接入和接口变更均为提案。

## 1. 普通 PD 如何选点

先看不启用 DFR 的一次请求。`select_router_class()` 选中 `UnifiedPDRouter`，说明当前有协议兼容、未被熔断的 P/D 配对。此时还没有为请求锁定具体的 P 和 D。

`UnifiedPDRouter.handle_request()` 通过 [`prepare_dispatch()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/strategies/unified_pd.py#L564) 确认协调模式。进入流式或非流式处理后，Router 登记请求，创建 `PDDispatchSession`。每次尝试需要资源时，[`_prepare_attempt_resource()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/strategies/unified_pd.py#L3000) 都向 Scheduler 传入角色和请求信息。

### 1.1 先申请哪个角色

以 vLLM 为例，Handoff 与 Trigger 都执行 PD 分离，申请资源的时机不同。图中省略重试与释放，只看两次选点发生在哪里。

{{< mermaid >}}
sequenceDiagram
    participant R as UnifiedPDRouter
    participant S as Scheduler
    participant P as Prefill
    participant D as Decode

    alt Handoff
        R->>S: select_and_allocate(P)
        S-->>R: P 端点与扣账量
        R->>P: 执行 Prefill
        P-->>R: kv_transfer_params
        R->>S: select_and_allocate(D)
        S-->>R: D 端点与扣账量
        R->>D: 携带 P 返回的传输参数
        D-->>R: 解码输出
    else Trigger
        R->>S: select_and_allocate(D)
        S-->>R: D 端点与扣账量
        R->>D: 请求远端 Prefill，附回调地址
        D->>R: 回调同一 Worker 的 /v1/metaserver
        R->>S: select_and_allocate(P)
        S-->>R: P 端点与扣账量
        R->>P: 转发远端 Prefill 请求
        P-->>R: Prefill 结果
        R-->>D: 完成回调
        D-->>R: 解码输出
    end
{{< /mermaid >}}

[Handoff](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/strategies/unified_pd.py#L2600) 在 P 完成后才申请 D，避免长输入在预填充期间一直占用 D 的调度额度。[Trigger](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/strategies/unified_pd.py#L1932) 先把请求发给 D，需要远端预填充时再由回调申请 P。**区分 Trigger 和 DFR 的关键是 D 是否请求远端 Prefill。** DFR 将不带 PD 传输参数的裸请求发给 D，由它读池、补算和解码。

### 1.2 谁决定用哪种策略

Worker 内的 `AsyncSchedulerClient` [按角色读取配置](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L1177)。D 使用 `decode_scheduler_type`，P、U 和 Encode 使用 `prefill_scheduler_type`。进入内置策略选点时，Worker [用配置名查表并调用 `rank()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L3134)。

假设 P 配置为 `kv_cache_affinity`，D 配置为 `load_balance`。下表只看进入内置策略的请求，省略指定目标、会话绑定和外部插件。最后一行展示只改 D 侧配置的效果。

| 请求 | 对应角色的策略配置 | 排序算法 | 参与选点的范围 |
| --- | --- | --- | --- |
| 普通 P | `kv_cache_affinity` | `KvCacheAffinityPolicy` | 可用 P |
| 普通 D | `load_balance` | `LoadBalancePolicy` | 可用 D |
| 直派 D | `load_balance` | `LoadBalancePolicy` | 可用 D 与 Gate 候选的交集 |
| 直派 D | `dfr_load_balance`（提案） | `DFRLoadBalancePolicy` | 同一交集 |

前两行是已有的普通 PD 路径。第三行即使跳过了 P，D 侧仍按 `load_balance` 排序。第四行使用同一组候选，只换了排序算法。直派时，Gate 已经查过池，排序阶段无需再查。

KV Cache Affinity（KVA）解决的是“已经要用 P，哪个 P 的预填充成本更低”。查询不可用或命中率未过门限时，KVA 可以退到普通负载均衡，仍然申请 P。DFR 的探测决定是否需要申请 P，必须放在首次 P 分配之前。两处查询可以使用相同的 `POST /query` 接口，各自的结果服务于不同的决定。

## 2. 选路与调度的职责

[PR #1873 的入口](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/dispatch.py#L259) 在普通 PD 可用、开关开启且有请求信息时先选择 `DecodeFirstRouter`。进入 Router 后，[`prepare_selection()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/decode_first/routing.py#L194) 一次完成池探测、批内过滤、负载比较和目标绑定，随后把选定端点交给 Scheduler 扣账。

本方案拆开 `prepare_selection()` 中的准入和排序。Gate 给出整批可直派的端点集合及准入证据。Scheduler 的公共候选过滤阶段按本次申请更新可用范围，策略只对过滤后的端点排序。Router 根据分配回执派发请求、处理响应和控制回退。

### 2.1 两种执行方式

`UnifiedPDRouter` 协调 P 和 D，`PDHybridRouter` 将完整请求交给单个端点。DFR 成功时只有一个 D 参与推理，因此沿用后者。普通 Hybrid 的 [`_resolve_candidate_roles()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/strategies/pd_hybrid.py#L171) 按混部实例（U）→ P → 支持 `decode_colocation` 的 D 查找可用角色。DFR 发生在 P 仍然可用时，沿用这个顺序就会优先选到 U 或 P。

因此，**直派时，Hybrid 固定申请 `ROLE_D`，并传入 `allowed_endpoints=Q`**。普通 Hybrid 继续保留原来的角色顺序。即使两种请求同时到达同一个 Worker，也各自使用本次选路结果。

{{< mermaid >}}
flowchart TD
    T["evaluate_routing_availability()"]
    T -->|无可用路径| E["HTTP 503"]
    T -->|hybrid| H["PDHybridRouter<br/>U → P → D"]
    T -->|unified_pd| G{"DFR Gate<br/>有共同候选吗？"}
    G -->|跳过、异常或空集| U["UnifiedPDRouter<br/>按协议申请 P、D"]
    G -->|有| D["PDHybridRouter<br/>仅申请 D"]
    H -->|角色| S["Scheduler.select_and_allocate()"]
    U -->|角色| S
    D -->|D 和 allowed_endpoints| S
    S --> F["公共候选过滤<br/>实例过滤 → 端点过滤"]
    F -->|P、U、E| P["prefill_scheduler_type"]
    F -->|D| C["decode_scheduler_type"]
    P --> A["策略选点 → 提交分配"]
    C --> A
    classDef direct fill:#dff4ec,stroke:#208566,color:#114536
    classDef gate fill:#fff2cf,stroke:#b58118,color:#644806
    class D direct
    class G gate
{{< /mermaid >}}

基础拓扑判断也供 readiness 和推理可用性检查使用，继续只看拓扑。只有 `unified_pd` 分支的用户请求才可能触发池探测。普通 Hybrid 可以来自原生混部或拓扑降级，DFR 则是健康 PD 拓扑下的主动选择。统计降级次数应看基础拓扑给出的原因，单看 Router 类名会把直派误计成降级。

### 2.2 类图与调用方向

两个 Router 都通过 `SchedulingFacade` 申请资源。Worker 中的 `AsyncSchedulerClient` 先构造候选，再调用策略。图中省略 P 侧策略，保留四种并列的 D 侧适配器。

{{< mermaid >}}
classDiagram
    direction TB
    class SchedulingFacade {
        select_and_allocate(role, req, allowed_endpoints, commit_once)
    }
    class AsyncSchedulerClient {
        _eligible_instances()
        _filter_selection_instances()
        _filter_endpoints()
        _scheduler_type_for_role()
        select_and_allocate()
        _commit_ranked()
    }
    class InstanceView {
        id
        get_all_endpoints()
    }
    class BuiltinEndpointPolicy {
        rank(client, instances, role, req, top_k)
    }
    UnifiedPDRouter ..> SchedulingFacade : 按协议申请
    PDHybridRouter ..> SchedulingFacade : 申请单端点
    SchedulingFacade <|.. AsyncSchedulerClient
    AsyncSchedulerClient ..> InstanceView : 按请求生成
    AsyncSchedulerClient ..> BuiltinEndpointPolicy : 按配置调用
    BuiltinEndpointPolicy <|-- _RoundRobin
    BuiltinEndpointPolicy <|-- _LoadBalance
    BuiltinEndpointPolicy <|-- _DynamicBucket
    BuiltinEndpointPolicy <|-- _DFRLoadBalance
    _RoundRobin ..> RoundRobinPolicy
    _LoadBalance ..> LoadBalancePolicy
    _DynamicBucket ..> DynamicBucketPolicy
    _DFRLoadBalance ..> DFRLoadBalancePolicy
{{< /mermaid >}}

本方案在实例过滤后增加 `_filter_endpoints()`，由它构造只读的 `InstanceView`。视图保留实例身份，`get_all_endpoints()` 只列出本次可选的端点。`_DFRLoadBalance` 在[内置策略表](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/builtin_endpoint_policy.py#L324)中注册，调用 `DFRLoadBalancePolicy`。共享适配器不保存本次请求的候选或准入证据。

### 2.3 一次直派的完整时序

下图中，Gate 得到 `Q = {(7, 1), (8, 0)}`，最终选中 `(8, 0)`。图中的 Hybrid 指 `PDHybridRouter`。Filter 是 Scheduler 内部的候选过滤阶段，直接在 `AsyncSchedulerClient` 中实现。Policy 由 `decode_scheduler_type` 决定。

{{< mermaid >}}
%%{init: {"sequence":{"width":84,"height":42,"actorMargin":18,"diagramMarginX":12,"messageMargin":25,"mirrorActors":false}}}%%
sequenceDiagram
    participant E as Dispatch
    participant G as Gate
    participant R as Hybrid
    participant S as Scheduler
    participant F as Filter
    participant P as Policy
    participant D as Decode

    E->>G: 检查请求
    G->>G: 查池、求交
    G-->>E: Q 与证据
    E->>R: allowed_endpoints=Q
    R->>S: 申请 D，传 Q
    S->>F: 名册与约束
    F->>F: 过滤实例
    F->>F: 裁剪端点
    F-->>S: 实例视图
    S->>S: 按配置查表
    S->>P: rank(instances, ...)
    P-->>S: 选中 (8, 0)
    S->>S: 复核，单次 CAS
    S-->>R: 分配回执
    R->>R: 登记、复核
    R->>D: 向 (8, 0) 发送裸请求
    D-->>R: 读池、补算、解码
    R->>S: 释放额度
    R-->>E: 返回推理结果
{{< /mermaid >}}

这里有两次筛选。Gate 根据用户输入和池前缀证明哪些 D 能承接整批请求。Scheduler 在实际分配时检查这些 D 是否仍然可用。例如，实例 8 在两次筛选之间熔断，策略拿到的候选就只剩 `(7, 1)`。这时即使实例 7 的端点 0 已经空闲，它也不能加入本次直派。

## 3. Gate 如何判断整批直派

### 3.1 先检查请求和部署

Gate 在分词和 Render 结果可用后运行。只有能确认实际发往 D 的物理 token 序列时，池查询才有意义。以下情况直接保留普通 PD 路径，跳过 DFR 查询。

- 开关关闭、内部精度探测、带有 `SchedulingConstraint` 的请求，或 DFR 健康熔断器已打开。
- 自带 `kv_transfer_params`、`ec_transfer_params`，需要 EPD 编码，或无法确认缓存身份、实际 token 与发送内容一致。
- 没有具备 `decode_colocation` 能力且与 P 协议兼容的 vLLM D，或者 P/D 的 TP、PP、PCP、DCP 不匹配。
- 共享池注册、模型、块大小、候选进程或物理 DP 归属无法核实。

前置检查通过后，Gate 内的 `DFRFilter` 通过 `PoolPrefixProber` 为每条物理 prompt 发起一次 `POST /query`，使用实际 token、模型、租户和相应的缓存身份。同一份回包可以评估多个端点。即使集群有几十个 D，下面这个双输入请求也只需两次探测。

{{< mermaid >}}
sequenceDiagram
    participant S as select_router_class
    participant G as DFR Gate
    participant F as DFRFilter
    participant C as KV Conductor

    S->>G: evaluate(req_info, config, scheduler)
    G->>G: 检查请求与部署
    G->>F: 输入 A、B 与物理 D 名册
    par 输入 A
        F->>C: POST /query A
        C-->>F: A 的池前缀覆盖
    and 输入 B
        F->>C: POST /query B
        C-->>F: B 的池前缀覆盖
    end
    F->>F: 逐端点评估，取交集 Q
    F-->>G: Q 与每个端点的准入证据
    G-->>S: 通过时返回 Q 和证据，否则走普通 PD
{{< /mermaid >}}

对每个 D，`DFRFilter` 在它可访问的共享池介质中取最长连续根前缀。各层块数不能直接相加，D 本地 HBM 命中也不计入该值。

### 3.2 求批内候选交集

设一条输入有 `n` 个 token，物理 D 可以读取的池前缀覆盖 `m` 个 token。该端点必须同时满足以下三个条件。

```text
命中率      m / n >  min_hit_ratio
补算量      n - m <= max_uncached_tokens
排队数    waiting <= max_waiting_requests
```

排队数来自 Obs 采集的引擎快照。样本缺失、过期或无法归属到当前物理 DP 时，剔除该端点。KV 占用率缺失时仍可通过准入。它如何影响排序取决于 D 侧策略。

例如，一个批量请求包含 A、B 两条输入，长度分别为 8,192 和 4,096。采用 `0.8`、`512`、`3` 这三个门限。下表用 `(实例 ID, 端点 ID)` 标记物理 D，补算量的单位为 token。

| 物理 D | A 补算 | B 补算 | 等待数 | KV 占用 | Gate 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| D0 `(7, 0)` | 256 | 256 | 4 | 12% | 排队超限 |
| D1 `(7, 1)` | 256 | 256 | 0 | 60% | A、B 都合格 |
| D2 `(8, 0)` | 512 | 128 | 0 | 35% | A、B 都合格 |
| D3 `(9, 0)` | 128 | 640 | 0 | 10% | B 补算超限 |

```text
Q_A = {D1, D2, D3}
Q_B = {D1, D2}
Q   = Q_A ∩ Q_B = {D1, D2}
```

D3 的 KV 占用率最低，但它需要为 B 补算 640 个 token。D0 和 D1 属于同一个实例，却只有 D1 合格。因此，**交集必须精确到物理端点**。只传实例 ID 会把 D0 带回候选，只看全局最高命中率则无法保证同一端点能处理整批输入。

Gate 将 `Q` 转为不可变的端点键集合 `frozenset({(7, 1), (8, 0)})`，并保留与这些键对应的准入证据。若交集为空，即使每条输入分别能找到合格端点，整批仍走普通 PD。

### 3.3 选路伪代码

`RouteSelection` 将选路结果交给 Dispatch。`allowed_endpoints` 用于限定可选范围，`evidence` 用于在扣账和发送前核对目标。两者只在本次直派中使用。普通 PD 和普通 Hybrid 都不携带这两项数据。

```python
EndpointKey = tuple[int, int]  # (instance_id, endpoint_id)


@dataclass(frozen=True)
class RouteSelection:
    router_type: type[BaseRouter]
    allowed_endpoints: frozenset[EndpointKey] | None = None
    evidence: AdmissionEvidence | None = None


async def select_router_class(
    scheduler, req_info=None, config=None, *, dfr_gate=None
) -> RouteSelection:
    base = await evaluate_routing_availability(scheduler, config)
    if base.router_name == "hybrid":
        return RouteSelection(PDHybridRouter)
    if base.router_name != "unified_pd":
        raise HTTPException(status_code=503, detail=base.detail)

    ordinary = RouteSelection(UnifiedPDRouter)
    if req_info is None or config is None or dfr_gate is None:
        return ordinary

    result = await dfr_gate.evaluate(req_info, config, scheduler)
    if result is None or not result.candidates:
        return ordinary

    return RouteSelection(
        PDHybridRouter,
        allowed_endpoints=frozenset(result.candidates),
        evidence=result.evidence,
    )
```

Gate 将探测超时、过载和证据不足归为未通过，并记录原因。客户端取消继续向上传播。`AdmissionEvidence` 保存输入摘要、配置、名册版本以及各端点的目标地址、进程身份、池覆盖和样本有效期。它还保存批内最长物理输入长度，给动态分桶扣账使用。证据的生命周期见第 4.4 节。

## 4. Scheduler 如何选点

### 4.1 Router 传递的约束

现有 [`PDHybridRouter.prepare_resource()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/strategies/pd_hybrid.py#L269) 已经在申请 D 时传入引擎类型和派发能力。沿用这条路径，给 `SchedulingFacade.select_and_allocate()` 和 `AsyncSchedulerClient.select_and_allocate()` 增加可选的 `allowed_endpoints`。它与前两个条件同时生效。

```python
# PDHybridRouter 本次直派的资源申请
# select_and_allocate 由 Dispatch 绑定本次提交操作，见第 4.4 节。
allocation = await select_and_allocate(
    PDRole.ROLE_D,
    self.req_info,
    required_engine_type="vllm",
    required_dispatch_capability=DispatchPlan.DECODE_COLOCATION.value,
    allowed_endpoints=allowed_endpoints,
)
```

| `allowed_endpoints` 的值 | 对公共候选的影响 |
| --- | --- |
| `None` 或省略 | 保留原有调度范围，普通 PD 和普通 Hybrid 沿用原流程 |
| `frozenset({(7, 1), (8, 0)})` | 只保留仍然可用的这两个物理端点，允许交集继续缩小 |
| `frozenset()` | 无可选端点，本次申请失败，禁止按全池重试 |

`target_instance_id` 和内部精度探测的 `SchedulingConstraint` 用于指定目标。`allowed_endpoints` 给出的是一个范围，即使只剩一个端点，也要经过公共过滤。Router 只传递选点范围，不携带策略名或排序用的负载快照。

普通请求的会话绑定、指定目标和外部插件保留原有流程。直派只使用受限的内置选点路径。若请求必须遵守强制绑定或指定插件，而该路径无法保证这些要求，就保留普通 PD，避免绕过请求约束或端点范围。

### 4.2 在 Scheduler 内选择策略

**先过滤实例，再过滤端点。** 现有 [`_filter_selection_instances()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L1247) 按引擎、能力和优先级筛选实例。只保留实例 7 仍会让 [`LoadBalancePolicy` 遍历该实例的所有端点](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/policy/load_balance.py#L126)。因此在构造候选时，还要对每个实例的可用端点应用 `allowed_endpoints`。

回到第 3 节的双输入请求，假设三个实例都通过了公共检查。

| 实例 | 缓存中的端点 | 本次策略可枚举的端点 | 原因 |
| --- | --- | --- | --- |
| 7 | D0、D1 | D1 `(7, 1)` | D0 在 Gate 检查时排队超限 |
| 8 | D2 | D2 `(8, 0)` | 两条输入都满足门限 |
| 9 | D3 | 无，移除该实例 | D3 无法满足输入 B 的补算限制 |

下面的 `_filter_endpoints()` 是公共候选过滤的最后一步。传入的 `instances` 已经过实例过滤和熔断检查。`InstanceView` 保存只读的实例元数据和本次可枚举的端点，保留原有顺序。同一个 Worker 上的其他请求仍能看到完整名册。

```python
@staticmethod
def _filter_endpoints(instances, allowed_endpoints=None):
    if allowed_endpoints is None:
        return instances

    result = []
    for instance in instances:
        endpoints = tuple(
            ep for ep in instance.get_all_endpoints()
            if (instance.id, ep.id) in allowed_endpoints
        )
        if endpoints:
            result.append(InstanceView(instance, endpoints))
    return result
```

[缓存命中和名册刷新](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L1191) 都要执行相同的过滤。下列伪代码用 `_eligible_instances()` 表示这段公共流程。它刷新负载，调用 `_filter_selection_instances()`，排除已熔断实例，最后执行 `self._filter_endpoints(instances, allowed_endpoints)`。每次刷新都使用同一个允许集合，最终无候选时停止本次分配。

```python
# AsyncSchedulerClient，省略普通请求的定向分配、会话绑定和插件路径
async def select_and_allocate(
    self, role, req_info, *, allowed_endpoints=None,
    commit_once=None, **filters
):
    instances = await self._eligible_instances(
        role, req_info, allowed_endpoints=allowed_endpoints, **filters
    )
    if not instances:
        return None

    configured = self._scheduler_type_for_role(role)
    policy = get_builtin_endpoint_policy(configured)
    ranked, actual = policy.rank(
        self, instances, role, req_info,
        top_k=policy.candidate_count(self, role),
    )
    if not ranked:
        return None

    return await self._commit_ranked(
        role, req_info, instances, ranked, configured, actual,
        allowed_endpoints=allowed_endpoints, commit_once=commit_once, **filters,
    )
```

**策略接口保持原有调用形式。** [`BuiltinEndpointPolicy.rank()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/builtin_endpoint_policy.py#L65) 继续接收实例序列。适配器只需要知道有哪些端点可选，入口无需判断候选来自哪种路由。`configured` 记录用户配置，`actual` 记录实际完成排序的策略，策略内部降级时两者可能不同。

| `decode_scheduler_type` | 适配器如何使用实例视图 |
| --- | --- |
| `round_robin` | 先轮询仍有候选的实例，再在实例可见的端点中轮询 |
| `load_balance` | 仅比较可见端点，计算实例平均负载时保留原始端点总数 |
| `dynamic_bucket` | 保留原名册确定的实例桶归属，只在有可见端点的桶内选点 |
| `dfr_load_balance`（新增） | 按可见端点键读取等待数和 KV 占用率，见下一节 |

**裁剪候选时要保留原始统计。** 例如，实例 7 的[平均负载计算](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/policy/load_balance.py#L83)用到了端点数量。本次只能选 D1，实例总负载仍由两个端点承担，计算均值时分母仍是 2。实现时需让评分读取原始统计，让枚举读取视图。动态分桶也按原布局确定桶号，再按视图筛选桶内端点。策略内部降级必须继续使用同一视图。

### 4.3 DFRLoadBalancePolicy 如何排序

`DFRLoadBalancePolicy` 和其余三种 D 侧策略并列。只有配置 `decode_scheduler_type=dfr_load_balance` 时，Worker 才通过 `_DFRLoadBalance` 适配器执行以下排序。适配器调用 [`read_decode_load()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L2478) 读取本地最新的 Decode 负载快照，按视图中的端点键匹配样本，核对名册版本、物理 DP 归属和有效期。普通 D 和直派 D 使用同一套读数与排序逻辑。

1. 取 `waiting` 最小的端点。只剩一个就直接选中。
2. 最小值为 0 时，若有可信的 KVUsage，保留其中占用率最低者。部分读数未知时只比较已知值，全部未知时保留所有零等待端点。
3. 最小值大于 0 时跳过 KVUsage 比较。最终仍有多个候选时等概率随机选一个。

回到第 3 节，假设过滤后仍有 D1、D2，调度时的最新读数与 Gate 检查时相同，两者等待数都是 0。配置为 `dfr_load_balance` 时，D2 的 KV 占用率为 35%，低于 D1 的 60%，因此选中 **D2 `(8, 0)`**。如果两者等待数都是 1，就在 D1、D2 之间随机选。保持 `Q` 和负载不变，只把配置改成 `round_robin`，若轮到 D1 所在的实例 7，则跳过不合格的 D0，选中 **D1 `(7, 1)`**。

**准入与排序使用负载的时机不同。** Gate 以 `max_waiting_requests` 为上限淘汰过载端点，所有直派请求都要过这道检查。排序时只比较视图内的候选，读到其他端点变空闲也不能把它们加回来。普通 D 可以独立使用这项策略，无需检查池前缀或套用直派门限。

本文建议等待数样本不全或过期时，适配器在同一视图内降级到 `load_balance` 并记录原因。降级只改变排序算法。直派目标在扣账前仍须通过准入复核，缺少可信的等待数或已经排队超限时禁止扣账。

### 4.4 从选点到发送

`allowed_endpoints` 只规定选择范围。直派还要保证选中的物理端点与探测时属于同一进程，并且只尝试一次扣账。这两项要求放在提交阶段。下面给出一种绑定方式，`commit_once` 是提案中的可选提交回调，只在本次直派有效。

```python
# Dispatch 为一次直派绑定提交操作，不修改共享 Scheduler
from functools import partial

evidence = selection.evidence
commit_once = partial(
    scheduler.allocate_decode_first,
    validate_evidence=evidence.validate,
    prompt_length=evidence.max_prompt_length,
)
select_and_allocate = partial(
    scheduler.select_and_allocate, commit_once=commit_once
)
```

Dispatch 将这个局部的 `select_and_allocate` 交给 `PDHybridRouter`，由 Router 按第 4.1 节申请资源。`_commit_ranked()` 在有单次提交回调时，只取排序第一名，核对物理端点键属于本次视图，再执行 `await commit_once(req_info, target)`。回调绑定的[指定端点分配](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L1651)在最新名册中重新解析目标，调用 `evidence.validate(target)`，然后对工作负载共享内存（SHM）执行一次比较并交换（CAS）。返回的是真实实例、端点和扣账量，临时视图到这里即可丢弃。

普通申请沿用已有提交与重试逻辑。直派跳过普通负载均衡的[全池重选](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L2013)和动态分桶的[同桶扩展](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/builtin_endpoint_policy.py#L291)。工作量沿用[角色配置的计量规则](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L1689)，动态分桶使用批内最长输入长度，新策略沿用普通负载均衡的计量方式。

{{< mermaid >}}
sequenceDiagram
    participant R as PDHybridRouter
    participant S as Scheduler
    participant W as Workload SHM
    participant D as D2
    Note over R,S: 策略已选中 D2，尚未扣账
    S->>S: 核对视图成员与 D2 证据
    alt 复核失败
        S-->>R: None，未扣账
    else 复核通过
        S->>W: 固定 D2，尝试一次 CAS
        alt 竞争失败，确认未提交
            W-->>S: 未扣账
            S-->>R: None，不改选 D1
        else 扣账成功
            W-->>S: 已提交
            S-->>R: 实例、端点、扣账量
            R->>R: 登记额度，发送前复核 D2
            alt 目标仍有效
                R->>D: 发送裸请求
                D-->>R: 返回推理结果
            else 证据失效
                R->>R: 取消发送
            end
            R->>S: 按回执释放 D2 额度
            S-->>R: 释放结果
        end
    end
{{< /mermaid >}}

[证据复核](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/decode_first/routing.py#L312)使用原始探测结果和 Worker 本地状态，不重复查池。PR 中的校验函数绑定了一个预先选定的端点，本方案让 `validate(key)` 按实际选中端点的键查找证据。第一次在 CAS 前检查进程替换、证据过期、配置变化和负载超限。第二次在取得 HTTP 连接、真正发送前检查分配回执、目标地址和证据。即使此时 D1 更空闲，也不能用 D2 的回执向 D1 发送请求。图中省略了提交结果未知的情况，相关处置见第 5.3 节。

## 5. 直派失败后如何回退

### 5.1 新请求与会话接续

Gate 没有找到共同候选时，请求从 `UnifiedPDRouter.handle_request()` 正常开始。此时没有 DFR 分配，也没有需要交接的直派尝试。

若已进入 Hybrid 并尝试直派，请求已经登记过。入口预先准备好普通 PD 使用的协调模式、共享响应与 `PDDispatchSession`，将接续方法交给本次 Hybrid 请求。满足回退条件时，直接调用 [`dispatch_stream(session)`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/strategies/unified_pd.py#L750) 或 [`dispatch_nonstream(session)`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/strategies/unified_pd.py#L890)。这样只登记和注销一次请求，尝试序号连续，普通 PD 保有自己的完整重试预算。

### 5.2 一次首包前失败

下面走一遍 D2 已接受请求、首个可见帧到达前发生可回退错误的情形。以 Handoff 和 P 侧启用 KVA 为例。

{{< mermaid >}}
sequenceDiagram
    participant H as PDHybridRouter
    participant D as D2
    participant S as Scheduler
    participant P as UnifiedPDRouter
    participant C as KV Conductor

    H->>D: 裸请求
    D-->>H: 已收到响应头，尚无可见输出
    D-->>H: 可回退的传输错误
    H->>S: 释放本次 D2 额度
    alt 确认释放，且请求仍活动、响应未提交
        S-->>H: 释放成功
        H->>P: dispatch_stream(session)
        P->>S: 使用原调度接口申请 P
        S->>C: P 侧 KVA 独立查询
        C-->>S: 本次 P 选点的命中信息
        S-->>P: P 分配回执
        P->>P: 等待 P 返回传输参数
        P->>S: 申请 D，省略 allowed_endpoints
        S->>S: 按 D 侧配置选点
        S-->>P: 普通 D 分配回执
        P->>P: 向获配的 D 请求解码
        P-->>H: 沿用原客户端响应返回
    else 释放不明、请求取消或响应已提交
        H->>H: 停止接续，按原请求收尾
    end
{{< /mermaid >}}

回退不重入 Gate。`UnifiedPDRouter` 使用原有 `SchedulingFacade`，不继承直派的 `allowed_endpoints`、证据或单次提交回调。若配置仍为 `dfr_load_balance`，普通 D 仍按等待数排序，策略可以重新看到 D0 和 D3。即使 D3 无法独立补算输入 B，普通 PD 也可以由 P 完成预填充后再交给 D3 解码。

若 P 配置了 KVA 且实际进入亲和排序，P 侧独立查询 Conductor。Trigger 在回调申请 P 时才进行这一步。直派成功时没有 P 查询。若普通 PD 后续还需拓扑降级，新的普通 Hybrid 请求同样不继承直派约束。

### 5.3 回退的判定边界

| 发生了什么 | 处理方式 |
| --- | --- |
| 过滤后无可选端点、策略无结果、扣账前复核失败，或 CAS 明确未提交 | 无需归还 D 额度，请求仍活动时接续普通 PD |
| 扣账成功，本地登记失败 | 确认本次扣账回滚且没有未厘清的旧账，再决定接续 |
| 扣账后发送前复核失败，或首包前发生允许回退的错误 | 确认 D 额度已释放且请求仍活动，再接续普通 PD |
| 扣账或释放结果未知、请求已取消 | 终止接续，不分配 P，不重复扣减 |
| 流式响应已进入提交阶段，或非流式 D 已完成但本地整形失败 | 不发起第二次推理，按当前响应状态收尾 |
| 已得到成功 JSON 或 SSE 已发出 `[DONE]`，随后释放失败 | 单独记录释放问题，保留原响应，不追加错误 |

普通 Hybrid 收到引擎响应头就可能满足提交条件。DFR 沿用 [#1873 的按次提交条件](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/decode_first/dispatcher.py#L431)，需要 `decode` 和 `output` 同时就绪。只收到响应头或 SSE 注释心跳时仍有机会回退。首个可见帧就绪，提交条件一旦锁定（`commit_sealed`），就停止接续。切回普通 PD 时恢复对应协议的提交条件。

## 6. 配置与代码改动

### 6.1 用户配置

`decode_first.enabled` 控制是否尝试跳过 P，默认关闭。`decode_scheduler_type` 控制所有进入内置选点的 D 请求，默认仍为 `load_balance`。两者独立配置。下面的 `user_config.json` 片段同时开启直派和第 4.3 节的等待数排序，`dfr_load_balance` 是本提案新增的 Decode 策略值，需完成注册后才能使用。

```json
{
  "motor_coordinator_config": {
    "scheduler_config": {
      "prefill_scheduler_type": "kv_cache_affinity",
      "decode_scheduler_type": "dfr_load_balance",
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

| `decode_first.enabled` | `decode_scheduler_type` | Gate 通过时 | 关闭直派、Gate 未通过或回退时 |
| --- | --- | --- | --- |
| `false` | `load_balance` | 不运行 Gate | 在普通候选内按负载评分 |
| `false` | `dfr_load_balance` | 不运行 Gate | 在普通候选内按等待数排序 |
| `true` | `load_balance` | 在交集内按负载评分 | 在普通候选内按负载评分 |
| `true` | `dfr_load_balance` | 在交集内按等待数排序 | 在普通候选内按等待数排序 |

只想开启直派时，保留现有的 D 侧策略即可。只想改变 D 的排序算法时，修改 `decode_scheduler_type` 即可，配置策略本身不会触发查池。

`enable_pd_separation_fallback_to_hybrid` 继续控制拓扑降级。关闭拓扑降级时，只有原本就能正常执行 PD 的请求才可能通过 DFR Gate，DFR 不能绕过基础拓扑限制。

启用直派时，部署侧需在 D 上开启前缀缓存和连接器读池能力，按需开启补算前缀写回，并保证 Obs 能采集物理 D 的等待数。MemCache 共享 CPU 池场景需确认 `kv_conductor_config.global_hit=true`。配置热更新改变有效值后，尚未发送的直派请求重新核验，已发给引擎的请求按原生命周期完成。

### 6.2 四个 PR 中哪些逻辑可以复用

| 实现基础 | 保留 | 这次调整 |
| --- | --- | --- |
| [#1870 请求会话](https://gitcode.com/Ascend/MindIE-Motor/pull/1870) | `PDDispatchSession`、按次登记与释放、普通 PD 接续 | 在请求入口传入普通 PD 的接续方法，避免两个 Router 相互导入 |
| [#1871 物理端点分配](https://gitcode.com/Ascend/MindIE-Motor/pull/1871) | Obs 快照、名册校验、指定端点一次 CAS 和分配回执 | 公共过滤生成只读实例视图，直派在提交阶段固定目标并复核证据 |
| [#1872 探测与选点](https://gitcode.com/Ascend/MindIE-Motor/pull/1872) | 池前缀解析、批内交集、waiting 和 KVUsage 规则 | Gate 返回物理端点交集与证据，等待数排序独立注册并读取本地负载 |
| [#1873 直派与回退](https://gitcode.com/Ascend/MindIE-Motor/pull/1873) | 裸请求构造、发送前检查、熔断、流式提交和回退条件 | 移除专用 Router，Hybrid 复用单次派发逻辑，探测和选点分别移到入口与调度层 |

实现时需要同时检查以下接口。

1. **策略注册。** 在 `SchedulerType` 增加 `DFR_LOAD_BALANCE = "dfr_load_balance"`，只允许配置在 Decode 侧。在 `scheduler/policy/dfr_load_balance.py` 实现 `DFRLoadBalancePolicy`，同步注册到 `SchedulingPolicyFactory` 和 Worker 的 `_BUILTIN_POLICIES`。后者用 `_DFRLoadBalance` 适配器调用算法。只改枚举会导致 Worker [查表未命中后使用轮询](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/builtin_endpoint_policy.py#L329)。
2. **候选过滤。** 在 `SchedulingFacade` 和 `AsyncSchedulerClient` 之间传递 `allowed_endpoints`。缓存命中和刷新后的名册都先按实例过滤，再按端点键构造只读视图。统一适配原有策略读取的实例属性、评分分母和桶归属。
3. **负载观测。** 开启直派或选用 `dfr_load_balance` 都需要启动 Decode 负载采集与读取。即使 Gate 关闭，普通 D 也要能取得等待数。只有 Gate 发起 DFR 池探测。
4. **提交与派发。** Dispatch 为直派绑定一次提交操作。`DecodeOnlyDispatcher` 接收分配回执，保留裸请求构造与发送前校验，不再调用 `prepare_selection()` 或 `allocate_decode_first()`。

除新增的 Decode 策略配置值外，改动集中在 Coordinator 内部。外部推理 API、引擎的 PD 协议和 Conductor 的 `/query` 均保持现有形式。入口根据 Gate 决策和本次执行结果记录 DFR 指标，分别统计 Gate 通过、分配成功、实际发送和最终成功。选点日志同时记录配置策略和实际策略，便于识别策略内部降级。

## 7. 如何验证

以下是设计验收条件，尚未在这套新调用关系上执行。用第 3 节的同一批输入，固定 `Q = {D1, D2}`，仅切换 `decode_scheduler_type`。在 `dfr_load_balance` 下应选中 D2，在 `round_robin` 下将轮询位置固定到实例 7 则应选中 D1。两次都要核对策略返回、SHM 扣账和实际发送指向同一物理端点。按请求 ID 和尝试序号关联 Gate 候选数、公共过滤后的端点数、配置策略、实际策略和最终分配键。避免在日志中记录原始 token。

| 测试层次 | 输入或故障 | 预期结果 |
| --- | --- | --- |
| Gate 单测 | 命中率等于门限，补算量或等待数等于上限 | 命中率相等拒绝，后两者相等允许 |
| Gate 单测 | 两条输入各自命中，合格端点没有交集 | 走普通 PD，D 按配置在普通候选内选点 |
| Gate 集成 | 一个探测超时、返回异常或触发并发上限 | 整批走普通 PD，迟到结果不能触发直派。取消则中止此次请求 |
| 入口回归 | 关闭开关、readiness、精度探测、EPD 或纯 Hybrid 拓扑 | 不发起 DFR 查询，原有约束和降级行为保持不变 |
| 配置与注册 | 交叉验证第 6.1 节四种组合，另测 P 侧误配新策略 | 开关控制是否尝试直派，D 策略按配置解析，P 侧误配报错 |
| 策略单测 | `dfr_load_balance` 下零等待、非零并列、KVUsage 部分或全部缺失 | 按第 4.3 节规则选择，输出始终属于合格集合 |
| 公共过滤 | 分别传入 `None`、空集和 `{(7, 1), (8, 0)}` | 原范围、无候选、仅 D1 和 D2。缓存命中和刷新路径结果一致 |
| 实例视图 | 实例 7 只允许 D1，同时有普通请求读取实例 7 | 直派只枚举 D1，普通请求仍可见 D0、D1，实例评分分母为 2，原桶归属不变 |
| 调度集成 | 四种 D 策略分别处理同一 `Q`，令 D3 负载最低 | 仅 D1、D2 可选，轮询、分桶、内部降级和扣账都不扩大范围 |
| 名册变化 | Gate 通过后实例 8 熔断，再令实例 7 也不可用 | 先只剩 D1，随后无候选，不调用策略或 CAS，不在全池补选 |
| 并发与回退 | 同一 Worker 并发处理普通 D、普通 Hybrid 和直派，随后直派回退 | 角色配置不变，候选互不污染，回退后普通 D 可选 `Q` 外端点，原有绑定和插件仍生效 |
| 观测缺失 | 配置 `dfr_load_balance`，排序时等待数过期 | 在同一视图内降级，普通 D 可继续。直派目标若复核仍缺证据则不扣账 |
| 原生 SHM | 选中 D2 后发生 CAS 冲突，D1 仍空闲 | 只尝试一次 D2 扣账，未改选 D1，普通 PD 可接续 |
| Worker 联调 | 扣账后进程重启、配置变化或证据过期 | 不向失效目标发送，确认释放后才接续 |
| 流式与非流式 | 首包前后断连、取消、回滚不明、响应整形失败 | 对照第 5 节检查提交状态、请求登记次数和 P/D 额度 |
| 真实池化部署 | 冷首问、热续问、批量输入及 Handoff、Trigger 两种回退 | 核对引擎实读池量、P 调用次数、输出正确性、额度归还及 KVA 查询顺序 |

**性能验证需要同时衡量直派收益和未通过 Gate 的成本。** 探测前移后，Router 选择阶段也会包含等待 Conductor 回包的时间。固定模型、池状态和并发，先保持 D 侧策略不变，对比直派开关前后。再固定直派开关，对比不同策略。两组实验分别记录 Gate 耗时、策略耗时、CAS 冲突、直派率、回退原因、吞吐、TTFT 和 TPOT。回退样本要区分 DFR 查询与普通 P 的 KVA 查询。

[RFC #913](https://gitcode.com/Ascend/MindIE-Motor/issues/913) 写的是单次探测超时 30 ms，当前 [`PoolPrefixProber`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/decode_first/probe.py#L27) 采用每条物理输入 3,000 ms、每 Worker 最多 64 个在途探测。本次重构暂沿用 PR 的超时预算，另行验证慢查询对回退请求的影响。RFC 的决策额外耗时 P99 ≤ 5 ms 仍是待验证的性能目标。
