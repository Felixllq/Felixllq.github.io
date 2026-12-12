---
title: "Decode-First Routing：选路与选点"
date: 2026-12-10
lastmod: 2026-12-12
draft: false
tags: ["Drafts", "MindIE Motor", "DFR", "Coordinator", "PD Disaggregation"]
categories: ["Design Drafts"]
summary: "在 PD 分离部署中，Gate 判断整批请求能否跳过 Prefill，PDHybridRouter 执行单端点推理，Scheduler 调用 DFRLoadBalancePolicy 选择物理 Decode 端点并完成扣账。"
---

在 Prefill（P）和 Decode（D）分离的集群里，一条续问包含 8,192 个 token，其中前 7,936 个 token 的 KV 已保存在共享池中。能读到这段前缀的 D 只需补算 256 个 token。如果这个 D 的队列也足够短，可以直接让它完成推理，省去 P 侧排队和 P→D 的 KV 传输。

这里要依次回答两个问题。**能否跳过 P？如果能，由哪个 D 执行？** 第一个问题必须在申请 P 之前回答。第二个问题则需要结合调度时的名册与负载。

本方案为 Decode-First Routing（DFR）增加请求级准入检查（Availability Gate），找出能承接整批输入的物理 D。只要有共同候选，就复用 `PDHybridRouter` 执行单端点推理。Router 将候选范围交给 Scheduler，**由 Scheduler 调用 `DFRLoadBalancePolicy` 选点并完成扣账**。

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

假设 `prefill_scheduler_type=kv_cache_affinity`，`decode_scheduler_type=load_balance`。在没有指定目标、会话绑定或外部插件介入时，Worker 内的 `AsyncSchedulerClient` 按[角色读取策略](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L1177)，过滤候选，再通过[内置策略适配器](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/builtin_endpoint_policy.py#L184) 调用选点算法。

| Router 申请的资源 | Scheduler 调用的算法 | 何时查询 KV Conductor |
| --- | --- | --- |
| 普通 P | `KvCacheAffinityPolicy` | 进入 P 选点后，查询前缀命中用于排序 |
| 普通 D | `LoadBalancePolicy` | 该策略不查询 |
| 携带 DFR 约束的 D（提案） | `DFRLoadBalancePolicy` | Gate 已查询，选点时只读快照 |

KV Cache Affinity（KVA）解决的是“已经要用 P，哪个 P 的预填充成本更低”。查询不可用或命中率未过门限时，KVA 可以退到普通负载均衡，仍然申请 P。DFR 的探测决定是否需要申请 P，必须放在首次 P 分配之前。两处查询可以使用相同的 `POST /query` 接口，各自的结果服务于不同的决定。

## 2. 选路与调度的职责

[PR #1873 的入口](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/dispatch.py#L259) 在普通 PD 可用、开关开启且有请求信息时先选择 `DecodeFirstRouter`。进入 Router 后，[`prepare_selection()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/decode_first/routing.py#L194) 一次完成池探测、批内过滤、负载比较和目标绑定，随后把选定端点交给 Scheduler 扣账。

本方案以批内候选交集为界，拆分 `prepare_selection()`。Gate 负责探测和过滤，得到交集就结束。Scheduler 负责在交集内选点并提交分配。Router 负责向引擎派发、处理响应和控制回退。

### 2.1 两种执行方式

`UnifiedPDRouter` 协调 P 和 D，`PDHybridRouter` 将完整请求交给单个端点。DFR 成功时只有一个 D 参与推理，因此沿用后者。普通 Hybrid 的 [`_resolve_candidate_roles()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/strategies/pd_hybrid.py#L171) 按混部实例（U）→ P → 支持 `decode_colocation` 的 D 查找可用角色。DFR 发生在 P 仍然可用时，沿用这个顺序就会优先选到 U 或 P。

因此，**携带 DFR 约束的 Hybrid 请求固定申请 `ROLE_D`**。普通 Hybrid 继续保留原来的角色顺序。即使两种请求同时到达同一个 Worker，也各自使用本次选路结果。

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
    D -->|D 与候选约束| S
    S -->|普通申请| C["原有策略"]
    S -->|DFR 申请| F["DFRLoadBalancePolicy"]
    classDef direct fill:#dff4ec,stroke:#208566,color:#114536
    classDef gate fill:#fff2cf,stroke:#b58118,color:#644806
    class D,F direct
    class G gate
{{< /mermaid >}}

基础拓扑判断也供 readiness 和推理可用性检查使用，继续只看拓扑。只有 `unified_pd` 分支的用户请求才可能触发池探测。普通 Hybrid 可以来自原生混部或拓扑降级，DFR 则是健康 PD 拓扑下的主动选择。统计降级次数应看基础拓扑给出的原因，单看 Router 类名会把直派误计成降级。

### 2.2 类图与调用方向

两个 Router 都通过 `SchedulingFacade` 申请资源，Worker 中由 `AsyncSchedulerClient` 实现这个接口。下图省略策略适配器，虚线箭头指向被调用方，空心三角表示接口实现。

{{< mermaid >}}
classDiagram
    direction TB
    class UnifiedPDRouter {
        dispatch_stream(session)
        dispatch_nonstream(session)
    }
    class PDHybridRouter {
        handle_request()
    }
    class SchedulingFacade {
        select_and_allocate(role, req, dfr)
    }
    class AsyncSchedulerClient {
        select_and_allocate()
        allocate_decode_first()
    }
    class KvCacheAffinityPolicy
    class LoadBalancePolicy
    class DFRLoadBalancePolicy {
        select(candidates)
    }
    UnifiedPDRouter ..> SchedulingFacade : 按协议申请
    PDHybridRouter ..> SchedulingFacade : 申请单端点
    SchedulingFacade <|.. AsyncSchedulerClient
    AsyncSchedulerClient ..> KvCacheAffinityPolicy : P 或 U 亲和
    AsyncSchedulerClient ..> LoadBalancePolicy : 普通负载均衡
    AsyncSchedulerClient ..> DFRLoadBalancePolicy : DFR 选点
{{< /mermaid >}}

这个分工允许同一角色使用不同的选点规则。普通 PD 的 D 仍按用户配置调度，DFR 的 D 则受本次池探测结果约束。Router 不持有策略对象，也无需知道等待数和 KV 占用率如何比较。

## 3. Gate 如何判断整批直派

### 3.1 先检查请求和部署

Gate 在分词和 Render 结果可用后运行。只有能确认实际发往 D 的物理 token 序列时，池查询才有意义。以下情况直接保留普通 PD 路径，跳过 DFR 查询。

- 开关关闭、内部精度探测、带有 `SchedulingConstraint` 的请求，或 DFR 健康熔断器已打开。
- 自带 `kv_transfer_params`、`ec_transfer_params`，需要 EPD 编码，或无法确认缓存身份、实际 token 与发送内容一致。
- 没有具备 `decode_colocation` 能力且与 P 协议兼容的 vLLM D，或者 P/D 的 TP、PP、PCP、DCP 不匹配。
- 共享池注册、模型、块大小、候选进程或物理 DP 归属无法核实。

前置检查通过后，`DFRFilter` 通过 `PoolPrefixProber` 为每条物理 prompt 发起一次 `POST /query`，使用实际 token、模型、租户和相应的缓存身份。同一份回包可以评估多个端点。即使集群有几十个 D，下面这个双输入请求也只需两次探测。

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
    F-->>G: Q、负载快照与证据
    G-->>S: 直派约束或未通过
{{< /mermaid >}}

对每个 D，Filter 在它可访问的共享池介质中取最长连续根前缀。各层块数不能直接相加，D 本地 HBM 命中也不计入该值。

### 3.2 求批内候选交集

设一条输入有 `n` 个 token，物理 D 可以读取的池前缀覆盖 `m` 个 token。该端点必须同时满足以下三个条件。

```text
命中率      m / n >  min_hit_ratio
补算量      n - m <= max_uncached_tokens
排队数    waiting <= max_waiting_requests
```

排队数来自 Obs 采集的引擎快照。样本缺失、过期或无法归属到当前物理 DP 时，剔除该端点。KV 占用率只在稍后的选点中用于打破平局，缺失时仍可通过准入。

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

Gate 到这里就可以返回 `Q`。若交集为空，即使每条输入分别能找到合格端点，整批仍走普通 PD。

### 3.3 选路伪代码

草案用 `RouteSelection` 同时返回 Router 类型和可选的 `dfr` 字段。它只携带这次申请的约束，策略实现由 Scheduler 决定。`DFRConstraints` 仅允许出现在 `PDHybridRouter` 的直派请求上。

```python
@dataclass(frozen=True)
class RouteSelection:
    router_type: type[BaseRouter]
    dfr: DFRConstraints | None = None


async def select_router_class(
    scheduler, req_info=None, config=None, *, dfr_gate=None
) -> RouteSelection:
    base = await evaluate_routing_availability(scheduler, config)
    # 省略既有的拓扑日志和降级指标。
    if base.router_name == "hybrid":
        return RouteSelection(PDHybridRouter)
    if base.router_name != "unified_pd":
        raise HTTPException(status_code=503, detail=base.detail)

    ordinary = RouteSelection(UnifiedPDRouter)
    if req_info is None or config is None or dfr_gate is None:
        return ordinary

    limits = await dfr_gate.evaluate(req_info, config, scheduler)
    if limits is None or not limits.candidates:
        return ordinary

    return RouteSelection(PDHybridRouter, dfr=limits)
```

Gate 将探测超时、过载和证据不足归为未通过，并记录具体原因。客户端取消继续向上传播。`dispatch.handle_request()` 根据 `selection.router_type` 创建 Router，将 `selection.dfr` 交给本次 Hybrid 请求。内部精度探测只读取 `router_type`，沿用原有调度约束。

## 4. Scheduler 如何选点

### 4.1 Router 传递的约束

选择 Hybrid 后，Router 还不知道最终会发给 D1 还是 D2。`DFRConstraints` 是 Worker 内只读的请求级数据，生命周期到本次直派结束为止。

| 字段或方法 | 含义 | 使用位置 |
| --- | --- | --- |
| `candidates` | 合格物理端点键的不可变集合 `Q` | Scheduler 限定选点范围 |
| `loads` | 按端点保存可信的 waiting 和可选的 KVUsage | 选点策略比较负载 |
| `max_prompt_length` | 批内最长物理输入的 token 数 | 沿用动态分桶部署的计量方式 |
| `validate(key)` | 用原始证据和 Worker 最新状态同步检查指定目标 | CAS 前和引擎发送前各检查一次 |

`validate(key)` 捕获原始输入、配置、名册版本、地址、进程、池覆盖和样本有效期。将 [PR 中绑定单一目标的校验](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/decode_first/routing.py#L312) 改为按物理端点键查询原始证据，Scheduler 选定端点后再固定目标。复核只读本地状态和原始探测回包，不再发起网络查询。数据结构放在调度接口所在的 domain 层，Scheduler 不需要导入 Router。

以下是 `PDHybridRouter` 的资源申请部分。携带约束时跳过默认的 U → P → D 角色选择，也跳过普通 Hybrid 的重试循环。

```python
# PDHybridRouter 内部，仅展示本次直派的资源申请
allocation = await self._scheduler.select_and_allocate(
    PDRole.ROLE_D,
    self.req_info,
    dfr=selection.dfr,
)
```

`SchedulingFacade.select_and_allocate()` 与 `AsyncSchedulerClient.select_and_allocate()` 同步增加可选的关键字参数 `dfr=None`。返回值沿用 `(instance, endpoint, workload)` 或 `None`。Router 依据实际分配回执登记和释放额度，不能在本地根据候选推算扣账结果。

### 4.2 在 Scheduler 内选择策略

普通 [`select_and_allocate()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L1728) 支持会话绑定、外部插件、普通策略排序和冲突重选。这些机制都可能改变目标。DFR 复用调度入口，在上述逻辑之前识别本次约束，进入限定候选的分支。

下列伪代码中的 `_select_and_allocate_ordinary` 代表原有流程，`_DFRLoadBalance` 是拟增加的内置策略适配器。若调用方还指定了固定实例、冲突的引擎或能力约束，`_conflicts_with_dfr()` 拒绝本次直派。

```python
# AsyncSchedulerClient
async def select_and_allocate(
    self, role, req_info, *, dfr=None, **options
):
    if dfr is None:
        return await self._select_and_allocate_ordinary(
            role, req_info, **options
        )

    if role != PDRole.ROLE_D or not dfr.candidates:
        return None
    if req_info.scheduling_constraint is not None:
        return None
    if self._conflicts_with_dfr(options):
        return None

    # 刷新负载，执行引擎、能力、熔断和优先级等公共过滤。
    instances = await self._eligible_decode_instances(req_info)
    policy = _DFRLoadBalance(dfr.candidates, dfr.loads)
    ranked, _ = policy.rank(self, instances, role, req_info, top_k=1)
    if not ranked:
        return None

    instance, endpoint, _ = ranked[0]
    target = (instance.id, endpoint.id)
    if target not in dfr.candidates:
        return None

    return await self.allocate_decode_first(
        req_info, target,
        validate_evidence=lambda key: key == target and dfr.validate(key),
        prompt_length=dfr.max_prompt_length,
    )
```

这里有两个实现细节会直接影响结果。

1. **策略适配器按请求构造。** 沿用 [`BuiltinEndpointPolicy.rank()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/builtin_endpoint_policy.py#L65) 的调用形式。`_DFRLoadBalance` 将通过公共过滤的实例展开到端点，与 `Q` 求交，只把交集内的键和负载交给 `DFRLoadBalancePolicy.select()`。适配器返回至多一个候选。共享策略对象不保存请求数据，用户配置中也不新增策略名。
2. **选点与扣账分开。** 在首次选点前，公共过滤可以继续缩小 `Q`。目标一旦确定，就复用 [`allocate_decode_first()`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/scheduler/runtime/scheduler_client.py#L1651) 做指定端点扣账。普通 D 策略仍决定工作量的计量方式，但不会再次参与 DFR 排序。普通分配中的全局重选和 CAS 重试只保留在原路径中。

### 4.3 等待数与 KV 占用率

等待数在两个阶段各用一次。Gate 用它排除过载端点，Policy 用它比较剩余端点。策略按以下顺序缩小并列集合。

1. 取 `waiting` 最小的端点。只剩一个就直接选中。
2. 最小值为 0 时，若有可信的 KVUsage，保留其中占用率最低者。部分读数未知时只比较已知值，全部未知时保留所有零等待端点。
3. 最小值大于 0 时跳过 KVUsage 比较。最终仍有多个候选时等概率随机选一个。

回到第 3 节的例子，若公共过滤后仍有 D1、D2，两者等待数都是 0。D2 的 KV 占用为 35%，低于 D1 的 60%，因此本次选中 **D2 `(8, 0)`**。如果两者等待数都是 1，就在 D1、D2 之间随机选。

### 4.4 从选点到发送

下图从 Gate 已经给出 `Q = {D1, D2}` 开始。策略返回建议目标。只有在工作负载共享内存（SHM）中通过比较并交换（CAS）完成扣账，才会产生需要归还的调度额度。图中 Scheduler 对策略的调用包含适配器。

{{< mermaid >}}
sequenceDiagram
    participant H as PDHybridRouter
    participant S as Scheduler
    participant L as DFRLoadBalancePolicy
    participant W as Workload SHM
    participant D as D2

    H->>S: select_and_allocate(D, req, dfr)
    S->>S: 公共过滤，限定物理端点范围
    S->>L: select(D1, D2 的负载)
    L-->>S: D2
    S->>S: 复核 D2 的证据
    S->>W: 对 D2 尝试一次 CAS
    alt 明确竞争失败
        W-->>S: 未扣账
        S-->>H: None
        H->>H: 接续普通 PD
    else 扣账成功
        W-->>S: 已提交
        S-->>H: 实例、端点、扣账量
        H->>H: 登记额度，发送前复核 D2
        alt 目标仍有效
            H->>D: 发送裸请求
            D-->>H: 读池、补算、解码后返回
        else 证据已失效
            H->>H: 取消发送
        end
        H->>S: 按回执释放 D2 额度
        S-->>H: 释放结果
    end
{{< /mermaid >}}

两次复核保护不同的时间窗口。CAS 前检查选点以来是否发生进程替换、证据过期、配置变化或负载超限，并由 SHM 检查槽位、代际和预期负载。扣账后，登记额度和获取 HTTP 连接都可能挂起，因此真正发送前还要核对回执中的物理端点、目标地址和证据。只要 D2 仍合格，D1 变得更空闲不会改变本次选择。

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
        P->>S: 申请 P，不携带 DFR 约束
        S->>C: P 侧 KVA 独立查询
        C-->>S: 本次 P 选点的命中信息
        S-->>P: P 分配回执
        P->>P: 完成普通 PD 流程
        P-->>H: 沿用原客户端响应返回
    else 释放不明、请求取消或响应已提交
        H->>H: 停止接续，按原请求收尾
    end
{{< /mermaid >}}

回退没有重新进入 Gate，也没有把 `Q` 带入普通 PD。若 P 配置了 KVA 且实际进入亲和排序，P 侧独立查询 Conductor。Trigger 在回调申请 P 时才进行这一步。直派成功时没有 P 查询。若普通 PD 后续还需拓扑降级，新的普通 Hybrid 请求同样不继承直派约束。

### 5.3 回退的判定边界

| 发生了什么 | 处理方式 |
| --- | --- |
| Scheduler 没有可用候选、扣账前复核失败，或 CAS 明确未提交 | 无需归还 D 额度，请求仍活动时接续普通 PD |
| 扣账成功，本地登记失败 | 确认本次扣账回滚且没有未厘清的旧账，再决定接续 |
| 扣账后发送前复核失败，或首包前发生允许回退的错误 | 确认 D 额度已释放且请求仍活动，再接续普通 PD |
| 扣账或释放结果未知、请求已取消 | 终止接续，不分配 P，不重复扣减 |
| 流式响应已进入提交阶段，或非流式 D 已完成但本地整形失败 | 不发起第二次推理，按当前响应状态收尾 |
| 已得到成功 JSON 或 SSE 已发出 `[DONE]`，随后释放失败 | 单独记录释放问题，保留原响应，不追加错误 |

普通 Hybrid 收到引擎响应头就可能满足提交条件。DFR 沿用 [#1873 的按次提交条件](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/decode_first/dispatcher.py#L431)，需要 `decode` 和 `output` 同时就绪。只收到响应头或 SSE 注释心跳时仍有机会回退。首个可见帧就绪，提交条件一旦锁定（`commit_sealed`），就停止接续。切回普通 PD 时恢复对应协议的提交条件。

## 6. 配置与代码改动

### 6.1 用户配置

沿用 RFC 的四项 DFR 配置，默认 `enabled=false`。下面是开启直派的示例，可合并到现有 `user_config.json`。普通 P、D 的策略可以保留现场配置。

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

`decode_scheduler_type` 仍控制普通 D 选点，用户无需把它改成 DFR 策略。`enable_pd_separation_fallback_to_hybrid` 继续控制拓扑降级。关闭拓扑降级时，只有原本就能正常执行 PD 的请求才可能通过 DFR Gate，DFR 不能绕过基础拓扑限制。

部署侧需在 D 上开启前缀缓存和连接器读池能力，按需开启补算前缀写回，并保证 Obs 能采集物理 D 的等待数。MemCache 共享 CPU 池场景需确认 `kv_conductor_config.global_hit=true`。配置热更新改变有效值后，尚未发送的直派请求重新核验，已发给引擎的请求按原生命周期完成。

### 6.2 四个 PR 中哪些逻辑可以复用

| 实现基础 | 保留 | 这次调整 |
| --- | --- | --- |
| [#1870 请求会话](https://gitcode.com/Ascend/MindIE-Motor/pull/1870) | `PDDispatchSession`、按次登记与释放、普通 PD 接续 | 在请求入口传入普通 PD 的接续方法，避免两个 Router 相互导入 |
| [#1871 物理端点分配](https://gitcode.com/Ascend/MindIE-Motor/pull/1871) | Obs 快照、名册校验、指定端点一次 CAS 和分配回执 | Scheduler 内部调用指定端点分配，Router 只负责申请资源 |
| [#1872 探测与选点](https://gitcode.com/Ascend/MindIE-Motor/pull/1872) | 池前缀解析、批内交集、waiting 和 KVUsage 规则 | Gate 返回交集与证据，Scheduler 调用新的选点策略 |
| [#1873 直派与回退](https://gitcode.com/Ascend/MindIE-Motor/pull/1873) | 裸请求构造、发送前检查、熔断、流式提交和回退条件 | 移除专用 Router，Hybrid 复用单次派发逻辑，探测和选点分别移到入口与调度层 |

代码上，将 `DFRLoadBalancePolicy` 放在 `scheduler/policy/dfr_load_balance.py`，在 `scheduler/runtime/builtin_endpoint_policy.py` 中增加 `_DFRLoadBalance` 适配器。`DecodeOnlyDispatcher` 接收已分配的资源，保留裸请求构造与发送前校验，不再调用 `prepare_selection()` 或 `allocate_decode_first()`。

改动范围限于 Coordinator 内部。外部推理 API、引擎的 PD 协议和 Conductor 的 `/query` 均保持现有形式。入口把原先按 Router 类名记录的 DFR 统计改为按本次约束和执行结果记录，分别统计 Gate 通过、分配成功、实际发送和最终成功。

## 7. 如何验证

以下是设计验收条件，尚未在这套新调用关系上执行。用第 3 节的数据验证时，Gate 应返回 `{D1, D2}`，策略应选中 D2。随后核对 SHM 扣账与实际发送是否都指向 `(8, 0)`。按请求 ID 和尝试序号关联记录，保留候选数量与决策原因，避免在日志中记录原始 token。

| 测试层次 | 输入或故障 | 预期结果 |
| --- | --- | --- |
| Gate 单测 | 命中率等于门限，补算量或等待数等于上限 | 命中率相等拒绝，后两者相等允许 |
| Gate 单测 | 两条输入各自命中，合格端点没有交集 | 走普通 PD，未调用 DFR 选点策略 |
| Gate 集成 | 一个探测超时、返回异常或触发并发上限 | 整批走普通 PD，迟到结果不能触发直派。取消则中止此次请求 |
| 入口回归 | 关闭开关、readiness、精度探测、EPD 或纯 Hybrid 拓扑 | 不发起 DFR 查询，原有约束和降级行为保持不变 |
| 策略单测 | 零等待、非零并列、KVUsage 部分或全部缺失 | 按第 4 节规则选择，输出始终属于合格集合 |
| 调度集成 | 并发执行普通 D、普通 Hybrid 和 DFR，另有会话绑定或插件 | 只有带 DFR 约束的申请使用新策略，其他请求的策略和绑定不变 |
| 原生 SHM | 选中 D2 后发生 CAS 冲突，D1 仍空闲 | 只尝试一次 D2 扣账，未改选 D1，普通 PD 可接续 |
| Worker 联调 | 扣账后进程重启、配置变化或证据过期 | 不向失效目标发送，确认释放后才接续 |
| 流式与非流式 | 首包前后断连、取消、回滚不明、响应整形失败 | 对照第 5 节检查提交状态、请求登记次数和 P/D 额度 |
| 真实池化部署 | 冷首问、热续问、批量输入及 Handoff、Trigger 两种回退 | 核对引擎实读池量、P 调用次数、输出正确性、额度归还及 KVA 查询顺序 |

**性能验证需要同时衡量直派收益和未通过 Gate 的成本。** 探测前移后，Router 选择阶段也会包含等待 Conductor 回包的时间。在相同模型、池状态和并发下对比开关前后，分别记录 Gate 耗时、策略耗时、CAS 冲突、直派率、回退原因、吞吐、TTFT 和 TPOT。回退样本要区分 DFR 查询与普通 P 的 KVA 查询。

[RFC #913](https://gitcode.com/Ascend/MindIE-Motor/issues/913) 写的是单次探测超时 30 ms，当前 [`PoolPrefixProber`](https://gitcode.com/linchen42/MindIE-Motor/blob/64bfb84023764c178f44b8c0a2d52a60056fc105/motor/coordinator/router/decode_first/probe.py#L27) 采用每条物理输入 3,000 ms、每 Worker 最多 64 个在途探测。本次重构暂沿用 PR 的超时预算，另行验证慢查询对回退请求的影响。RFC 的决策额外耗时 P99 ≤ 5 ms 仍是待验证的性能目标。
