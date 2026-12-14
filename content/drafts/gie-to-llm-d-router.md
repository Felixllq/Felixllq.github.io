---
title: "从 GIE 到 llm-d Router：智能推理路由架构演进与核心能力调研"
date: 2026-12-13T00:00:00+08:00
lastmod: 2026-12-14
draft: false
tags: ["GIE", "llm-d Router", "MindIE Motor", "NVIDIA Dynamo", "PD Disaggregation"]
categories: ["Engineering Notes"]
summary: "两个路由副本分别按最小负载选点，仍可能同时把请求派给 D1。本文从 GIE 的职责拆分和 llm-d 的请求时序出发，比较 llm-d Router、MindIE Motor 和 NVIDIA Dynamo 的选点、编排与状态同步机制。"
description: "从一条带两张图片的流式请求出发，跟踪 llm-d Router 的 EPP、Sidecar 和 Coordinator，再从服务发现、DP Rank 调度到跨副本状态同步，横向比较 llm-d Router、MindIE Motor 和 NVIDIA Dynamo 的十一项路由能力。"
---

两台 Decode 实例 D1、D2 分别有 2 个和 6 个在途请求。路由副本 R1、R2 读到同一份快照，随后各收到 4 个新请求。假设期间没有请求完成，两个副本都按最小负载选点，派发时立即更新本地计数。

**8 个新请求仍会全部发给 D1。** 在下一次同步前，R1 和 R2 各自看到的 D1 负载依次为 2、3、4、5，始终低于 D2 的 6。两个副本最后都把 D1 记为 6，实际在途数已达 10。

其中的请求 A 带有两张不同的图片和一段可复用的系统提示词，要求流式返回。图片经过 Encode（E），提示词经过 Prefill（P），随后由 Decode（D）逐个生成 token。P 计算结束到 D 取走键值缓存（KV Cache）之间，P 仍可能持有缓存块，而 D 甚至可能尚未选定。

[上一篇关于 EPD 部署的调研](/posts/vllm-ascend-epd-deployment-topologies/)讨论引擎侧的拆分方式。本文先沿请求 A 追踪 llm-d Router 的选点与编排，再结合 vLLM 分析 [Dynamo Router 的部署与进程边界](#dynamo-router-architecture)，最后[对比三套系统的十一项路由能力](#routing-capabilities)。

版本核对日期为 2026 年 12 月 13 日。GIE 对照 [v1.5.0][g15] 和 [v1.6.0][g16]。第四章比较的三个实现分别固定在 [llm-d Router 2565ed77][lroot]、[MindIE Motor 268d39b0][mroot] 和 [NVIDIA Dynamo v1.7.1][droot]。分支快照里的可选插件、示例配置和发布版默认值分开说明。[2.4.6](#conditional-decode) 和 [2.5.5](#producer-400ms) 包含本地模拟测试，其余数量和负载均为示例。验证范围不含集群压测或故障注入。

## 一、GIE v1.5 至 v1.6 的职责拆分 {#一从-gie-v15-到-v16完整-epp-迁到了哪里}

### 1.1 Hermes 的插件与框架依赖 {#11-从-hermes-的依赖说起}

[Hermes Router 2323c976][hroot] 的[入口][hmain]先注册自己的插件，再启动 [GIE v1.5.0 的 Runner][grunner]。插件的超时预算和失败后的执行顺序取决于 [Hermes 实际链接的框架版本][hmod]。两个 EPP 即使遵循同一套 [Endpoint Picker 协议][protocol]，分词插件可用的时间也可能不同。具体差异见 [2.5.5 的 400 ms 对照](#producer-400ms)。

### 1.2 迁移前后的职责分工

**迁移前**，GIE 同时维护网关扩展规范和完整 EPP。llm-d 的调度器把 GIE 当作 Go 库，另加 P/D 分离、精确 KV 感知等插件。两边各自构建 EPP 镜像。

**迁移后**，GIE 保留 `InferencePool`、EPP 协议、一致性测试和用于验证网关的轻量实现 LWEPP。完整 EPP、`InferenceObjective` 与 `InferenceModelRewrite` 归入 [llm-d Router][larch]。按请求体路由的 BBR 另迁到 [llm-d-inference-payload-processor][bbr]。具体归属见 [GIE v1.6.0 的仓库说明][gread]。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":32,"nodeSpacing":28,"padding":10}}}%%
flowchart TB
    subgraph new["v1.6 后的职责"]
      direction TB
      F["GIE · InferencePool 与 EPP 协议"]
      F --> G["一致性测试与 LWEPP"]
      F -.协议约束.-> H["llm-d Router · 完整 EPP"]
      H --- I["调度框架、插件与实现侧 API"]
    end
    subgraph old["v1.5 及之前"]
      direction TB
      A["GIE · API 与协议"] --> B["完整 EPP 框架及插件"]
      B --> C["GIE 的 EPP 镜像"]
      B -->|作为 Go 库| D["llm-d 调度器与扩展插件"]
      D --> E["llm-d 的 EPP 镜像"]
    end
{{< /mermaid >}}

### 1.3 为什么把完整 EPP 迁入 llm-d Router {#gie-decision}

**EPP 的开发重心已转向 llm-d，调度框架和主要插件却仍要跨仓协同。** 据[迁移提案 #2430][gissue]，P/D 分离、精确 KV 缓存感知等插件和同期的框架增强主要由 llm-d 社区推动。LoRA 亲和调度依赖各实例加载的适配器信息，按 KV Cache 利用率选点和预测时延也依赖引擎状态。[提案方认为][gengine]，有 vLLM、SGLang 等引擎开发者和模型开发者参与的 llm-d 社区，更适合推动这些优化随引擎演进。

当时 GIE 发布完整 EPP，llm-d 又将它作为 Go 库，加入插件后发布另一套镜像。例如，插件需要新接口时，GIE 要先提供接口，llm-d 再更新依赖、接入插件。两边还要[分别构建、发布和维护文档][gcost]。开发者难以判断改动该提交到哪边，用户也[难以判断哪个镜像包含所需功能][gdocs]。

迁入同一仓库后，框架接口和插件可以一起修改、测试和发布。[选点协议][ganswer]规定网关如何请求选点和接收结果，不指定算法。其他项目仍可按同一协议实现自己的 EPP。

### 1.4 完整 EPP 迁入后的关键变化 {#router-timeline}

下表按 llm-d Router 主线的合并或提交日期排列，均为 2026 年 UTC 时间。第一行是迁移基线，后面的记录区分代码迁入和新增行为。

| 日期（UTC） | 主线变化与对应 PR |
|---|---|
| 04-23 | [#870][r870] 从 GIE 迁入 EPP 主体、Runner 和相关 API，沿用已有的选点框架。 |
| 05-11 | [#1026][r1026] 数据准备接口从 `PrepareRequestData` 改为 `Produce`。 |
| 05-19 | [#1135][r1135] 新增 `file-discovery` 插件，读取 YAML 或 JSON 并可监听变更。 |
| 06-05 | [#1504][r1504] DataProducer 改为逐个计时，允许插件声明自己的预算。 |
| 07-06 | [#1727][r1727] 新增突发前缀亲和插件，在时间窗内联合分配共享提示词的请求。 |
| 07-09 | [#1872][r1872] 从独立仓库迁入 Coordinator。 |
| 07-28 | [#2134][r2134] 支持一套 EPP 分阶段调度 E、P、D。 |
| 08-04 | [#2259][r2259] 增加 Screener 扩展点。 |
| 09-04 | [#2359][r2359] 把数据依赖排序从 DataProducer 扩展到请求控制的其他回调。 |
| 10-12 | [#2837][r2837] 增加 Redis 跨副本同步器。 |
| 10-31 | [#3670][r3670] 某个 Producer 失败后，继续执行不依赖其输出的 Producer。 |
| 11-18 | [#4077][r4077] 增加经 gRPC 直接交换状态的点对点同步器。 |
| 11-26 | [#4352][r4352] 隔离超时 Producer 与后续处理使用的请求头。 |
| 12-05 | [#4732][r4732] 把超时后的隔离范围扩展到请求体。 |

**尚未合入。** 12 月 8 日提出的 [#5097][issue5097] 和设计文档 [PR #5098][pr5098] 讨论让 Coordinator 在进程内调用 EPP 引擎。截至本文核对时，两者仍处于开放状态。第二章按现有主线还原请求路径。

<style>
html:has(#router-overview):not(:has(.mermaid-canvas > svg)) { scroll-behavior: auto !important; }
</style>

<span id="二沿着请求-a-读-llm-d-router"></span>

## 二、llm-d Router 整体架构解析 {#router-overview}

开篇的请求 A 到达时，D1 比 D2 空闲。等两张图片编码完成、提示词算完，D1 可能已经接下了另一批请求。**路由系统在什么时候选 D，决定了这段时间内的负载变化能否影响 A 的去向。** 这个时机取决于推理阶段如何拆分，也取决于谁负责发起下一次调用。

<span id="21-三个经常被画在同一层的选择"></span>

### 2.1 从 PD 混部到 EPD 分离 {#pd-vs-epd}

一条纯文本请求只需 Prefill 和 Decode。**PD 混部**由同一个 Worker 完成 P 和 D。长文档的预填充可能与正在生成的请求争用计算资源。采用 **PD 分离**后，两个阶段可以独立扩容，D 需要从 P 取得 KV。即使两个 Worker 在同一台主机上，只要分别承担 P 和 D，仍属于 PD 分离。

开篇的请求 A 还要先对图片做 Encode。沿 E、P、D 三个阶段看，[项目文档][ltopology]用斜杠划分 Worker 的职责，连写的字母由同一个 Worker 承担。无斜杠的 `EPD` 表示三阶段全混部。表中的多模态请求以单图为例。W1、W2、W3 在每行内区分实例，编号不代表选点顺序。

| 输入 | 拓扑 | 调度目标与分工 |
|---|---|---|
| 纯文本 | `PD` 混部 | W1 做 P 和 D |
| 纯文本 | `P/D` 分离 | W1 做 P，W2 做 D |
| 多模态 | `EPD` | W1 做 E、P 和 D |
| 多模态 | `EP/D` | W1 做 E 和 P，W2 做 D |
| 多模态 | `E/PD` | W1 做 E，W2 做 P 和 D |
| 多模态 | `E/P/D` | W1 做 E，W2 做 P，W3 做 D |

纯文本跳过 E。多模态请求中，若 P 同时承担 E，文档也常把 `EP/D` 简写为 `P/D`。独立的 E 需要把编码缓存（EC）交给后续 Worker。该版本的[独立编码仍属实验性能力][ltopology]，实际支持范围取决于引擎、连接器和编排方式。

**同样的角色分工可以对应不同的 EPP 调度轮次。** PD 分离时，EPP 可以在一轮内选出 P 和 D，也可以等 P 完成后再选 D。一个阶段也可能触发多次选点。例如 Coordinator 可以为 A 的两张图片分别发起编码调用，每次独立选择 E。要还原请求路径，还需区分谁选择实例、谁组织执行。

### 2.2 llm-d Router 整体架构 {#router-architecture}

网关负责收发请求，EPP 根据候选状态选择端点，[编排组件][lorchestrators]根据上一步的结果发起下一步调用。图中的甲、乙两条分支表示两种可替换的编排方式。虚线是选点交互，实线是请求路径，省略响应和 Worker 间的数据传输。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":29,"nodeSpacing":20,"padding":6}}}%%
flowchart TB
    U["客户端"] --> G["Gateway / Envoy<br/>匹配路由并转发"]
    G <-.->|ext_proc| R["EPP<br/>选择端点"]
    G -->|甲 · 已选 D| S["D Pod 内<br/>Routing Sidecar"]
    G -->|乙 · 默认路由| C["独立 Coordinator<br/>执行 Pipeline"]
    C -->|可选| T["Render 服务<br/>模板与分词"]
    C -->|乙 · 分阶段回到网关| G
    S -->|甲 · 直连或本地调用| W["推理 Worker<br/>执行 E、P、D"]
    G -->|乙 · 阶段转发| W
    classDef gate fill:#e2efff,stroke:#527bad,color:#183860
    classDef orch fill:#fff1d9,stroke:#c38c38,color:#673d10
    classDef engine fill:#daf4e9,stroke:#49977c,color:#164d3f
    class G,R gate
    class S,C orch
    class W,T engine
{{< /mermaid >}}

在 [Sidecar 路径](#sidecar-architecture)上，网关第一次转发前已经拿到了多个阶段的端点。在图示的 [Coordinator 路径](#coordinator-architecture)上，网关先把原请求交给编排服务，直到收到某个阶段的请求才向 EPP 询问该阶段的目标。两条路径里，EPP 都可以通过 `ext_proc` 处理请求头、请求体和响应信息。网关负责连接上游，KV 块与编码张量由引擎和传输后端交接。

<span id="router-modes"></span>

**入口代理部署在哪里**是另一项配置。[项目 README][lrouterentry] 区分两种入口模式。

- **Gateway Mode** 接入已有推理网关。`HTTPRoute` 引用 `InferencePool`，网关调用池关联的 EPP。
- **Standalone Mode** 由 Router 自管 Envoy，无需 Gateway API 基础设施。Chart 默认把 Envoy 作为 sidecar 放在 **EPP Pod** 内，也可通过 `router.proxy.mode=service` 将它部署为独立的 Deployment 和 Service。

EPP Pod 内的 Envoy 负责入口转发，**D Pod 内的 PD Routing Sidecar** 才负责串起推理阶段。下文的 Coordinator 示例采用显式配置了默认路由和阶段路由的 Envoy。仅部署入口代理不会自动生成这两组规则。

### 2.3 分离式推理的两种编排架构 {#orchestration}

以下两条路径处理同一条纯文本流式请求。均由 P1 做远端 Prefill、D1 做 Decode，使用 NIXL 拉取 KV，关闭条件 Decode 和重试。架构图省略预处理，粗箭头表示 KV 块的实际流向。

<span id="25-sidecar-在-d-旁边接手一次调度的结果"></span>
<span id="pd-sidecar"></span>

#### 2.3.1 基于 Sidecar 的编排 {#sidecar-architecture}

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":22,"nodeSpacing":24,"padding":6}}}%%
flowchart TB
    U["客户端"] <-->|请求与输出流| G["网关<br/>转发到 D1"]
    R["EPP · 一轮<br/>先选 D1 再选 P1"] <-.->|ext_proc| G
    G <-->|携 P1 地址转发<br/>返回输出流| S["D1 Pod<br/>Routing Sidecar"]
    S <-->|① 直连 P1<br/>取回 KV 描述符| P["P1 Pod<br/>Prefill 引擎"]
    S <-->|② 调用本地 D1<br/>返回输出流| D["D1 Pod<br/>Decode 引擎"]
    P ==>|D1 拉取 KV 块| D
    classDef gate fill:#e2efff,stroke:#527bad,color:#183860
    classDef orch fill:#fff1d9,stroke:#c38c38,color:#673d10
    classDef engine fill:#daf4e9,stroke:#49977c,color:#164d3f
    class G,R gate
    class S orch
    class P,D engine
{{< /mermaid >}}

网关询问 EPP 时，`disagg-profile-handler` 按[默认的 `decode-first` 顺序][ldisagg]先选 D1，判定需要远端 Prefill 后再选 P1。网关把请求发到 D1 Pod 的 Sidecar 端口，将 P1 地址放在[请求头 `x-llm-d-prefiller-host-port`][lsidedispatch] 中。**选点顺序是 D、P，计算顺序是 P、D。**

{{< mermaid >}}
%%{init: {"sequence":{"width":80,"height":38,"actorMargin":18,"messageMargin":22,"mirrorActors":false,"diagramMarginX":5,"boxMargin":6}}}%%
sequenceDiagram
    participant G as 网关
    participant R as EPP
    participant S as D1 Sidecar
    participant P as P1
    participant D as D1 引擎
    G->>R: 一轮调度
    R-->>G: D1 目标与 P1 地址头
    G->>S: 原请求
    S->>P: 直连 Prefill
    P-->>S: KV 描述符
    S->>D: 本地 Decode，携描述符
    D->>P: 请求 KV
    P-->>D: KV 块
    D-->>S: 输出流
    S-->>G: 转发输出流
{{< /mermaid >}}

[Sidecar 的 NIXL 串行路径][lsideserial]把远端 Prefill 的生成上限设为一个 token，取回传输参数后才调用本地 D1。网关只与 D1 Pod 保持这条上游连接。P1 的请求和响应在 Sidecar 与 P1 之间完成，EPP 看不到独立的 Prefill 处理流。

#### 2.3.2 为什么引入 Coordinator {#why-coordinator}

当 P1 计算较久时，最初选中的 D1 可能已经变忙。同时，P1 的实际计算量也很难单从 D1 的响应还原。Coordinator 把跨阶段状态移出 D Pod，让 P 和 D 分别经过网关调度。两次调用各自的选点时机和记账边界见 [2.4.1](#coordinator-selection)。

#### 2.3.3 基于 Coordinator 的架构 {#coordinator-architecture}

为便于和 Sidecar 对照，下图仍由 P1、D1 执行，客户端通过网关接入。图中的两个网关节点表示同一 Envoy 的默认路由和阶段路由。客户端也可直连 Coordinator，[两种入口的时序](#coordinator-ingress)见 2.4.2。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":22,"nodeSpacing":24,"padding":6}}}%%
flowchart TB
    U["客户端"] <-->|请求与输出流| I["网关 · 默认路由"]
    I <-->|原请求与输出流| C["Coordinator<br/>保存请求状态"]
    C <-->|先请求 P<br/>再携描述符请求 D| G["同一网关<br/>阶段路由"]
    R["EPP · 两轮<br/>先选 P1 后选 D1"] <-.->|ext_proc| G
    G <-->|① 调用 P1<br/>取回 KV 描述符| P["P1 Pod<br/>Prefill 引擎"]
    G <-->|② 转发到 D1<br/>返回输出流| D["D1 Pod<br/>Decode 引擎"]
    P ==>|D1 拉取 KV 块| D
    classDef gate fill:#e2efff,stroke:#527bad,color:#183860
    classDef orch fill:#fff1d9,stroke:#c38c38,color:#673d10
    classDef engine fill:#daf4e9,stroke:#49977c,color:#164d3f
    class I,G,R gate
    class C orch
    class P,D engine
{{< /mermaid >}}

网关先把原请求交给 Coordinator。Coordinator 请求 Prefill 时，EPP 选出 P1。P1 返回 [KV 描述符][lcprefill]后，Coordinator 发起 Decode 调用，EPP 才选出 D1。实际 KV 块由 D1 直接从 P1 拉取。

#### 2.3.4 同一条 PD 分离请求的两条路径 {#orchestration-comparison}

| 对比项 | PD Routing Sidecar | Coordinator |
|---|---|---|
| 编排位置 | D1 Pod 内 | 独立服务 |
| EPP 调度 | 一轮，先选 D1 再选 P1 | 两轮，P1 返回后才选 D1 |
| 跨阶段状态 | 地址随请求头到达，Sidecar 暂存 P1 返回的参数 | 请求上下文保存输入、阶段结果和响应写入器 |
| P1 调用 | Sidecar 直连 | Coordinator 经网关调用 |
| 输出路径 | D1 → Sidecar → 网关 → 客户端 | D1 → 网关 → Coordinator → 网关 → 客户端 |
| 部署差异 | 每个 D Pod 随附编排代理 | 单独部署编排服务和阶段路由，D Pod 无需编排代理 |

这里的一轮指一次网关请求触发的 EPP 调度。一次调度内部可以运行多个 Profile。

<span id="26-coordinator-把一条外部请求拆成几次内部调用"></span>

### 2.4 深入理解 Coordinator {#coordinator}

在上一节的串行 PD 分离请求中，P1 是预填充（Prefill，P）实例，D1、D2 是解码（Decode，D）实例。Routing Sidecar 运行在 D1 所在的 Pod 内。网关把请求交给这个 Pod 时，P1 还没开始计算，负责生成的 D1 却已经选定。把编排移到独立服务后，**Coordinator 可以先持有原请求，等 P1 返回再由端点选择器（Endpoint Picker，EPP）选出解码实例**。[社区在 Issue #896 中的讨论][cdiscussion]明确提出了两个目标，让选点靠近执行时刻，并分别统计预填充和解码的工作量。

#### 2.4.1 选点时机与阶段记账 {#coordinator-selection}

这条纯文本流式请求采用 NIXL 拉取键值缓存（KV Cache），关闭条件 Decode 和重试。假设 D1、D2 都能从 P1 拉取 KV 块，其他条件相同，EPP 选择当前可见的运行请求数较少的解码实例。表中 D1、D2 两列为运行请求数，后两列记录两种编排路径上的操作。请求数和 P1 的 500 ms 耗时均为假设值。

| 时刻 | D1 | D2 | Sidecar | Coordinator |
|---|---|---|---|---|
| 0 ms | 5 | 10 | 选 D1、P1 | 只选 P1 |
| 500 ms | 20 | 3 | 调用本地 D1 | 选 D2 |

两条路径都先预填充，再解码。区别在于[何时确定解码实例][lorchestrators]。在 Sidecar 路径上，网关转发前，EPP 已在一轮调度内先选 D1，再选 P1。P1 返回时，Sidecar 直接调用同一 Pod 内的 D1。Coordinator 则把 P1 返回的 KV 传输参数存入请求上下文，发起 Decode 子请求时才触发第二轮调度。此时 EPP 看到了更新后的负载，选出 D2，由 D2 直接向 P1 拉取 KV 块。

延后选点没有为请求预留 D 的容量。若新负载尚未同步，EPP 仍可能选中 D1。独立调用还会增加网关往返和调度开销，示例只说明选点结果可能改变，无法据此推断端到端时延一定下降。

**分阶段记账取决于能观察到哪次响应。** Sidecar 路径中，EPP 参与选择 P1，但 Sidecar 直连 P1，网关上的处理流只能看到 D 侧返回的响应。[社区给出的例子][cusage]中，128 个输入 token 有 80 个在 P1 命中缓存，P1 实算 48 个。D1 复用全部 KV 后可能报告 `cached_tokens=128`。仅按 D1 的用量统计，就会漏掉 P1 实算的 48 个 token。

这一具体问题[已由 PR #916 修复][cfix]，[NIXL v2 Sidecar][c916] 会利用 P 返回的缓存用量修正统计。Coordinator 路径将 P、D 分成两个经过网关的请求，各有独立的请求和响应生命周期。P1 返回时即可记录该阶段的用量和耗时，D 的输出流可以继续保持。

[孵化提案 #1293][cproposal]还把跨 Worker 的请求处理和 E/P/D 编排放在独立层，保留 EPP 的选点职责。[首版实现][cfirst]已将媒体下载、模板处理与分词、并行编码、预填充和生成组织成可配置的步骤。按[早期架构设计][cdesign]，新增步骤或扩展编排服务的副本数可以独立于 D 池进行。后来的 [PR #1872][r1872] 解决的是[跨仓依赖、评审和 CI 协作][cmove]问题。

#### 2.4.2 两种请求入口与共同的阶段路由 {#coordinator-ingress}

**Coordinator 对原请求是服务端，对阶段子请求是客户端。** 它保留原请求的响应连接，为每个阶段构造新的 HTTP 请求。客户端从哪里接入，只影响原请求如何到达 Coordinator，以及最终的输出如何返回。

- **方式一，直连 Coordinator。** 客户端可以直连已对外开放的 Coordinator。它默认在 `:8080` 提供 [OpenAI 兼容的 HTTPS 接口][capi]，可接收 `POST /v1/chat/completions`。
- **方式二，经网关接入。** 在[单池 Envoy 示例][lenvoycoord]中，Envoy 充当推理网关（Gateway）。客户端的原请求不带阶段头 `x-llm-d-epp-profile`，命中默认路由。该路由禁用 Envoy 的外部处理过滤器 `ext_proc`，因此网关直接把请求转给 Coordinator，接入时不调用 EPP 选点。

两种入口共用图中的阶段路由。图中沿用前表的 P1 和 D2。方式二的入口请求和阶段子请求都经过同一个 Envoy。

{{< mermaid >}}
%%{init: {"sequence":{"width":70,"height":34,"actorMargin":17,"messageMargin":18,"mirrorActors":false,"diagramMarginX":5,"boxMargin":5}}}%%
sequenceDiagram
    participant U as 客户端
    participant C as Coordinator
    participant G as Gateway
    participant R as EPP
    participant P as P1
    participant D as D2
    alt 方式一 · 直连
        U->>C: 原请求
    else 方式二 · 经网关
        U->>G: 原请求，无阶段头
        G->>C: 默认路由
    end
    C->>G: prefill
    G->>R: 选 P
    R-->>G: P1
    G->>P: 转发 Prefill
    P-->>G: KV 参数
    G-->>C: P1 的响应
    C->>G: decode 与 KV 参数
    G->>R: 选 D
    R-->>G: D2
    G->>D: 转发 Decode
    D->>P: 拉取 KV
    P-->>D: KV 块
    D-->>G: 输出流
    G-->>C: D2 的响应流
    alt 方式一 · 直连
        C-->>U: 写回原请求
    else 方式二 · 经网关
        C-->>G: 写回原请求
        G-->>U: 输出流
    end
{{< /mermaid >}}

**网关看阶段头是否存在，EPP 根据头的值选择调度规则。** Coordinator 先发送带 `x-llm-d-epp-profile: prefill` 的子请求，收到 P1 的响应后再将下一次请求的阶段头设为 `decode`。需要独立编码时，还会在预填充前发出 `encode` 请求。网关通过 `ext_proc` 调用 EPP。EPP 为相应阶段运行一组调度规则（Profile），把选定的端点返回给网关，由网关转发子请求。子请求不会落回指向 Coordinator 的默认路由。

D2 的输出先经网关回到 Coordinator，Coordinator 再把输出写入原请求的连接。直连时客户端直接读到这条流，经网关接入时由网关转回客户端。两种方式都保留了[阶段网关调用][cpath]。省去这部分往返属于 [#5097 的进程内集成提案](#coordinator-in-process)，未计入本文基线。

#### 2.4.3 Coordinator 的 HTTP Server 与阶段调用接口 {#coordinator-components}

回到开篇的双图请求 A。Coordinator 内部有两个方向的 HTTP 调用。**HTTP Server 接收外部请求，Gateway Client 负责向网关发送阶段子请求。** 这里的 Gateway Client 是 Coordinator 内部的 `gateway.Client`，调用方是执行推理步骤的代码。

[Coordinator 启动时][cmain]先创建 Gateway Client，再按配置将各个处理步骤（Step）装配成执行流程（Pipeline），最后把两者传给 `server.New`。下图采用方式二，框内的组件都属于 Coordinator。框外的 Render 服务负责输入预处理，推理 Worker 负责模型计算。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":28,"nodeSpacing":18,"padding":6}}}%%
flowchart TB
    U["网关 · 外部请求"] <-->|请求与流式响应| H
    subgraph CO["Coordinator"]
        H["HTTP Server<br/>请求处理器"] -->|创建| X["RequestContext<br/>输入、描述符、响应写入器"]
        H -->|Execute| P["Pipeline<br/>控制步骤顺序"]
        P --> S["Step<br/>执行当前步骤"]
        S <-->|读写| X
        S -->|构造传输参数| K["EC / KV Connector<br/>缓存交接参数"]
        S -->|发送阶段请求| G["Gateway Client<br/>网关调用端"]
    end
    S -->|RenderStep| V["Render 服务"]
    G --> W["网关 · 阶段路由"]
    W <-.->|ext_proc| R["EPP"]
    W -->|转发| F["推理 Worker"]
    classDef orch fill:#fff1d9,stroke:#c38c38,color:#673d10
    classDef gate fill:#e2efff,stroke:#527bad,color:#183860
    class X,P,S orch
    class U,W,R gate
{{< /mermaid >}}

每个外部请求各有一份 [`pipeline.RequestContext`][lctx]。[Coordinator 的 HTTP 请求处理器][lcentry]把 A 的原路径、请求头、请求体、模型名、流式标志和响应写入器 `ResponseWriter` 存入其中，再调用 `Pipeline.Execute`。各 Step 通过同一个上下文传递结果。即使第一张图片的编码请求已经结束，Coordinator 仍会保留 A 的上下文，等待第二张图片。

A 有两次缓存交接。编码（Encode，E）实例提供编码缓存（EC），预填充实例接收 EC 并向解码实例提供 KV。Coordinator 的 `PrefillStep` 同时使用两类连接器（Connector）构造交接参数。类图中的 `ECConnector` 和 `KVConnector` 分别代表 Go 接口 [`ec.Connector`][cec] 和 [`kv.Connector`][ckv]。空心三角指向 Step 接口，空心菱形表示 Pipeline 持有 Step 列表。图中省略了包名前缀和部分方法参数。

{{< mermaid >}}
classDiagram
    class Pipeline {
        -steps
        +Execute(ctx, reqCtx) error
    }
    class Step {
        +Name() string
        +Execute(ctx, reqCtx) error
    }
    class RequestContext {
        +TokenIDs
        +MultimodalEntries
        +ECTransferParams
        +KVTransferParams
        +ResponseWriter
    }
    class PrefillStep {
        +Name() string
        +Execute(ctx, reqCtx) error
    }
    class ECConnector {
        +Name() string
        +MergeEncodeResponse()
        +PreparePrefillECParams()
    }
    class KVConnector {
        +Name() string
        +PreparePrefillKVParams()
        +PrepareDecodeKVParams()
    }
    Pipeline o-- Step : 按序持有
    Step ..> RequestContext : 读写
    PrefillStep ..|> Step
    PrefillStep --> ECConnector
    PrefillStep --> KVConnector
{{< /mermaid >}}

[`Step`][lstep] 只要求 `Name() string` 和 `Execute(context.Context, *RequestContext) error`。`PrefillStep` 通过 [Gateway Client][cclient] 发送预填充请求，解析响应并把 KV 传输参数写回上下文。`DecodeStep` 则使用同一个 Gateway Client 的 `Transport()` [代理解码响应流][lcdecode]，将输出写入 A 的 `ResponseWriter`。

#### 2.4.4 Pipeline 如何装配和执行 Step {#coordinator-pipeline}

**Coordinator 在启动时注册并装配步骤。** 以 [`PrefillStep`][cregstep] 为例，Go 包初始化时调用 `pipeline.Register(PrefillStepName, NewPrefillStep)`。注册表保存类型名到工厂函数的映射。[`builder.Build`][cbuilder] 遍历 `pipeline.steps`，合并默认参数，用 [`pipeline.Build`][cregistry] 查找工厂，向工厂传入 `gateway.Client` 指针和当前步骤的参数，得到按配置排列的 `[]Step`。新请求复用这组对象。

以下截取[示例配置][lconfig]中的关键字段。为说明远端拉取，两个 Connector 显式改用 NIXL，保留 HTTP 原请求格式，暂不启用条件 Decode。入口路由、引擎和认证配置另行提供。

```yaml
gateway:
  address: "http://inference-gateway:80"
pipeline:
  worker_format: passthrough
  ec_connector: ec-nixl
  kv_connector: kv-nixl
  max_step_reruns: 0
  steps:
    - type: replace-media-urls
    - type: render
      params:
        address: "http://rendering-service:8080"
    - type: encode
      params:
        max_parallel: 8
    - type: prefill
    - type: decode
```

`gateway.address` 是 Coordinator 发送阶段请求的目标地址。`render` 步骤的 `params.address` 指向独立的 Render 服务。`steps` 决定调用顺序。`max_parallel` 限制一次 Encode 内部同时发出的子请求数，不会让 Prefill 和 Encode 并发启动。[`worker_format`][cformat] 控制 HTTP Encode、Prefill 的请求格式。改成 `tokens` 时，这两个阶段可走 `/inference/v1/generate`，启动校验要求配置 Render。对这里的 Chat Completions 请求，Decode 与条件 Decode 仍使用原 API 路径。单凭配置了 Render，无法断定每个 Worker 都省去了分词。

**每次请求从第一步开始。** [`Pipeline.Execute`][cexecute] 把两个参数传给每个 Step。`ctx` 是 Go 的 `context.Context`，用于传递取消信号和截止时间。`reqCtx` 指向保存业务数据的 `pipeline.RequestContext`。Pipeline 在每一步开始前先检查 `ctx.Err()`，再依据步骤返回值推进。

- 返回 `nil` 时进入下一步。当前步骤可以完成工作，也可以直接跳过。例如纯文本的 [`EncodeStep`][lencodeskip] 没有多模态条目，不向网关发请求。
- 返回 `ErrPipelineDone` 时正常结束。条件 Decode 已经写完输出，后面的 E、P、D 都无需再执行。
- 返回 `StepRerunError` 且请求仍有效、还有重跑额度时，回到前面最近一个与错误字段 `From` 指定名称相符的步骤。找不到就重跑当前步骤。额度按请求扣减。普通错误或额度耗尽都会中止流程，[已写出的响应不会被第二份错误响应覆盖][cerror]。

<span id="27-两张图一次-412-和最后一轮-d-选点"></span>

#### 2.4.5 一次完整的 E/P/D 分离请求 {#epd-request}

请求 A 通过 `POST /v1/chat/completions` 提交，`stream=true`。编码、预填充和解码分别由独立的 Worker 执行。沿用上一节的配置，假设两张图片哈希不同，编码并发上限至少为 2，P1 返回有效的远端 KV 块标识。

**准备输入。** 这里采用 [2.4.2 的方式二](#coordinator-ingress)。Gateway 通过默认路由将原始请求 A 转发给 Coordinator。Coordinator 的 HTTP Server 接收请求，为 A 创建 `pipeline.RequestContext`，随后调用 `Pipeline.Execute`，开始处理输入。

`replace-media-urls` 步骤下载需要获取的图片并替换 URL。[`RenderStep`][crender] 调用独立的 Render 服务应用聊天模板并分词，再将 token ID 写入 `TokenIDs`，将图片哈希填入 `MultimodalEntries` 中对应的条目。这两步都不触发 EPP 选点。

**并行编码。** Coordinator 的 [`EncodeStep`][cencode] 为媒体条目构造请求，并对已有图片哈希的条目[按哈希去重][lcdedup]。这里有两张不同的图片，Gateway 收到两个并行的 `encode` 子请求，分别调用 EPP 选择编码实例。图中两次选点分别得到 E1 和 E2，实际也可能选中同一实例。编码实例返回的 EC 描述符记录了后续获取编码张量所需的信息。

{{< mermaid >}}
%%{init: {"sequence":{"width":86,"height":38,"actorMargin":25,"messageMargin":22,"mirrorActors":false,"diagramMarginX":5,"boxMargin":6}}}%%
sequenceDiagram
    participant C as Coordinator
    participant G as Gateway
    participant R as EPP
    participant E as 编码池
    par 图片一
        C->>G: encode 图一
        G->>R: 选 E
        R-->>G: E1
        G->>E: 图一发往 E1
        E-->>G: EC 描述符一
        G-->>C: 返回 EC 描述符
    and 图片二
        C->>G: encode 图二
        G->>R: 选 E
        R-->>G: E2
        G->>E: 图二发往 E2
        E-->>G: EC 描述符二
        G-->>C: 返回 EC 描述符
    end
{{< /mermaid >}}

两次调用分别把结果写入预先分配的数组。等待并行任务的 `g.Wait()` 成功返回后，`EncodeStep` 才按数组顺序调用 EC 连接器的 `MergeEncodeResponse`，将两份描述符写入 `reqCtx.ECTransferParams`。任一调用失败，当前步骤就返回错误，预填充实例不会收到部分结果。

**预填充。** [`PrefillStep`][lcprefill] 将 EC 描述符放进 `prefill` 子请求。网关经 EPP 选中 P1 后，把请求转给 P1。P1 根据图片哈希从 E1、E2 拉取编码张量，完成预填充，返回 `kv_transfer_params`。Coordinator 将这些参数保存到 `reqCtx.KVTransferParams`，此时 KV 块仍在 P1。

**解码与流式返回。** [`DecodeStep`][lcdecode] 携带 KV 参数向网关发送 `decode` 子请求。EPP 在这一轮选出 D2。D2 从 P1 拉取 KV 块并开始生成。网关将内部响应流交给 Coordinator，Coordinator 通过 `reqCtx.ResponseWriter` 写回原请求，最后由网关将输出流转给客户端。

{{< mermaid >}}
%%{init: {"sequence":{"width":86,"height":38,"actorMargin":25,"messageMargin":22,"mirrorActors":false,"diagramMarginX":5,"boxMargin":6}}}%%
sequenceDiagram
    participant U as 客户端
    participant G as Gateway
    participant C as Coordinator
    participant R as EPP
    participant E as 编码池
    participant P as P1
    participant D as D2
    C->>G: prefill 与 EC 参数
    G->>R: 选 P
    R-->>G: P1
    G->>P: 执行 Prefill
    P->>E: 拉取编码结果
    E-->>P: 编码张量
    P-->>G: KV 描述符
    G-->>C: 返回 KV 参数
    C->>G: decode 与 KV 参数
    G->>R: 选 D
    R-->>G: D2
    G->>D: 转发到 D2
    D->>P: 拉取 KV
    P-->>D: KV 块
    D-->>G: 首包到流结束
    G-->>C: 内部响应流
    C-->>G: 写回外部连接
    G-->>U: 流式返回
{{< /mermaid >}}

从网关收到阶段请求开始计数，A 共触发 **4 次阶段路由**，即两次 E、一次 P、一次 D。外部默认路由、媒体下载和 Render 都不计入。相同部署收到纯文本对话请求时，跳过 E，只剩 P 和 D 两次。

#### 2.4.6 Conditional Decode 与 HTTP 412 分支 {#conditional-decode}

若 D1 已缓存 A 的大部分输入，直接在 D1 补算剩余部分可能比传输远端 KV 更快。Coordinator 可以在 Render 和 Encode 之间插入条件解码步骤 [`conditional-decode`][lcoptional]，向网关发送带 `Prefer: if-available` 的 Decode 请求。[示例配置][lconfig]中该步骤默认被注释。它允许解码实例直接生成。若 EPP 判定需要远端预填充，网关向 Coordinator 返回 **HTTP 412（Precondition Failed，前置条件未满足）**，由 Coordinator 继续执行后续步骤。

EPP 的[前缀判定插件][cthreshold]根据选定实例 D1 的缓存状态计算未命中长度，计算式为 `输入 token 数 − 命中块数 × 每块 token 数`。假设已满足最小提示词长度要求，`nonCachedTokens` 设为 512，输入 2,048 个 token，每块 16 个 token。命中 96 块时，剩余 512 个，恰好达到阈值，要求远端 Prefill。命中 97 块时，剩余 496 个，允许 D1 直接处理。插件已接管该条件但读取缓存状态失败时会放行，这和没有插件接管的默认行为不同。

{{< mermaid >}}
%%{init: {"sequence":{"width":86,"height":38,"actorMargin":25,"messageMargin":22,"mirrorActors":false,"diagramMarginX":5,"boxMargin":6}}}%%
sequenceDiagram
    participant U as 客户端
    participant G as Gateway
    participant C as Coordinator
    participant V as Render 服务
    participant R as EPP
    participant D as D1
    U->>G: A，含两张图
    G->>C: 默认路由
    C->>V: 模板与分词
    V-->>C: token ID、图片哈希
    C->>G: 条件解码请求
    G->>R: 选 D，检查条件
    alt 可直接生成
        R-->>G: D1
        G->>D: 直接执行
        D-->>G: 响应流
        G-->>C: 结果
        C-->>G: 写回外部连接
        G-->>U: 返回结果
    else 路由侧要求分离
        R-->>G: 412
        G-->>C: HTTP 412
    end
{{< /mermaid >}}

- **可以直接处理。** [`prefix-based-pd-decider`][lcgate] 放行后，D1 自行完成缺失的计算并输出。步骤以 `ErrPipelineDone` 结束本次 Pipeline。只发生一次阶段路由和一次 Worker 调用。
- **EPP 拒绝直接解码。** 网关把 HTTP 412 交回 Coordinator，D1 尚未收到请求。若没有插件处理该条件，[EPP 的 Director 也默认返回 412][lcdefault]。[ConditionalDecodeStep][lcprobe] 保留允许传递的响应头，返回 `nil`，继续执行上一节的两次 E、一次 P 和一次 D。合计 **5 次阶段路由、4 次 Worker 调用**。最终的 Decode 请求由 EPP 重新选点。首次选点没有为 A 预留 D1。
- **其他失败。** 连接错误等走步骤错误处理，不能当作 412 继续执行。[`kv-sglang` 的 HTTP 路径][lcoord]缺少这条捷径所需的本地预填充能力，直接转发给 D 还可能因缺少 bootstrap 字段返回 400。

配置注释把条件解码描述为纯文本捷径。固定版本的 [HTTP 实现][lcprobe]没有依据多模态条目数量跳过此步骤。此前的本地模拟测试向 `ConditionalDecodeStep.Execute` 传入两张图片和流式标志。模拟网关收到带 `Prefer: if-available` 的 decode 请求，返回 412 后步骤返回 `nil`，外部响应体仍为空。测试只覆盖该步骤，未验证真实多模态引擎能否直接生成。

#### 2.4.7 KV Connector 与 EC Connector {#coordinator-connectors}

Coordinator 的两类 Connector 分别负责 E 到 P、P 到 D 的交接参数。**Coordinator 构造和解析参数，实际缓存数据由引擎侧传输。** 在 A 的路径里，P1 是 EC 的接收方，同时是 KV 的提供方。

- **E → P。** [`ec-nixl`][lecdesc] 将多个编码响应合并为按 `mm_hash` 索引的 `ec_transfer_params`。相同哈希对应相同描述符可以合并，描述符冲突则返回错误。P1 根据参数从 E 拉取编码张量。
- **P → D。** [`kv-nixl`][lkvdesc] 在 P 请求中设置 `do_remote_decode=true`，表明后续由远端解码。P 返回的 `remote_block_ids` 非空时，D 请求携带远端引擎标识、块号、地址和端口，并设置 `do_remote_prefill=true`。块号缺失或为空时，连接器不构造这组远端拉取参数，D 需要重新计算提示词。

[仓库示例][lnixlconfig] 默认使用共享存储，数据经存储介质交接。引擎与 Coordinator 需要使用相容的传输协议。要让 [EPP 保留阶段请求中的内部字段][ctrust]，一种做法是为 Coordinator 和 EPP 配置一致的可信调用签名密钥。否则 P 已经返回了有效参数，D 收到的请求仍可能缺少这些字段。

#### 2.4.8 单 EPP 与多 EPP 部署 {#coordinator-epp-topology}

[两套部署示例][ctopos]都能承载 A 的四次阶段路由。区别在于哪套 EPP 处理每个阶段。

- **`single`。** 一套 EPP 负责一个推理实例池（InferencePool），池中包含三类 Worker。[`header-profile-handler`][lheaderpick] 读取 `x-llm-d-epp-profile`，本次只执行指定的角色 Profile。P 和 D 可以使用不同的打分规则。[#2134][r2134] 引入了这一部署方式。
- **`3epp`。** 编码、预填充和解码各有一套 EPP 和对应的 InferencePool。Envoy 根据阶段头调用相应的 EPP，再把请求转给选中的 Worker。两张图片的编码请求共用编码池，后续两个请求分别进入预填充池和解码池。三套 EPP 可分别扩容，每套还可以有多个副本。

即使采用 `single`，预填充和解码两次选点也可能由同一套 EPP 的不同副本完成。前一阶段的限制需要显式传递。例如 [`forward_response_headers`][cformat] 默认传递 `x-llm-d-disagg-revision`，使后续阶段有机会按同一模型修订版选点。传递版本约束并不会同步各副本的实时负载。

### 2.5 深入理解 EPP 调度框架 {#epp-framework}

把视角收窄到 A 的最后一次 Decode 调用。Coordinator 已经有了 P1 的 KV 参数，网关知道要执行 `decode`，但还缺少 D 的地址。以下沿这条处理流追踪 EPP 如何取得候选、准备数据、准入、选点和回收状态。与 GIE v1.5.0 相比，最值得关注的是候选初筛、数据依赖和插件失败后的执行边界。

<span id="22-一次-epp-调度需要哪些常驻组件"></span>

#### 2.5.1 EPP 的模块与内部架构 {#epp-components}

图中实线表示请求处理和数据读取，虚线表示启动装配、状态同步或观测。网关与 EPP 之间的 `ext_proc` 对应上一节的一次阶段选点。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":32,"nodeSpacing":28,"padding":10}}}%%
flowchart TB
    R["Runner"] -.装配.-> S["Server · gRPC"]
    G["Envoy"] <-->|ext_proc| S
    S --> H["Handlers · StreamingServer"]
    H --> D["RequestControl · Director"]
    D --> F["FlowControl · 准入与等待"]
    D --> Q["Scheduling · 运行 Profile"]
    subgraph data["候选和状态"]
      direction TB
      K["Discovery"] --> DS["DataStore"]
      L["DataLayer · 采集与提取"] -->|端点属性| DS
      Y["StateSync · 对端成员"] -.-> X["跨副本同步插件"]
      X -.对端贡献.-> L
    end
    DS -->|候选快照| D
    H -.-> O["Observability"]
    Q -.-> O
{{< /mermaid >}}

[Runner][lrunner] 在启动时解析配置，注册插件工厂，建立插件间的数据依赖，并装配发现、采集、请求控制和调度对象。网关请求到达前，EPP 就已开始维护候选及其状态。

[Server][lserver] 负责 gRPC 监听和服务装配。[Handlers][lhandler] 中的 `StreamingServer` 接收来自 Envoy 的处理流，分阶段处理请求头、请求体、响应头和响应体。网关完成转发后，同一条处理流还会带回响应信息，供插件更新负载。

#### 2.5.2 Data Layer 与 Endpoint 状态 {#epp-data-layer}

**D2 在候选池内、D2 的队列很短、另一个副本刚把请求派给 D2**，这三件事来自不同的数据源。

- [DataStore][lds] 保存池、目标和端点等对象，维护当前候选成员。[DataLayer][ldl] 组织数据源、采集器和提取器，把周期性指标或事件转成可消费的数据。例如默认启用的 [metrics-data-source][lmetrics] 读取兼容 Prometheus 的指标，交给 `core-metrics-extractor` 提取。[采集器的基础时钟][larch] 默认是 50 毫秒，各数据源还可单独设置周期。基础时钟只决定何时发起采集。D1 的地址可以很新，D1 的队列长度却来自上一次成功抓取。快照固定了这次调度拿到的候选，无法让不同来源在同一时刻完成采样。
- [StateSync][lpeer] 的 `MemoryPeerStore` 维护路由副本成员。知道 R2 的地址之后，还得有发布者、同步插件和具体的状态贡献者，R1 才可能看见 R2 派发的请求。[Observability][ltele] 则把请求、准入、选点和响应映射为日志、指标与追踪记录。监控平台抓到了 D1 的曲线，并不意味着这条曲线在 A 被调度时已经可读。

因此，晚选 D 只意味着 EPP 可以重新读取候选状态。如果 D2 的最新负载还没传到当前副本，第二次调度仍可能使用旧值。开篇两个副本同时偏向 D1 的现象也可能在这里发生。

#### 2.5.3 RequestControl 与 Director {#epp-director}

`StreamingServer` 把本轮请求交给 [`Director.HandleRequest`][ldirector]。Director 根据模型和请求目标构造 `InferenceRequest`，确定优先级和公平性身份，运行请求头扩展。此后的执行顺序决定每个插件能看到哪些数据。

1. 调用 `admissionController.Admit`。获准进入调度后，`Locate` 查找候选并构造本轮快照。
2. 执行 RequestHandling 阶段的 DataProducer，再执行 [`Screener.Screen`][r2259]。所有候选都被排除时提前返回。
3. 针对剩余候选执行 Scheduling 阶段的 DataProducer，随后运行 `Admitter.Admit`。
4. 调用 `Scheduler.Schedule`。成功后，`prepareRequest` 设置转发目标并调用 `PreRequest`，再按需改写优先级、重装请求体，将路由结果交还网关。

以一个含 2 个 E、3 个 P、2 个 D 的池为例。滚动升级时，A 的前一阶段已经确定了模型版本。若配置了相应的 Screener，它可以先排除版本不兼容的端点。角色限制则适合留在各自的 Profile。对 Sidecar 的多角色调度而言，若公共初筛只留下 D，随后的 Prefill Profile 即使执行也找不到 P1。

#### 2.5.4 DataProducer 与数据依赖 {#epp-producers}

从 [#1026][r1026] 开始，数据准备入口改为 `Produce`。对插件作者影响更大的是**哪些 Producer 必须在初筛前执行**。插件通过 `Produces()` 声明输出键，通过 `Consumes()` 声明必需输入和可选输入。[依赖校验与排序][r2359]还覆盖其他请求控制回调。

假设 A 的前缀匹配需要先取得 token ID，再逐端点查前缀索引。如果只有 Scorer 消费命中长度，两步都可以在初筛之后执行。若 Screener 也使用命中长度，[`ResolveDataProducerPhases`][cphase] 会沿依赖链把前缀查询和分词都提前。此时即使初筛最终只留下两个 D，查询插件在初筛前仍可能面对七个端点。

必需依赖和可选依赖都可能让生产者提前。显式指定在 Scheduling 执行的 Producer 不会被自动移到前面，冲突的依赖会在配置校验时暴露。运行时两种依赖的差别出现在上游失败以后。

#### 2.5.5 DataProducer 的 400 ms 超时机制 {#producer-400ms}

**GIE v1.5.0 的整组数据准备插件共享 400 ms。llm-d Router 在 `2565ed77` 上默认给每个实际执行的 Producer 各 400 ms，插件还能声明自己的时限。** 两者都没有用这个值限制整次 EPP 调度或模型推理。

请求 A 先分词，再查询前缀索引。假设两步各需 250 ms，均使用框架默认预算，父请求没有更短的截止时间。

- **GIE v1.5.0** 在准入并取得候选快照后，把整个 `PrepareDataPlugin` 列表交给[同一个超时包装器][gexec]。函数名虽然叫 `executePluginsAsDAG`，实际是在一个 goroutine 里顺序调用 `PrepareRequestData`，遇到错误就返回。第一步用掉 250 ms，第二步只剩约 150 ms。[400 ms 是代码常量][gconst]，该版本没有接入按插件或全局修改它的 Director 配置。
- **llm-d Router** 在 Screener 前后的[两个阶段][lphases]都调用 [`runDataProducers`][lloop]。循环每次只传一个 Producer 给执行器。第一步完成后，第二步重新计时，因此两步可以用约 500 ms 全部完成。一次 `Produce` 处理整批候选，所有端点共用这次调用的预算。

本地对照测试在两个固定版本上各运行三次。两个 mock 插件各等待 250 ms。GIE 三次均在约 401 ms 返回超时。llm-d 三次均完成两步，总耗时约 502–503 ms。测试仅覆盖 Go 执行器，未调用真实分词服务或引擎。

**插件级覆盖。** 主线的 [`producerTimeout`][ltpick] 先检查 [`TimeoutAwareProducer.ProduceTimeout()`][lta]。返回正数就用该值，可以更短也可以更长。未实现或返回非正数时才用[默认值][ltdef]。这是 Go 接口，配置项由具体插件提供，不能给任意插件加一个同名 YAML 字段就改变外层时限。

- EPP 的 [`token-producer`][ltok] 使用 vLLM HTTP Render 后端时，向框架声明 `max(vllm.timeout, vllm.mmTimeout)`，默认是 `max(5s, 30s) = 30s`。[内部 HTTP 调用][lhttp]还会细分，[Completions 用前者，Chat、Messages 和 Responses 取两者较大值][lrender]，纯文本对话也适用。[估算后端返回 0][ltoktest]，回到 400 ms。Coordinator 的 Render 步骤使用独立的调用路径。
- [`burst-prefix-cache-producer`][lbursttime] 声明的时限为批次窗口加 300 ms。[默认窗口][lwindow]为 100 ms，恰好合计 400 ms。窗口调到 500 ms，外层预算就变成 800 ms。

Hermes 的[前缀查询插件][hprefixquery]的 HTTP 超时默认是 3 秒，但它从传入的 `ctx` 派生子上下文。放在 GIE v1.5.0 的这条路径上，插件内部的 3 秒无法延长整组插件共享的截止时间。同理，如果父请求只剩 100 ms，llm-d 里声明 30 秒的插件也只能用到父请求截止。

**取消与退出。** 两版都用 `context.WithTimeout` 派生子上下文。截止或父请求取消时，执行器可从 `ctx.Done()` 分支返回，不等待插件 goroutine 退出。正在执行的网络调用能否停下来，取决于插件是否传递并响应取消。llm-d [在这个分支复制请求头并从快照分离请求体][ldetach]，避免后续改写与迟到的访问互相干扰。已经发生的外部操作不会因此回滚。

[旧版 Director][gcontinue] 和[当前 Director][lphases] 都会记录准备数据失败，单次超时不会直接决定 HTTP 状态码。差别在于主线会把失败 Producer 声明的输出键记为缺失。假设分词超时，必须拿到 token 的前缀查询会被跳过，它的输出也记为缺失。这份缺失集合跨越两个阶段。只把 token 当可选输入的插件、独立的负载统计仍可运行。若父请求已经取消或到期，则不再启动后续 Producer。后面的准入与调度仍可能因为缺少可用候选而失败。

对应的上游测试覆盖了 [GIE 插件收到取消信号][gtest]、[默认预算和覆盖值][ltpicktest]、[独立插件继续与父请求取消][lchaintest]，以及 [vLLM HTTP 请求的实际截止时间][lhttptest]。这些用例分别验证不同层次的超时。

<span id="23-director-在选点前做了两次不同的准入判断"></span>

#### 2.5.6 Flow Control 与请求准入 {#epp-admission}

[Director 的两处准入判断][cadmit]分列在数据准备的两侧。A 等待容量时和某个插件拒绝 A 时，已完成的工作不同。

**进入调度前。** `admissionController.Admit` 决定何时放行。完整 [Flow Control][lfc] 由 `featureGates: ["flowControl"]` 启用，可以让请求等待容量、超时离队或被选中派发。关闭时仍有传统的饱和度准入逻辑。排队期间没有选定 D，队列长度无法直接计入 D1 或 D2。

**特征准备后。** [`Admitter.Admit`][lrhi] 可以使用候选和已经计算出的特征拒绝请求。此时分词、前缀查询等工作可能已经发生，即使 A 从未到达 D。

出队与 `PreRequest` 给目标记账之间还有一个间隙。支持派发预留的控制器会在这段时间持有临时额度，成功交接或中途失败时释放。它限制本地出队节奏，并未在引擎上分配 KV 块，也不会替 [412 分支](#conditional-decode)保留某个 D 的名额。

<span id="24-profilehandler-选执行计划picker-选端点"></span>

#### 2.5.7 ProfileHandler、Filter、Scorer 与 Picker {#epp-profiles}

[`Scheduler.Schedule`][lsched] 为本轮维护一张结果表。`ProfileHandler.Pick` 根据已有结果选择下一批 Profile，运行后把结果填回表。没有新 Profile 时，`ProcessResults` 汇总为 `SchedulingResult`。单个 [`SchedulerProfile.Run`][lprofile] 内仍是 Filter 缩小候选、Scorer 加权打分、Picker 从带分数的候选中选出目标。

两种编排方式的分歧在 ProfileHandler 这一层就能看到。

- **Sidecar。** [`disagg-profile-handler`][ldisagg] 默认先运行 Decode Profile。纯文本需要远端 P 时，已有 D1 的结果表再加入 P1。如果是双图请求且两项分离判定都通过，默认顺序为 D、E、P。处理器也支持 `prefill-first`。这些都是一次调度内部的执行顺序。
- **Coordinator 单池。** [`header-profile-handler`][lheaderpick] 在 `prefill` 调用中只选 P1。等到 `decode` 调用时，Scheduler 从一张新的结果表开始，在当前 D 候选中选出 D2。前一轮的交接信息来自 Coordinator 发来的请求。

这也解释了为何仅修改 Scorer 的权重无法把 D 的选点推迟到 P 完成后。要获得 P 完成时的新快照，需要在那个时刻再发起一次调度。

<span id="28-响应回来时哪些状态可以释放"></span>

#### 2.5.8 请求生命周期与状态释放 {#epp-lifecycle}

D2 开始输出后，网关把响应头和响应体信息送回同一条处理流。首个响应体块触发 `StartOfStream`，最后一块触发 `EndOfStream`。首块可能只含角色信息或空增量，响应头、首块和首个有效 token 对应的时间点需要分开统计。

以 [`inflight-load-producer`][linflight] 为例，`Produce` 为调度提供已有负载，`PreRequest` 给选中目标记账。默认不估算输出且未通过 KV 事件提前结算时，流式首块可以释放输入工作，D 的活跃请求计数要等流结束才释放。Coordinator 路径中的 E 和 P 有各自的处理流，结束时间均可早于外部请求 A。

**提前退出有两种清理位置。** 尚未完成派发准备时，[`RequestAbandoned`][cabandon] 允许实现该接口的请求头插件和 Producer 清理临时状态。已经进入响应处理后，连接异常终止时 [Handlers][ccleanup] 可补做结束回调。正常结束时，[Director][cstream] 会先排空此前的异步响应体任务，再同步处理最后一块。以上均以进程仍存活为前提。路由账本回收和引擎驱逐 KV 各有自己的生命周期。

下图将 A 最终选中 D2 的一次调度串起来。左侧是网关与 EPP 的处理流，最后的推理调用由网关直接发给 D2。若在准入处拒绝，时序在转发前结束。

{{< mermaid >}}
%%{init: {"sequence":{"width":80,"height":38,"actorMargin":18,"messageMargin":22,"mirrorActors":false,"diagramMarginX":5,"boxMargin":6}}}%%
sequenceDiagram
    participant G as 网关
    participant H as Handlers
    participant D as Director
    participant F as 准入与插件
    participant S as Scheduler
    participant W as D2
    G->>H: ext_proc 请求头与请求体
    H->>D: HandleRequest
    D->>F: 请求头扩展与调度前准入
    F-->>D: 放行
    D->>D: Locate 与候选快照
    D->>F: 初筛前 Produce
    D->>F: Screener
    D->>F: 初筛后 Produce 与 Admitter
    F-->>D: 通过
    D->>S: Schedule
    S->>S: 运行 decode Profile
    S-->>D: D2
    D->>F: PreRequest 记账
    D-->>H: 目标与请求修改
    H-->>G: ext_proc 决策
    G->>W: 转发 Decode
    W-->>G: 响应头与输出流
    G->>H: 响应头、首块
    H->>D: 处理响应
    D->>F: StartOfStream
    G->>H: 流结束
    H->>D: 最后一块
    D->>F: EndOfStream
{{< /mermaid >}}

<span id="29-5097-与-5098-讨论的是另一种连接方式"></span>

### 2.6 最新架构提案：Coordinator 与 EPP 进程内集成 {#coordinator-in-process}

回到 A 的四次阶段路由。每一次都要从 Coordinator 到网关，再由网关打开 `ext_proc` 处理流。多模态输入还可能携带内嵌图片或预处理张量。[Issue #5097][issue5097] 将这些额外传输、重复处理和多组件配置列为进一步简化架构的动机。

[设计 PR #5098][pr5098] 提出把调度引擎抽到 `pkg/epp/engine`，由 `pkg/epp/proxy` 提供进程内的 `http.RoundTripper` 适配器。新增的 `cmd/router` 将 Coordinator 和一个 EPP 引擎链接在一起。沿用 A 的拆分方式，两个 E、一个 P 和一个 D 仍各自需要选点，变化在于阶段请求可以在进程内取得决策，再由代理转发给 Worker。EC 和 KV 仍需跨 Worker 交接。

**截至本文核对时，这是一条可选路径的设计提案。** 方案保留独立 `cmd/epp` 和经远端网关工作的 `cmd/coordinator`，也保留 `3epp`。共享已渲染的 token、复用请求体和提前准入属于后续计划。固定版本 `2565ed77` 的请求流程与上面的实验数据均不依赖这些计划。

无论编排与选点是否在同一进程，R1 仍需要知道 R2 已经把多少工作交给了 D1。[第三章](#dynamo-router-architecture)先看 Dynamo 如何组织选点与推理调用。[第四章](#routing-capabilities)再回到这两个副本，比较三套系统如何发现端点、选择实例或 DP Rank、记录在途工作并同步状态。

[lsideserial]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/sidecar/proxy/connector_nixlv2.go#L284-L484
[lrouterentry]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/README.md#L33-L46
[ltopology]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/disaggregation.md#L3-L19
[lorchestrators]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/coordinator_architecture.md#L693-L747
[lencodeskip]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/encode.go#L89-L108
[lecdesc]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/connectors/ec/nixl.go#L30-L74
[lkvdesc]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/connectors/kv/nixl.go#L29-L73
[lheaderpick]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/scheduling/profilehandler/headerprofile/header_profile_handler.go#L203-L244
[lnixlconfig]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/config/coordinator/coordinator.yaml#L182-L200
[cproposal]: https://github.com/llm-d/llm-d/pull/1293/files
[cusage]: https://github.com/llm-d/llm-d-router/issues/896#issuecomment-4340493192
[cdiscussion]: https://github.com/llm-d/llm-d-router/issues/896#issuecomment-4351287196
[c916]: https://github.com/llm-d/llm-d-router/pull/916
[cfix]: https://github.com/llm-d/llm-d-router/issues/896#issuecomment-5923079423
[cfirst]: https://github.com/llm-d-incubation/coordinator/blob/0ac1c16b2f5bdfc14b919c16c40d1d4bcfdc8c89/README.md#L1-L17
[cdesign]: https://github.com/llm-d-incubation/coordinator/blob/98d99c1122f42a0bc6215a14678f0f52ca77944c/docs/architecture.md#L1-L43
[cmove]: https://github.com/llm-d/llm-d-router/issues/1875
[cmain]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/cmd/coordinator/main.go#L153-L169
[cec]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/connectors/ec/ec.go#L52-L65
[ckv]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/connectors/kv/kv.go#L43-L62
[cclient]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/gateway/client.go#L131-L213
[cregstep]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/prefill.go#L43-L85
[cbuilder]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/pipeline/builder/builder.go#L39-L149
[cregistry]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/pipeline/registry.go#L24-L40
[cformat]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/config/coordinator/coordinator.yaml#L197-L231
[cexecute]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/pipeline/pipeline.go#L250-L310
[cerror]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/server/handlers.go#L269-L288
[crender]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/render.go#L354-L425
[cencode]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/encode.go#L89-L171
[ctrust]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go#L534-L554
[ctopos]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/README.coord.md#L92-L103
[cthreshold]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/scheduling/profilehandler/disagg/prefix_based_pd_decider.go#L237-L310
[cphase]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/datalayer/producer_phase.go#L24-L92
[cadmit]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go#L421-L529
[cabandon]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go#L1642-L1659
[ccleanup]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/handlers/server.go#L803-L843
[cstream]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go#L1254-L1324

## 三、NVIDIA Dynamo Router 架构与请求路径 {#dynamo-router-architecture}

第二章的 llm-d 示例由网关向 EPP 请求选点，Coordinator 串起多次阶段调用。Dynamo 可以把接收请求、选择 Worker 和衔接推理阶段都放进 **Frontend**，也可以接入网关。两条路径都能用 KV 缓存辅助选点，但发起推理调用的组件不同。

### 3.1 选点位置与 Kubernetes 入口 {#dynamo-routing-topologies}

Dynamo v1.7.1 的[路由指南][dguide]按**选点逻辑运行的位置**列出三种拓扑。[Kubernetes 部署文档][dkube]讨论其中两种标准入口，即 Frontend 和 Gateway API。

<style>
table:has(a[href$="#dynamo-frontend-flow"]) { width: 100%; min-width: 0; table-layout: fixed; }
table:has(a[href$="#dynamo-frontend-flow"]) :is(th, td) { min-width: 0; padding-inline: .35em; overflow-wrap: anywhere; }
table:has(a[href$="#dynamo-frontend-flow"]) :is(th, td):first-child { width: 8em; }
</style>

| 选点位置 | 请求如何到达后端 |
|---|---|
| [Frontend 内嵌](#dynamo-frontend-flow) | 客户端直连 Frontend。它选出 Worker，再通过 Dynamo Runtime 派发请求，无需安装 GIE。 |
| [Gateway API](#dynamo-gateway-epp) | 网关通过 `ext_proc` 向 Dynamo EPP 请求选点。EPP 返回目标地址，网关转发原请求。 |
| [独立 Router][dstandrouter] | 自定义流程把预处理后的请求交给 `dynamo.router` 的 `generate` 接口。Router [调用选中的 Worker 并转回输出流][dstandgen]。 |

独立 Router 通过 Dynamo Runtime 提供服务，没有 Frontend 的 OpenAI 兼容 HTTP 入口。若调用方只需要选点和负载记账，还可以单独启动 [`dynamo.select_service`][dselect]。这个 HTTP 服务不转发推理请求，调用方负责联系 Worker、接收输出并上报请求进度。[3.5 节](#dynamo-gateway-epp)的 `standalone` 则是网关侧 EPP 的一种后端接入方式。

### 3.2 PD 混部下的流式请求 {#dynamo-frontend-flow}

一条新请求沿用上一轮的长系统提示词，只换了最后一个问题。客户端向 Frontend 发送[对话请求][dchat]（`POST /v1/chat/completions`），要求流式返回。

Frontend [默认采用轮询][dmode]（`round-robin`）。下面采用 [vLLM 混部示例][dagg]，启动 `python -m dynamo.frontend` 时显式设置 `--router-mode kv`，启用进程内的 KV Router。两个 Worker 都能完成 Prefill 和 Decode，这条请求只需选一个。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":28,"nodeSpacing":14,"padding":8}}}%%
flowchart TB
    C["客户端"]

    subgraph F["Dynamo Frontend"]
      A["对话接口<br/>分词与还原文本"]
      R["KV Router<br/>前缀与在途负载"]
      A -->|输入 token| R
    end

    subgraph P["PD 混部"]
      W1["Worker 1<br/>vLLM 引擎"]
      W2["Worker 2<br/>vLLM 引擎"]
    end

    C <-->|请求与流式响应| F
    R -->|Runtime 派发| W1
    W1 -->|输出 token| A
    P -.->|成员与 KV 事件| R

    classDef chosen fill:#d9f2e9,stroke:#24856b,color:#134938
    classDef router fill:#dcecff,stroke:#4776b3,color:#183d6a
    class R router
    class W1 chosen
{{< /mermaid >}}

实线表示这次请求和响应，虚线表示独立于请求的成员变化和缓存更新。

**服务发现。** Frontend 和 Worker 各自使用 [Runtime][dendpoint]，由它提供服务注册、发现和通信能力。两个 Worker 启动时[注册模型和角色][dregister]，Frontend 订阅成员变化，得知同一个 `generate` 接口下有两个可选实例。Dynamo 把这个具名接口称为 Endpoint。

**选点。** Frontend [套用对话模板并分词][dflow]，把输入 token 交给 KV Router。假设 Worker 1 处理过上一轮，仍保留系统提示词的 KV。路由器根据 Worker 发布的缓存块增删事件维护[前缀索引][ddesign]，据此估算 Worker 1 能少算多少输入。两边在途负载相近时，复用前缀更有利。若 Worker 1 尚有大量输入待处理，路由器也可能选 Worker 2。

**派发和返回。** 假设选中 Worker 1，路由器随即把新请求计入它的在途负载，供下一次选点参考。Frontend 通过 Runtime [定向调用][ddpsend] Worker 1 的 `generate`。Worker 1 调用 vLLM 完成预填充和解码，逐批返回 token。Frontend 将 token 还原成文本，流式发回客户端。

### 3.3 Worker 与 vLLM 的进程边界 {#dynamo-worker-processes}

把上图中的 **Worker 1** 展开。Dynamo Worker 对外提供模型服务，vLLM GPU Worker 负责在设备上执行模型。两者都叫 Worker，路由器选中的是前者。

下图采用 Dynamo v1.7.1 [锁定的 vLLM 0.33.0][dvpin]，只画这次请求涉及的主要进程。每个模型服务使用一张 GPU，张量并行（TP）、流水线并行（PP）和数据并行（DP）规模均为 1，vLLM V1 使用[单进程执行器][vuniopt]（`--distributed-executor-backend uni`）。每个大框代表一个操作系统进程，箭头表示请求方向。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":16,"nodeSpacing":14,"padding":6,"wrappingWidth":245}}}%%
flowchart TB
    subgraph F["进程 A · Dynamo Frontend"]
      R["KV Router 选中 Worker 1"]
    end

    subgraph W["进程 B · Dynamo Worker 1"]
      H["请求处理器 Handler"]
      L["vLLM AsyncLLM"]
      H -->|进程内调用 generate| L
    end

    subgraph E["进程 C · vLLM EngineCore"]
      S["调度器组批"]
      G["vLLM GPU Worker"]
      S -->|UniProcExecutor<br/>进程内调用| G
    end

    F -->|Runtime 跨进程派发| W
    W -->|ZeroMQ 进程间通信| E

    classDef service fill:#dcecff,stroke:#4776b3,color:#183d6a
    classDef engine fill:#d9f2e9,stroke:#24856b,color:#134938
    class R,H service
    class L,S,G engine
{{< /mermaid >}}

**Frontend 到 Dynamo Worker（A → B）。** Frontend 和 `python -m dynamo.vllm` 分别启动。后者在进程内[创建 `AsyncLLM`][dasync]，把它作为 `engine_client` [交给请求处理器][dhandler]，并将 [`handler.generate` 绑定到服务接口][dbind]。收到请求后，处理器直接调用 [`engine_client.generate()`][ddpengine]。这是同一进程内的 Python 方法调用，无需另起 `vllm serve`。

**AsyncLLM 到 EngineCore（B → C）。** `AsyncLLM` [创建引擎客户端][vclient]，客户端[启动本地引擎][vlaunch]，由进程管理器[另起 EngineCore 进程][vproc]。请求和生成结果通过本机的 [ZeroMQ 进程间通信（IPC）][vipc]往返。EngineCore [创建调度器和执行器][vcore]，调度器决定哪些请求进入本轮计算。此例中，[`UniProcExecutor`][vuni] 直接在进程 C 内初始化并调用 [GPU Worker][vgpu]。这里的“单进程”指模型执行这一层。

若改为单机两卡、TP=2、PP=DP=1，并选用 [`mp` 执行器][vexec]，EngineCore 会按[本地 rank][vmp] 再[启动两个执行进程][vmpproc]，共同计算同一条请求。Frontend 仍只选中一个 Dynamo Worker。Pod、操作系统进程和可独立接收请求的 DP Rank 不能按数量互推，[4.2 节](#pod-to-dp-rank)再看多副本时的调度粒度。

### 3.4 PD 分离时的两次选点 {#dynamo-pd-flow}

同一条对话请求换成 [vLLM 分离示例][ddisagg]中的两组 Worker 后，Frontend 负责衔接预填充和解码。

1. **选择 P。** Frontend 发现同一命名空间、同一模型下配套的 P、D 服务，激活内部 [Prefill Router][dpd]。它结合前缀命中和负载选出 P，Frontend 向 P 派发预填充请求。
2. **选择 D。** P 完成预填充，向 Frontend [返回交接参数][dhandoff]。Frontend 把参数放入解码请求，由[解码路由器按负载选 D][ddecode]，再向 D 发起第二次调用。
3. **传输与返回。** D [读取传输参数][dkvparams]，通过 vLLM 的 `NixlConnector` 从 P 取得 KV，继续生成并经 Frontend 返回结果。**KV 数据直接在 P 和 D 之间传输。**

这条路径中，两个阶段的选点和调用都由 Frontend 组织。使用独立 `dynamo.router` 时，[调用方需要自行衔接两个阶段][dpd]。

### 3.5 网关接入与 Dynamo EPP {#dynamo-gateway-epp}

接入 Gateway API Inference Extension（GIE，Dynamo 文档中也写作 GAIE）后，网关保留客户端连接，通过 [`ext_proc` 调用 Dynamo 自己实现的 EPP][deppapi]。EPP 运行 Dynamo 的选点逻辑，将[目标端点返回给网关][depptarget]。Rust EPP 通过 [`DYN_EPP_MODE`][deppmodes] 区分两种后端接入方式。

**`dynamo`（默认）。** Dynamo Operator 根据部署清单（`DynamoGraphDeployment`，简称 DGD）创建 EPP 和 `InferencePool`。EPP 通过 Dynamo Runtime 发现 Worker。网关把请求发到选中 Pod 内的 [Frontend 边车][ddirect]。这个 Frontend 以 `--router-mode direct` 运行，按已有决定转给 Dynamo Worker，避免再选一次。

**`standalone`（实验性）。** 在[原生 vLLM 示例][dvanilla]中，EPP 根据 `InferencePool` 的选择器监听就绪 Pod，直接订阅各 Pod 的 KV 事件。它调用 vLLM 的 `/v1/chat/completions/render` 取得选点用的 token，网关再把原请求发给选中的 `vllm serve`。这条路径不依赖 Dynamo Runtime，也没有 Dynamo Worker 或 Frontend 边车。选点服务[嵌在 EPP 进程内][deppembed]，无需另起 `dynamo.router` 或 `dynamo.select_service`。

v1.7.1 [源码包含这两条分支][depprun]。[原生 vLLM 接入指南][dexperimental]仍要求使用包含该实现的构建，且[示例范围][dscope]限于 PD 混部、每个 Pod 的 DP 规模为 1。仅凭源码中的开关无法确认某个预构建镜像支持这条路径。

**从 Go EPP 到 Rust EPP。** Dynamo 原本就用 Rust 选择推理 Worker。[PR #8783][deppintro] 的作者认为，Envoy 的 `ext_proc` 协议稳定，直接用 Rust 实现这个接口，预计维护工作量较小。按作者的计数，`Envoy（C++）→ Go gRPC → C 接口 → Rust` 缩短为 `Envoy（C++）→ Rust gRPC`，跨语言调用从三次减到一次。[v1.3.0 引入 Rust EPP][depp13] 时，[默认实现仍是 Go][deppcomment]。

对照同一条 PD 混部对话请求，源码还显示了**推理 Worker 和网关转发地址如何确定**。

- **v1.4.0 的 Go EPP。** 在[混部示例][dgoagg]中，GIE 的 `decode` 调度配置（Profile）先按标签过滤候选。打分插件 `DynDecodeScorer` 将[请求体中的对话内容和候选 Pod 列表][dgojson]分别编码为 JSON，通过 [CGO 调用 C 接口][dgocgo]。Rust 侧分词、限定候选范围，[选出 Worker 和 DP Rank，并返回 token ID][dgoroute]。Go 插件把 Worker ID 和 rank 写进请求头，供 [`direct` 模式的 Frontend 定向派发][dgodirect]，却给所有候选[统一返回 1 分][dgoscores]。若扩容后有多个候选，GIE 的 [`max-score-picker` 在同分端点中随机选择][dgopicker]，决定[网关转发地址][dgodest]。因此，接收 HTTP 请求的边车与执行推理的 Worker 可能分处两个 Pod。
- **v1.7.1 的 Rust EPP（`dynamo` 模式）。** [`ext_proc` 服务将请求体交给 `pick`][deppbody]。它分词后[直接调用 KV 路由器][depproute]，用[选中的 Worker ID 查出 Pod 地址][deppresolve]，再通过同一个网关协议[返回目标地址和路由请求头][deppreply]。这条路径省去了跨语言传递两份 JSON 的步骤，也无需再从同分端点中选一次。

[PR #11355][dprgo] 移除了 Dynamo 仓库中的 Go EPP。[v1.5.0 起][drelgo]，随 Frontend 镜像交付的 Rust EPP 成为默认实现。它仍独立运行，遵循 [LW-EPP 的 `ext_proc` 接口][deppapi]，但不再加载旧版 Go 插件和调度 Profile。自定义策略能否迁移，取决于 [4.7 节](#36-策略与插件化换一个算法能换到哪一层)所述的 Dynamo Router 扩展点。

单独升级 Operator 时，旧 DGD 仍可保留 [1.4 系列 Go EPP 镜像和 `eppConfig`][dmigrate]。迁移时需要同时换成 1.5 及以上的 Rust EPP 镜像并移除该字段。Operator [按组件运行时版本检查这项组合][dadmission]。

<span id="三在相同条件下看四个项目的十项能力"></span>

## 四、推理路由的十一项能力对比 {#routing-capabilities}

一次调度先要判断**哪些后端能接这条请求**，再决定**当前交给谁**。前者取决于部署方声明的角色、地址和并行配置，后者还要结合负载、缓存和调度策略。单凭一个地址或一条利用率曲线，路由器无法还原整个模型的部署形态。

下文比较 llm-d Router 的 EPP 和 Coordinator、MindIE Motor 的 Coordinator，以及 NVIDIA Dynamo 的 Frontend 内嵌 KV Router。Motor 中接收请求并执行调度的进程叫 Inference Worker，Dynamo 中被选中执行推理的模型服务叫 Worker。llm-d 和 Motor 的端点指可单独选择的目标，Dynamo 的 [Endpoint][dendpoint] 则可由多个 Worker 共同提供。

### 4.1 服务发现与实例管理｜D3 从注册到入池 {#31-服务发现和实例管理新来的-d3-怎样变成一个候选}

假设新上线的模型服务 D3 采用 PD 混部，一个 Pod 内有两个数据并行副本（DP Rank），共用入口 `10.10.0.23:8000`。三套系统获知 D3 角色和副本数的途径各不相同。

**llm-d Router 读取部署清单。** 在默认的 [Kubernetes 发现路径][ldisc]中，部署方在 `InferencePool` 中声明 Pod 选择器和目标端口，在 Pod 上设置角色标签和本地 rank 数。EPP 监听池及其选中的 Pod，根据就绪状态和配置变化更新端点表。池的选择器决定哪些 Pod 入池。按角色分池时，网关可把各阶段交给对应池的 EPP。若共用一个池，相应阶段的调度配置（Profile）可以启用[角色过滤器][lroles]。

例如，D3 标注 `llm-d.ai/role: prefill-decode`，可以同时通过 `prefill-filter` 和 `decode-filter`。分离部署中，仅标为 `prefill` 的实例无法通过解码过滤器。在这个共用池的例子中，只有启用相应的过滤器，标签才会影响该阶段的筛选。缺少该标签时，这一版本的 `decode-filter` 仍会保留该端点。

没有 Kubernetes 时，部署方也可以维护[文件清单][lfilelist]。下面的第一段配置让 EPP 加载文件发现插件，第二段是它读取的清单。D3 的两个条目共用地址和端口，分别声明 rank 编号和按请求头分流的方式。

```yaml
plugins:
  - name: worker-list
    type: file-discovery
    parameters:
      path: /etc/epp/endpoints.yaml
      watchFile: true
dataLayer:
  discovery:
    endpoints:
      pluginRef: worker-list
```

```yaml
endpoints:
  - name: d3-rank-0
    address: "10.10.0.23"
    port: "8000"
    rankIndex: 0
    rankByHeader: true
    labels:
      llm-d.ai/role: prefill-decode
  - name: d3-rank-1
    address: "10.10.0.23"
    port: "8000"
    rankIndex: 1
    rankByHeader: true
    labels:
      llm-d.ai/role: prefill-decode
```

`watchFile` 默认关闭。示例启用后，文件变更触发[重新加载][lfilereload]。若整份 YAML 无法解析，端点表保持原样。若只有 `d3-rank-1` 的端口误填成 `"80000"`，插件仍会[应用有效条目][lfileapply]，跳过错误条目并删除旧表中不再出现的端点。这时日志会报错，候选表却已从两个端点变成一个。

**MindIE Motor 由节点注册，控制面组装实例。** 在原生托管部署中，每个 Pod 内的 NodeManager 根据启动配置构造 [`RegisterMsg`][mreg]。`job_name` 供 Controller 归组，`role` 声明[推理角色][mrole]，`parallel_config.dp_size` 表示实例的 DP 规模。`dispatch_capabilities` 说明引擎支持哪些阶段交接协议。`pod_ip`、业务端口列表 `business_port` 和 `enable_multi_endpoints` 则决定该 Pod 可以提供哪些入口。D3 注册为 `union`，分离部署的 P、D 分别注册为 `prefill` 和 `decode`。

Controller 将同一任务下的 Pod [组装成逻辑实例][massemble]，分配端点编号并组织启动。实例就绪、暂停或移除时，[EventPusher][mevent] 将变化发给 Coordinator 管理进程。管理进程维护成员表，通过 ZeroMQ（ZMQ）通知各个 Inference Worker。Inference Worker 收到连续版本的增删通知时[更新本地候选][mdelta]，发现版本缺口时重新拉取成员表。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":28,"nodeSpacing":18,"padding":7}}}%%
flowchart TB
    N["Pod 内的 NodeManager"] -->|注册角色、并行配置和端口| C["Controller<br/>按任务组装实例"]
    C -->|推送实例变更| M
    B["独立部署<br/>登记已有引擎"] -->|角色与地址| M
    subgraph CO["Motor Coordinator"]
      M["管理进程<br/>维护成员表"] -->|通知成员变更| W["Inference Worker<br/>更新本地候选"]
      W -.->|版本跳变时拉取全表| M
    end
    W -->|转发推理请求| I["模型服务 D3"]
{{< /mermaid >}}

另外两种入口的职责不同。[第三方引擎纳管][mdpdoc]仍经 Controller，外部代理上报已有的端点。[独立部署 Coordinator][mstand] 则跳过 Controller，由部署方用启动参数或管理命令登记引擎。例如 `--decode "10.10.0.24:8000,8001"` 登记一个解码实例的两个端口。`register set` 替换成员表，`add` 和 `del` 分别增删成员。

**NVIDIA Dynamo 由模型 Worker 发布服务信息。** 以 vLLM 为例，Worker 根据启动时的[分离模式][drole]设置 `worker_type`。PD 混部用 `Aggregated`，分离部署用 `Prefill` 和 `Decode`。解码 Worker 还可用 `needs` 声明它依赖预填充服务。Worker 从 `vllm_config.parallel_config` [计算自己管理的 rank 范围][ddprange]，把[起始编号和数量][ddpadvert]写入 [`ModelRuntimeConfig`][drangebuild]，再用 [`register_model`][dregister] 发布模型名、服务端点、角色、依赖和运行配置。

Frontend 的 [`ModelWatcher`][dwatch] 订阅 Runtime 的发现事件。它按命名空间、组件、端点、模型和角色组织 [Worker 集合][dtune]，校验模型部署信息是否兼容。路由层还会按 Worker 编号[更新运行配置表][dconfigs]，新增时校验 DP 范围，移除时删除对应记录。单机设置 [`--discovery-backend file`][dinstall] 时，运行中的服务写入注册记录。多机可用 etcd。使用 [Dynamo Operator][dendpoint] 时，发现后端读取 `DynamoWorkerMetadata` 和 `EndpointSlice`。

**讨论议题**　D3 有两个 rank，却只公布一个地址。即使监控里出现了两组数据，也无法仅凭这些数据确定请求如何到达 rank 1。[下一节](#pod-to-dp-rank)沿用 D3，区分引擎运行的副本数、路由器建立的候选数和真正可指定的目标。

### 4.2 部署形态与调度粒度（Pod 到 DP Rank） {#pod-to-dp-rank}

D3 的两个 rank 共用 `10.10.0.23:8000`。**只知道这个地址，路由器就只能选择入口。** 若要从入口后面的两个 rank 中选一个，路由器既要知道有哪些 rank，又要有后端支持的指定方式。下表假设 D3 已通过角色和就绪检查。

| 项目 | 部署方或引擎声明的信息 | 路由器看到的候选 |
|---|---|---|
| llm-d Router | Pod 声明本地有两个 rank | 两个同地址的端点，靠请求头区分 |
| MindIE Motor | 实例的 DP 规模为 2，关闭多端点 | 一个可路由端点，部分请求可另带 rank |
| NVIDIA Dynamo | Worker 的起始编号为 0，数量为 2 | KV 路由可选这个 Worker 的 rank 0 或 1 |

以大型混合专家模型（MoE）为例，rank 0 有 8 个在途请求，rank 1 只有 1 个，且只有 rank 1 缓存了 A 的系统提示词。仅选中 D3 时，后端仍可能把 A 交给 rank 0。若两个 rank 分别监听 8000 和 8001，向 8001 发送请求就能选中 rank 1。若由后端自行均衡，外部路由器可以只选入口。

这里的 DP Rank 指承接整条请求的数据并行副本。张量并行（TP）让多张卡分担同一层的计算。专家并行（EP）把专家分布在不同设备上，每个 token 使用哪些专家由模型内部的门控网络决定。路由层无需据此重建专家的分布。

**llm-d Router 按端口和注解展开候选。** 对于只有一个目标端口的 InferencePool，如果 Pod 缺少本地 rank 数的[注解][ldplimit]，EPP 只建一个端点。加上 `llm-d.ai/data-parallel-size-local: "2"` 后，EPP 为 D3 建立[两个端点][ldpbuild]，`RankIndex` 分别为 0 和 1，`RankByHeader` 为真。选中后者时，EPP [写入 `x-data-parallel-rank: 1`][ldphead]，网关把请求转到同一个 8000 端口，模型前端据此分流。若每个 rank 独立监听，部署方按 rank 顺序在 `spec.targetPorts` 列出端口，EPP 直接选端口。

在共享入口上，[指标提取器][ldpmetrics]按配置的 rank 标签读取各引擎的负载序列。使用精确前缀索引时，[KV 事件源][ldpkv]为地址和端口追加 `/rank-1` 这样的后缀，把缓存块记到对应端点。缺少分 rank 的指标或事件时，即使端点已经分开，也未必能分别估计它们的负载或缓存命中。

若一个 DP 组跨 Pod，每个 Pod 都有独立的 vLLM Rust 前端，可用 `--data-parallel-start-rank-label` 指定记录 Pod 序号的标签。每个 Pod 有两个 rank 时，序号为 1 的 Pod 对应全局 rank 2、3。[该版本文档][lrank]指出，vLLM Python 前端在混合或外部负载均衡下只接受本地编号。若整个组只暴露一个前端，EPP 也无法仅凭该地址找到其他 Pod 上的 KV 事件源。

**MindIE Motor 按实例下的可路由端点选点。** 原生托管时，Controller 根据[多端点开关和端口列表][mbuild]构造端点。开启多端点且设备数足够时，两个独立端口可以对应同一实例中的两个端点。跨 Pod 的普通 DP 实例由 Controller [分配实例内唯一的端点编号][mdpgroup]。Inference Worker 取候选时[排除不接收请求的 headless 端点][mdpeps]。D3 关闭了多端点，`dp_size=2` 仍然成立，但调度器只取编号为 0 的入口，两个 rank 共用一份端点负载。

Inference Worker 按 `(instance_id, endpoint_id)` [提交负载][msc]，向选中端点的 [`ip` 和 `business_port`][mdpsend] 发送请求。默认调度策略为 `load_balance`。为预填充或 PD 混部实例开启 [`prefill_scheduler_type=kv_cache_affinity`][mkv] 后，Coordinator 可向 KV Conductor 查询各 rank 的缓存命中。实例只有一个可路由端点时，策略取[匹配量最大的一份结果][mdpbest]为端点评分，有效命中时[记下对应的 rank][mdpfold]。

**获知命中的 rank 不保证请求会落到那里。** 在 SGLang 的 PD 分离路径中，[`UnifiedPDRouter`][mdpsgl] 把命中的编号写入 Prefill 请求体的 `routed_dp_rank`。这一逻辑只适用于这条预填充路径，不能由此断定 PD 混部的 D3 或独立 Decode 也会收到同样的指令。

在 [vLLM 的 E/P/D 分离路径][mdpepdscope]中，接收编码缓存和执行预填充的 rank 必须一致。多端口时[沿用选中的端点][mdpepd]。多 rank 共用入口时，可按[请求 ID 的哈希][mdpepdfield]选定接收方，在首次[预填充请求][mdpepdhead]中写入 `X-data-parallel-rank`。

**NVIDIA Dynamo 按 Worker 注册的范围展开候选。** Frontend 的[默认路由模式][dfront]是 `round-robin`，按 Worker 轮询。Worker 集合若[发布自己的路由配置][dtune]，则以该配置为准。对由 Frontend 分词、接收 token ID 的模型 Worker，启用 `--router-mode kv` 时，KV Router 从 `data_parallel_start_rank` 开始，按 `data_parallel_size` [枚举这个 Worker 管理的 rank][denum]。D3 上报起点 0、数量 2，形成两个 [`(worker_id, dp_rank)`][ddpkey] 组合，调度器分别读取它们的[前缀命中和负载][ddpscore]。

以 vLLM 为例，启用 `data_parallel_external_lb` 时每个 Worker 只上报一个 rank。启用 `data_parallel_hybrid_lb` 时上报本地的一组，两者都关闭时上报整个 DP 组的范围。因此一个 Worker 可以代表多个 rank，Worker 数与 Pod 数也未必相同。

假设跨 Pod 部署中的某个 Worker 管理全局 rank 2 和 3，KV Router 选中 3 后，按 `worker_id` 派发并在[内部请求][ddpsend]中写入 `routing.dp_rank=3`。Worker [读取该字段][ddpread]并[换算出本地编号 1][ddplocal]，以 [`data_parallel_rank=1`][ddpengine] 调用 vLLM。字段缺失或超出该 Worker 的范围时，适配器交给 vLLM 自行选择。

截至 2026 年 12 月 14 日，Dynamo 主线 `f8811ac9` 已将[派发代码][ddpnew]迁至 `lib/router/host`，仍传递 `routing.dp_rank`，[vLLM 适配器][ddpnewhandler]也仍按起始编号换算。

**讨论议题**　若 A 到达 D3 后仍然重算了提示词，可以对照调度器选中的 rank、派发时的端口或请求字段，以及引擎实际执行的 rank。三者指向同一副本时，还需核对缓存块在请求到达前是否已被驱逐。

### 4.3 健康与故障处理｜D1 可访问但生成停滞 {#32-健康与故障处理d1-还活着却不再输出}

D1 的接口还能返回指标，请求 A 却迟迟没有收到第一段输出。路由器停止向 D1 派发新请求、A 在其他实例上继续生成、D1 恢复接单，是三个独立的过程。

**llm-d Router** 的 [Kubernetes 发现][ldisc] 看聚合的 Pod Ready 条件，还会排除正在删除的 Pod。文件清单本身没有这类信号。可配置的 [`endpoint-health-filter`][lhealth] 能根据连续轮询失败次数和持续时间过滤端点，轮询恢复后清除对应标记。也能按响应状态码暂时摘除，反复失败时延长摘除时间。停滞检测默认关闭。配置 `stallDuration` 后，若端点在这段时间内没有返回成功响应的正文，且至少有 `stallMinRequests` 个请求各自等待了这么久，才满足停滞条件。该数量默认是 2。

若该过滤器判断所有候选都不健康，它会保留全部输入，后续步骤仍可能选中其中之一。探测 D 侧代理的 `/health` 可能只能确认代理进程可用。可选的 Alpha [`health-data-source`][lprobe] 能把探测端口指到模型服务。即使模型服务的探针正常，也不能证明每个 rank 都在生成 token。

**MindIE Motor** 有两套时间尺度。Controller 依据心跳和故障事件处理实例隔离、恢复与重新注册。Coordinator 侧的 [`CircuitBreakerManager`][mcb] 按实例累计连续失败，达到条件后打开熔断，候选选择会避开它。成功可能促使提前恢复，恢复探测失败会延长等待。[Coordinator 的路由选择逻辑][mchoose]先找协议兼容且未熔断的 P/D 对。若找不到，只有在允许单实例处理且存在符合条件的实例时，才会交给 `PDHybridRouter`。否则返回 HTTP 503。熔断解除只恢复调度资格，实例重建由 Controller 负责。

**NVIDIA Dynamo** 的 Runtime 客户端在路由请求失败后会[暂时避开出错的 Worker][dinhibit]。这个决定只在本地生效，默认持续 5 秒，发现事件可提前恢复或移除该 Worker。因此 R1 已避开 D1 时，R2 仍可能选择 D1。对已在生成的 A，Frontend 另有[请求迁移机制][dmigration]。[`--migration-limit`][dfront] 默认是 0，即关闭迁移。启用后能否接续生成，还取决于已经保存的 token 序列能否重放。

**讨论议题**　D1 停滞、D2 重启时，最后一个候选的保留、拒绝或替换规则决定新请求的去向。已输出部分文本的 A 能否续跑，还取决于生成状态的保存位置。

### 4.4 请求准入与队列｜交互请求的等待位置 {#33-请求准入与队列第九个请求在哪里等}

假设开篇的 8 个请求均为后台长任务。第 9 个请求 B 来自交互用户，只有几十个 token。等待期间的请求体归属、优先级调整位置和容量耗尽后的拒绝方式，分别取决于各层的准入机制。

**llm-d Router** 的[流量控制][lfc]默认关闭。启用 `flowControl` 后，EPP 先按优先级分组，再按配置的身份将同组请求划入不同的流（flow）。流之间如何分配调度份额，流内按什么顺序出队，可以分别配置。队列限制请求数、总字节数和最长等待时间。后端饱和时 B 可能留在 EPP 等待，过期或超限时可能被拒绝。若两个租户都落入同一条默认流，流间公平调度就无法区分这两个租户。

**MindIE Motor** 的 [`SimpleRateLimiter.is_allowed`][mrate] 使用令牌桶。一枚令牌代表一次准入机会，与 B 的输入 token 数无关。配置优先级预留后，普通请求在桶里还有少量令牌时就可能收到 429，高优先级请求可以使用预留。通过信任校验的严格优先级有单独旁路。调度侧另有[软负载门槛][mhint]，过滤后没有可用实例时可以回退。B 若在入口被限流，会直接收到 HTTP 429，不会留在令牌桶中等待。

**NVIDIA Dynamo** 的 KV 路由区分[候选过滤][dfilter]与[排队][dqueue]。例如，`--active-prefill-tokens-threshold` 会把过载 Worker 排除在普通选点之外。策略类的 `prefill_busy_threshold_frac` 则决定是否等待预填充容量，默认未设置。当该类的所有合格 Worker 都忙且队列允许等待时，B 可以入队。扁平策略类默认按最早截止时间优先（EDF），另有先到先服务（FCFS）和加权最短处理时间优先（WSPT）。若该类的队列上限设为 0，所有合格 Worker 都忙时直接[拒绝请求][dreject]，默认返回 HTTP 529。

**讨论议题**　B 的客户端只允许等待 200 ms。代理、路由队列和引擎队列各自消耗的时间，以及各层对过期、拒绝和取消的计数方式，决定了超时的归因。

### 4.5 推理状态感知｜缓存命中与可用容量 {#34-推理状态感知有缓存和有余量各从哪里来}

假设 D1 的缓存占用率为 90%，D2 为 40%。这两个数无法说明 A 的系统提示词缓存在哪个端点，也无法区分活跃序列占用的块与可回收的块。下图将三种信息按来源分开。引擎指标按周期采集，前缀匹配需要结合本次输入查询，路由器则可以在派发时立即更新本地负载。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":32,"nodeSpacing":28,"padding":10}}}%%
flowchart TB
    M["引擎指标"] -->|定期采集| U["排队与运行数<br/>缓存占用率"]
    E["写入与驱逐事件"] -->|更新| K["前缀索引"]
    A["派发与完成记录"] -->|增减计数| B["本地在途负载"]
    U --> S["筛选与评分"]
    K -->|按输入查匹配长度| S
    B --> S
{{< /mermaid >}}

**llm-d Router** 把采集与请求级查询分开。周期指标能反映引擎已经看见的工作。[近似前缀插件][lapprox] 在 `PreRequest` 把选中的端点和提示词块关联起来，相当于根据本次派发预测下一次可复用的位置。若请求在第一段响应体到达前异常中断，插件可以[撤回本次新增记录][lrollback]，保留其他请求已有的记录。相比之下，[精确前缀插件][lprecise] 消费 Worker 的 KV 事件维护索引，为每个候选写入 `PrefixCacheMatchInfo`。两者均可向前缀 Scorer 提供输入，前者主要依据派发历史，后者依赖事件是否完整且及时。

**MindIE Motor** 的 [KV 亲和调度][mkv] 由 KV Conductor 订阅缓存事件，按 rank 维护设备高带宽内存（HBM）、主机内存和磁盘等层级的索引。Coordinator 用请求的 token ID 查询，按介质折算命中收益，再结合负载。`unified` 融合负载和命中成本，`load_gated` 先缩小到低负载候选再比匹配长度。该策略适用于 P 和 PD 混部实例。分离部署中，P1 的前缀命中不会直接给 D1 加分。

**NVIDIA Dynamo** 在 KV 路由模式下默认消费引擎事件。[KVPublisher 发布缓存块的新增和移除事件，KVIndexer 更新前缀索引][ddesign]。设置 `--no-router-kv-events` 后，路由器改用派发历史估计缓存。内置策略可以结合各 rank 的前缀匹配、尚待预填充的 token 数和活跃请求占用的缓存块评估成本。前缀命中会减少预计输入工作量，已在生成的序列仍然占用资源。

假设 D1 刚驱逐一块缓存，索引还没处理移除事件，同时 R1 又向 D1 发了两个请求。一次决策可能既高估缓存复用，又低估排队。两个误差方向相同，原因却独立。

**讨论议题**　一次选点涉及指标采样时间、已处理的最新缓存事件和最近一次本地派发。索引查询失败与确认零命中是两种状态，策略可能采用不同的回退方式。

### 4.6 在途负载与资源生命周期｜首段响应与请求结束时的计数变化 {#35-在途账本与资源生命周期首包之后还欠多少工作}

路由器把已经派发、尚未完成的工作记在所选目标上，形成在途负载。假设 A 有 4,096 个输入 token，其中 3,072 个已命中完整缓存块。若按未命中部分估算，派发时多了 1,024 个输入 token 的工作和 1 个活跃请求。假设输出很长，用户在第 20 个生成 token 后断开。输入负载和活跃请求的扣减时间，分别决定两项计数的持续时长。

**llm-d Router** 在[在途插件][linflight]中区分待处理的 token 数 `Tokens`、尚未释放 token 计数的请求数 `PendingRequests` 和在途请求数 `Requests`。假设是流式请求，只有一个 PD 混部端点，按默认配置不估算输出，也未开启 KV 事件提前结算。派发后三者的增量是 1,024、1、1，收到第一段响应体后变成 0、0、1，流结束后才全部归零。即便输入完全命中，仍可能有一条等待完成输入阶段的请求。设置 `kvEventsSourceRef` 并具备准确 token 和可关联的事件时，还能用解码引擎的 `BlockStored` 信号判断输入工作完成。独立 P 上算完的时间与 D 取到这些块的时间之间可能相隔一段传输等待。

**MindIE Motor** 的 [`AsyncSchedulerClient.select_and_allocate`][msc] 将选择和提交分为两步。Inference Worker 根据快照计算目标，随后用[比较并交换（CAS）操作][mcommit] `cas_add` 向共享内存中的端点负载加上本次分配量。如果另一进程更新了同一个目标，原快照可能已不满足提交条件。重选或重试发生在这一层。释放侧 `update_workload` 使用 `cas_sub_floor0`。计数最低扣到 0。这个下限可以避免负数，无法单独排除同一笔分配被重复释放。

[BaseRouter][mbase] 有准备失败回滚、请求上下文退出和残留负载回收路径。[UnifiedPDRouter][munified] 还按尝试次数管理 P、D 的分配和异步释放。一次尝试失败后，旧资源的释放可能和下一次尝试重叠。引擎返回第一段响应、P 的释放任务完成和 D 归还资源有各自的触发条件。首 token 时延（TTFT）只反映其中一部分过程。

**NVIDIA Dynamo** 的 [`KvRouter`][drouter] 维护调度记账，区分输入工作与活跃序列。[`RequestGuard`][dguard] 在输出包含首批 token 时标记 Prefill 完成。没有生成 token 的控制消息与实际输出在该路径中可分别识别。请求结束、取消或守卫对象销毁时，调度器可以撤销预先登记的负载。若生命周期事件遗漏，内嵌 KV Router 有本地过期扫描。扫描清除的是本副本认为过期的记录，执行清理本身不会通知所有副本删除。

**讨论议题**　客户端断开、D 停止计算和 P 释放待传输块可能发生在不同时间。路由器恢复可接纳容量的时机取决于它采用的完成信号。

### 4.7 策略与插件化｜候选排序与最终提交 {#36-策略与插件化换一个算法能换到哪一层}

一种前缀亲和策略优先复用缓存，命中收益相近时再选择负载较小的端点。该策略涉及候选获取、特征比较和目标确定。按租户延后派发则涉及准入和排队。

**llm-d Router** 可把前缀查询放在 DataProducer，硬条件放进 Filter，软偏好由多个带权 Scorer 表达，再由 Picker 确定目标。是否还要执行另一个角色的 Profile 由 ProfileHandler 决定。插件可以用不同实例名复用同一类型。按 [plugins 与 builtins 的分界][lplugins]，准入调用位置、流控运行时和驱逐执行器由框架装配，内部策略才是可以按契约替换的部分。评分插件只给出分数。请求何时出队由流控模块决定。

**MindIE Motor** 的[外部调度策略接口][mpolicy]规定候选的返回形式。`EndpointSelectionPolicy.rank(SelectionInput)` 同步返回一组有序的 `RankedCandidate`，或者用 `None` 放弃本次选点。框架校验候选 ID、排除集和分值，按列表顺序取首项，`score` 供观测使用。若提交冲突，可以拿刷新后的视图再执行一次。启用时按 Inference Worker、按角色隔离插件进程，因此插件对象里的一份计数不能天然作为全部进程的共享负载。

**NVIDIA Dynamo** 在 [`RouterPlugins`][dplugins] 上分别接受 `with_request_classifier` 与 `with_worker_selection`。前者能影响请求归类，后者面向合格候选做选择。[策略配置][dtune]可为 PD 混部、预填充、解码分别选择已编入程序的策略。运行时仍负责发现、资格检查、排队、记账和指标。选出低成本候选的逻辑可以替换，处理一次请求的全部控制流仍由宿主组织。

**讨论议题**　提交时快照失效可能触发重选。修正目标和提交负载的责任归属，以及日志对首次排序与最终提交的保留范围，影响决策复原。

### 4.8 分离式推理与编排｜跨阶段调用与状态归属 {#37-分离式推理与编排谁发送第二个请求}

A 的两张图片已经完成编码，P1 即将开始计算。不同编排方式下，D 的确定时机、请求体的保存位置和跨阶段参数的归属各不相同。

**llm-d Router** 支持[两种编排方式][lcoord]。在[串行 PD Sidecar 路径](#pd-sidecar)中，EPP 一轮选出 D1 和 P1，网关把请求转给 D1 Pod 内的代理，代理调用 P1 后再调用本地 D1。[Coordinator](#coordinator) 持有跨阶段上下文，串行分离路径在 P1 返回 KV 参数后再独立调度 D。若条件解码收到 HTTP 412，Coordinator 继续执行后续步骤，先前选出的 D 不会为 A 预留名额。模型版本、传输域等条件仍可能限制最终候选。

**MindIE Motor** 在 [UnifiedPDRouter][munified] 中依据引擎能力选择交互协议。以 vLLM 为例，Handoff 对应 `prefill_handoff_decode`，先给 P 分配资源，获得交接信息后再分配 D。Trigger 对应 `concurrent_engine_sync`，先选 D 并发起请求，D 回调持有该请求的 Inference Worker 的元数据服务（metaserver），由这个进程再分配 P。[每个进程都有独立回调端口][mchoose]，默认是 `12000 + worker_index`。普通推理入口可达时，回调端口仍可能不可达。

{{< mermaid >}}
%%{init: {"sequence":{"width":86,"height":38,"actorMargin":25,"messageMargin":22,"mirrorActors":false,"diagramMarginX":5,"boxMargin":6}}}%%
sequenceDiagram
    participant W as 路由进程
    participant P as P1
    participant D as D1
    alt Handoff
        W->>W: 分配 P
        W->>P: Prefill
        P-->>W: 交接参数
        W->>W: 分配 D
        W->>D: Decode 和交接参数
    else Trigger
        W->>W: 分配 D
        W->>D: 发起生成
        D->>W: 回调原进程的元数据服务
        W->>W: 分配 P
        W->>P: 触发 Prefill
        P-->>D: 引擎间交接 KV
    end
    D-->>W: 生成结果
{{< /mermaid >}}

图中的路由进程是 Motor Coordinator 的 Inference Worker。P1 指向 D1 的虚线表示 KV 数据的去向，省略了引擎握手和确认消息。Trigger 中 D 已收到生成请求。llm-d 的 EPP 提前选定 D 时，请求可能还在网关。Motor 还有[多模态 EPD 路径][mepd]，由 E 产生编码缓存，E 到 P 和 P 到 D 使用不同的传输配置。该文档对引擎、混部和连接器有单独限制。

**NVIDIA Dynamo** 的 [Frontend][dpd] 发现同一命名空间和模型下兼容的 `WorkerType.Prefill` 与 `WorkerType.Decode` 后可激活内部 Prefill Router。预处理之后由它接管 P 选择，把交接信息传给 D 路由。典型分离配置里，预填充路由器不跟踪解码阶段的活跃块，解码路由器不再按前缀重用给候选加分。尚未注册 P、P 路由正在激活、向 P 派发后失败，是三种情况。激活窗口可能返回 503，已经派发后交接失败也不会自动改走 PD 混部路径。[多模态示例][depd]还展示了 E/PD 和 E/P/D 两种数据流。

**讨论议题**　P 成功而 D 失败时，恢复路径取决于原交接参数的有效期、能够判断过期的组件，以及重新执行 P 或终止请求的决策位置。

### 4.9 路由决策追踪｜阶段耗时与选点依据 {#38-路由决策追踪看得见耗时能否解释-d1-为什么赢}

假设 A 的首个 token 比平时晚了一秒。排队、Render、选点、KV 等待和引擎执行的耗时有助于定位延迟。仅有 `scoring` 区间的起止时间，仍无法确定 D2 是否参与评分。

**llm-d Router** 的 [追踪字段目录][ltele] 列出 `run_scheduler_profile`、`filter_endpoints`、`scoring`、`pick_endpoints`。记录中的准入等待、过滤前后数量、Scorer 名称和 Picker 目标可以串起一条选择路径。[Picker 调用前][lprofile]先记录输入数量和高分候选，当前[上限为 5][ltop]，分别放入 `top_endpoints` 和 `top_scores`，再记录实际目标。若有 20 个候选，D2 不在前五名里，无法仅凭这两个数组判断它是第六名还是根本没参加。过滤记录可补充候选范围信息。

**MindIE Motor** 在 [BaseRouter][mbase] 记录转发到引擎首块等阶段耗时，[调度提交日志][mlog]中的 `req_id` 关联请求，`instance` 和 `endpoint` 标识最终目标，`proposed` 标识初次建议，`repicked` 表示目标是否改变。`committed` 是本次提交的增量。使用 KV 亲和策略时，`load` 可记录选点时的负载读数。例如首次建议 D1，最终提交 D2，日志可以区分“策略原本就选 D2”和“提交过程中发生重选”。这条选中记录并不包含当时所有落选者的完整输入向量。

**NVIDIA Dynamo** 在 Frontend 打开 `DYN_REQUEST_TRACE` 后，还要在 `DYN_REQUEST_TRACE_RECORDS` 中显式选入 `router_selection`。按[请求追踪文档][dtraces]，一次 KV 调度选择对应一行，分离请求用 `worker_type` 区分阶段。候选以 `[worker_id, dp_rank, cost]` 表达，默认保留成本最低的 16 个及实际派发者，`DYN_REQUEST_TRACE_ROUTER_SELECTION_TOP_K` 设为 0 可保留全部已评分候选。它还记录截断前的候选数。最终成本可以比较，成本公式里的每个输入没有随之存下。在过滤阶段已被剔除的对象也不会进入这张成本表。

**讨论议题**　若只记录前五名和最终目标，D2 缺席可能源于过滤或低分。并列后的轮转与提交阶段重选还需分别关联 Picker 和提交记录。

### 4.10 横向扩展｜副本数量与并行调度能力 {#39-大并发横向扩展副本数增加后谁在真正做选择}

路由副本或进程数从 1 增至 2，可以对应主备切换、同一共享内存域内的并行调度，或独立副本依据各自的负载视图同时选点。三种部署的请求分布和状态共享范围不同。

{{< mermaid >}}
%%{init: {"flowchart":{"rankSpacing":32,"nodeSpacing":28,"padding":10}}}%%
flowchart TB
    subgraph A["主备切换"]
      direction LR
      G["入口"] --> L["主副本"]
      G -.切换后.-> B["备用副本"]
    end
    subgraph M["进程共享内存"]
      direction LR
      W1["路由进程 1"] --> S["端点负载表"]
      W2["路由进程 2"] --> S
    end
    subgraph R["跨副本多活"]
      direction LR
      X["入口"] --> R1["R1 本地负载表"]
      X --> R2["R2 本地负载表"]
      R1 <-.可选同步.-> R2
    end
    A ~~~ M
    M ~~~ R
{{< /mermaid >}}

**llm-d Router** 的[部署文档][lops]区分单主选举、按代理优先级使用热备和全活。采用 Kubernetes Lease 时，主副本提供外部处理，其他副本可预先填充成员信息。按优先级路由时，保持准备状态的副本也未必持续接到同等流量。全活时，每个 EPP 都能走完整调度路径。若上游维持长寿命 HTTP/2 连接，Pod 数量与请求分布还会受代理连接方式影响。

**MindIE Motor** 的 [Coordinator][mcoord] 支持多个路由进程并行调度。一个 Coordinator 下的多个 Inference Worker 能各自处理请求，在本地执行策略，并访问同一个负载共享内存。管理进程维护成员和共享内存，观测进程采集并汇总指标。跨节点打开主备后，两边都可能在选主前启动子进程。服务就绪还要看角色。主锁异常时可以将角色标记为隔离状态（`isolated`），使就绪探测失败。此时即使进程数没有变化，对外服务资格已经变了。

**NVIDIA Dynamo** 可以有多个 Frontend 为同一个 Worker 集合做路由。使用内嵌 KV 路由时，各 Frontend 可以维护本地 KV 索引并处理自己的请求。Worker 事件会送到相应的索引消费者，副本间的活跃请求交换另有开关。因此，增加 Frontend 一方面增加可并行执行选择的进程，另一方面也可能增加重复索引、事件接收和状态维护。具体吞吐还取决于 token 处理、候选规模和事件速率，不能仅由拓扑推算。[KV Router 架构][ddesign]

**讨论议题**　入口请求数、实际执行调度的进程数和后端调用数各有不同的统计口径。以 llm-d 的 HTTP 412 分支为例，A 触发五次阶段路由，其中两次编码可以并行，预填充和最终解码仍要依次执行。

### 4.11 跨副本状态同步与一致性｜派发记录的可见时机 {#310-跨副本状态同步与一致性r2-什么时候知道-r1-选了-d1}

开篇示例假设没有请求完成，也没有新一轮指标抓取。R1、R2 按在途请求数选择最小负载端点。初始计数均为 D1 上 2 个、D2 上 6 个。下图假设两边都在派发完成后才得知对方的四笔新增请求。图中 R1、R2 表示路由副本，D1 表示解码实例，两条虚线表示副本间同步的计数变化，具体传输方式因实现而异。

{{< mermaid >}}
%%{init: {"sequence":{"width":86,"height":38,"actorMargin":25,"messageMargin":22,"mirrorActors":false,"diagramMarginX":5,"boxMargin":6}}}%%
sequenceDiagram
    participant A as R1
    participant W as D1
    participant B as R2
    Note over A,B: 初始视图均为 D1 有 2，D2 有 6
    par R1 的四次选择
        A->>W: 依次派发 4 个请求
        Note over A: 本地从 2 增至 6
    and R2 的四次选择
        B->>W: 依次派发 4 个请求
        Note over B: 本地从 2 增至 6
    end
    Note over W: 在途数 2 + 4 + 4 = 10
    A-->>B: 传播本轮新增的 4
    B-->>A: 传播本轮新增的 4
    Note over A,B: 两边现在看到 10，已派发的请求仍在 D1
{{< /mermaid >}}

上述时序区分了三种能力。共享前缀索引决定缓存位置的可见性。传播派发记录决定负载视图的新鲜度。两个副本竞争最后一个名额时，还需要能判定唯一成功者的容量分配操作。

**llm-d Router** 通过 `CrossReplicaSyncer` 在 EPP 副本间交换插件状态。例如，在途插件接入同步器后，每个副本只发布自己派发的工作量和完成速率。读取时再将其他副本的统计与本地实时值相加，避免把对端数据重复发布。

- [`redis-syncer`][lredis] 是 Alpha 插件。对端点状态，每个副本在 Redis Hash 中拥有自己的字段，周期写入时刷新有效期并读取其他字段，准备好对端聚合结果。调度时 `Get` 读本地缓存，再加上自己的实时值。即使网络通畅，R2 也可能在 R1 发布前或自己刷新前完成下一轮选择。
- [`p2p-syncer`][lp2p] 通过 gRPC 把状态推给对端。若对端在 `stateTTL` 指定的时间内未刷新数据，本地就不再计入该副本的负载。若两个副本之间的网络中断，它们可能都仍在接收请求，却逐渐不再把对方算入负载。此路径不使用共享存储，原子 `GetOrSet` 返回 `ErrCoordinationUnsupported`。

Redis 还有一条独立的请求级路径。`SET NX GET` 可以让**同一个请求标识**下先写入的值成为共同结果，比如多个阶段需要沿用同一次版本决策。开篇的 8 个请求有 8 个标识，彼此不会争用这个键。即使请求级操作是原子的，也没给 D1 建立跨请求的原子配额。[多活流控说明][lfc]进一步区分了固定份额和共享负载读数。以仅按请求数限流为例，两个副本各按 5 份本地额度派发，和两个副本各自依据延迟的全局读数判断是否还没到 10，行为不同。前一种方式有可能一边闲置、一边排队，后一种方式可能同时看到剩余名额。两种方式下，每个副本仍有独立的队列与公平性计数。

**MindIE Motor** 的多个 Inference Worker 可以直接更新同一份共享内存。假设两个进程同时读到 D1 同一个端点的[活跃负载 `active_tokens`][mwork] 为 2,048，分别打算增加 512。提交时，`cas_add` 比较预期负载，还检查端点记录的代次，防止槽位复用后写到新端点。一个进程写入成功后，另一个拿旧值提交会遇到冲突并按路径重试。如果重试后仍选 D1，两笔工作都提交完的读数应是 3,072。这个保证作用于相应账本的原子更新，候选排序和多个端点的联合选择并没有因此变成一个事务。[调度客户端][msc]还会在成员版本变化或心跳陈旧时重新拉取实例信息。这种原子更新只覆盖共用该内存的进程。ZMQ 同步成员表，跨主机的主备切换不提供同一份共享内存。

**NVIDIA Dynamo** 的内嵌 KV 路由默认关闭 [`--router-replica-sync`][dfront]。启用后，副本通过 Runtime 事件通道交换 [`AddRequest`、`MarkPrefillCompleted`、`Free`][ddesign]。接收方据此记录对端新派发的请求、标记预填充完成和释放负载。发布是尽力而为，发送队列满时会丢弃新事件，输出块的持续增长只在本地跟踪。各副本独立清理过期记录。本地过期清理不会再发一次 `Free`。这条通道不承担前缀树恢复，缓存状态来自另一套 Worker 事件。因此两个副本可能对 A 的命中块数有相同记录，对 D1 的在途负载却有不同读数。

**讨论议题**　若 D1 只剩一个名额，R1、R2 可能同时把它分配给不同的请求。事后交换记录能让两边看到超额派发，却不能撤销已经发出的请求。要判断是否会超额，还需看派发前是否有统一的容量检查和扣减。

<span id="四十项能力放在一起看"></span>

## 五、十一项路由能力对照表 {#routing-summary}

下表按[第四章](#routing-capabilities)的顺序汇总三个固定版本的实现。“可选”表示需要另行配置或启用。

<script>
(() => {
  if (!/^#(?:dynamo-(?:router-architecture|routing-topologies|frontend-flow|worker-processes|pd-flow|gateway-epp)|routing-capabilities|pod-to-dp-rank|routing-summary)$/.test(location.hash)) return
  const target = document.getElementById(location.hash.slice(1))
  const article = target.closest('.article-content')
  const charts = [...article.querySelectorAll('.mermaid-canvas')]
  const observer = new MutationObserver(() => {
    if (!charts.every(chart => chart.querySelector('svg[viewBox]'))) return
    observer.disconnect()
    if (location.hash === '#' + target.id) target.scrollIntoView({behavior: 'instant'})
  })
  observer.observe(article, {childList: true, subtree: true})
  for (const event of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
    window.addEventListener(event, () => observer.disconnect(), {once: true, passive: true})
  }
})()
</script>

<style>
table:has(a[href$="#pod-to-dp-rank"]) {
  width: 100%;
  min-width: 0;
  table-layout: fixed;
}
table:has(a[href$="#pod-to-dp-rank"]) :is(th, td) {
  padding-inline: 0.4em;
  overflow-wrap: anywhere;
}
table:has(a[href$="#pod-to-dp-rank"]) :is(th, td):first-child {
  width: 6em;
  min-width: 0;
}
@media (max-width: 600px) {
  table:has(a[href$="#pod-to-dp-rank"]) :is(th, td) { padding-inline: 0.2em; }
  table:has(a[href$="#pod-to-dp-rank"]) :is(th, td):first-child { width: 3.1em; }
}
</style>

| 能力 | llm-d Router | MindIE Motor | NVIDIA Dynamo |
|---|---|---|---|
| 服务发现 | 监听池与 Pod，或读取文件清单 | 节点注册、实例组装或直接登记地址 | Worker 注册模型，Frontend 订阅 |
| [调度粒度](#pod-to-dp-rank) | 按端口或请求头区分 rank | 按端点调度，部分共享入口可指定 rank | KV 路由选 Worker 和全局 rank |
| 故障处理 | Ready，可选轮询、响应与停滞过滤 | 心跳隔离、实例熔断和恢复探测 | 本地临时抑制，可选请求迁移 |
| 准入队列 | 按优先级和身份排队 | 令牌桶预留、调度软门槛 | 可选队列、过载过滤与拒绝 |
| 状态感知 | 抓取指标，近似或事件前缀索引 | KV Conductor 分层命中与负载 | 按 rank 关联缓存与在途负载 |
| 在途账本 | 派发加账，分阶段释放 | 共享内存增减与按尝试回收 | 按阶段释放，支持过期清理 |
| 扩展边界 | 请求、调度、流控策略及编排步骤 | 外部策略排序，宿主提交 | 请求分类与 Worker 选择工厂 |
| 分离编排 | D 侧编排或 Coordinator 分阶段选点 | Handoff 先 P，Trigger 由 D 回调 | 发现 P 服务后激活独立路由 |
| 决策追踪 | 过滤数量、前五分数与目标 | 建议值、提交值和重选记录 | 可选逐阶段候选成本行 |
| 横向扩展 | 选主、优先级热备或多活 | 同域多进程，跨节点可主备 | 多 Frontend 独立接流量 |
| 状态同步 | Redis 或点对点同步副本状态 | 进程共享负载，成员按版本更新 | 可选请求事件同步，本地过期清理 |

[g15]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/releases/tag/v1.5.0
[g16]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/releases/tag/v1.6.0
[gissue]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/issues/2430
[protocol]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/tree/v1.5.0/docs/proposals/004-endpoint-picker-protocol
[issue5097]: https://github.com/llm-d/llm-d-router/issues/5097
[pr5098]: https://github.com/llm-d/llm-d-router/pull/5098
[dkvparams]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/handlers.py#L3991-L4002
[dguide]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/modular-components/router/router-guide.md#L10-L18
[dkube]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/kubernetes/kv-aware-routing/overview.md#L9-L31
[dstandrouter]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/cli/kv-aware-routing/standalone-router.md#L8-L20
[dstandgen]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/router/__main__.py#L84-L107
[dselect]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/modular-components/router/standalone-selection.md#L8-L22
[dvpin]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/pyproject.toml#L67-L72
[dasync]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/main.py#L819-L842
[dhandler]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/worker_factory.py#L2489-L2532
[dbind]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/worker_factory.py#L2666-L2674
[deppapi]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/reference/components/gateway-api-routing.mdx#L34-L40
[depptarget]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/deploy/inference-gateway/ext-proc/src/envoy_helpers.rs#L365-L388
[deppmodes]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/reference/components/gateway-api-routing.mdx#L12-L31
[ddirect]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/kubernetes/kv-aware-routing/gateway-api.mdx#L101-L124
[dvanilla]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/kubernetes/kv-aware-routing/vanilla-vllm-onramp.mdx#L47-L60
[deppembed]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/deploy/inference-gateway/ext-proc/src/epp_router.rs#L92-L117
[depprun]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/deploy/inference-gateway/ext-proc/src/runner.rs#L292-L346
[dexperimental]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/kubernetes/kv-aware-routing/vanilla-vllm-onramp.mdx#L9-L26
[dscope]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/kubernetes/kv-aware-routing/vanilla-vllm-onramp.mdx#L518-L526
[deppintro]: https://github.com/ai-dynamo/dynamo/pull/8783
[depp13]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/reference/general/releases/dynamo-v1-3-0.mdx#L211
[deppcomment]: https://github.com/ai-dynamo/dynamo/pull/8783#issuecomment-4444404514
[dgoagg]: https://github.com/ai-dynamo/dynamo/blob/v1.4.0/examples/backends/vllm/deploy/gaie/agg.yaml#L13-L36
[dgojson]: https://github.com/ai-dynamo/dynamo/blob/v1.4.0/deploy/inference-gateway/epp/pkg/plugins/dynamo_kv_scorer/plugin.go#L243-L318
[dgocgo]: https://github.com/ai-dynamo/dynamo/blob/v1.4.0/deploy/inference-gateway/epp/pkg/plugins/dynamo_kv_scorer/plugin.go#L546-L585
[dgoroute]: https://github.com/ai-dynamo/dynamo/blob/v1.4.0/lib/bindings/c/src/lib.rs#L1519-L1562
[dgodirect]: https://github.com/ai-dynamo/dynamo/blob/v1.4.0/lib/llm/src/kv_router/push_router.rs#L598-L652
[dgoscores]: https://github.com/ai-dynamo/dynamo/blob/v1.4.0/deploy/inference-gateway/epp/pkg/plugins/disagg/decode_scorer.go#L134-L199
[dgopicker]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/7c1f1994dbffb64036b0c22b8d6f7f9edb8d7c0c/pkg/epp/framework/plugins/scheduling/picker/maxscore/picker.go#L86-L115
[dgodest]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/7c1f1994dbffb64036b0c22b8d6f7f9edb8d7c0c/pkg/epp/requestcontrol/director.go#L320-L337
[deppbody]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/deploy/inference-gateway/ext-proc/src/server.rs#L583-L610
[depproute]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/deploy/inference-gateway/ext-proc/src/epp.rs#L661-L702
[deppresolve]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/deploy/inference-gateway/ext-proc/src/epp.rs#L1722-L1748
[deppreply]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/deploy/inference-gateway/ext-proc/src/server.rs#L636-L649
[dprgo]: https://github.com/ai-dynamo/dynamo/pull/11355
[drelgo]: https://github.com/ai-dynamo/dynamo/releases/tag/v1.5.0
[dmigrate]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/kubernetes/kv-aware-routing/gateway-api.mdx#L56-L66
[dadmission]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/deploy/operator/internal/webhook/validation/shared_helpers.go#L206-L233
[vuniopt]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/config/parallel.py#L1098-L1099
[vclient]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/v1/engine/async_llm.py#L188-L201
[vlaunch]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/v1/engine/core_client.py#L675-L707
[vproc]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/v1/engine/utils.py#L282-L320
[vipc]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/v1/engine/utils.py#L1144-L1161
[vcore]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/v1/engine/core.py#L150-L185
[vuni]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/v1/executor/uniproc_executor.py#L50-L109
[vgpu]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/platforms/cuda.py#L330-L331
[vexec]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/v1/executor/abstract.py#L80-L87
[vmp]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/v1/executor/multiproc_executor.py#L205-L227
[vmpproc]: https://github.com/vllm-project/vllm/blob/v0.33.0/vllm/v1/executor/multiproc_executor.py#L845-L856
[dchat]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/llm/src/http/service/openai.rs#L5033-L5048
[dagg]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/examples/backends/vllm/launch/agg_router.sh#L21-L46
[dmode]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/reference/components/frontend-configuration.mdx#L126-L132
[dflow]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/concepts/system-architecture/architecture.md#L10-L31
[ddisagg]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/examples/backends/vllm/launch/disagg_router.sh#L22-L63
[dhandoff]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/handlers.py#L4686-L4698
[ddecode]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/llm/src/kv_router/prefill_router/mod.rs#L743-L768
[ddesign]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/modular-components/router/router-design.md
[dtune]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/modular-components/router/configuration-and-tuning.md
[dinstall]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/cli/installation/install-dynamo.mdx
[lroot]: https://github.com/llm-d/llm-d-router/tree/2565ed77cda2eb6450daf48533b14cb55e6f50a5
[mroot]: https://github.com/Ascend/MindIE-Motor/tree/268d39b0f448f6e6673e7570b224636e49493278
[droot]: https://github.com/ai-dynamo/dynamo/tree/v1.7.1
[hroot]: https://gitcode.com/openFuyao/hermes-router/tree/2323c976b326677e552d7cc290316cf30fd51997
[grunner]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/cmd/epp/runner/runner.go
[larch]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/architecture.md
[lops]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/operations.md
[lcoord]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/coordinator_architecture.md
[ltele]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/telemetry.md
[ldisc]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/discovery.md
[ldpbuild]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/datastore/datastore.go#L409-L435
[ldphead]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go#L1158-L1174
[ldpmetrics]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/datalayer/extractor/metrics/extractor.go#L145-L164
[ldpkv]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/datalayer/source/kvevents/source.go#L236-L267
[mdpgroup]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/controller/core/instance_assembler.py#L1109-L1154
[mdpeps]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/common/resources/instance.py#L810-L845
[mdpsend]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/router/strategies/base.py#L370-L380
[mdpfold]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/scheduler/policy/kv_cache_affinity.py#L675-L726
[mdpsgl]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/router/strategies/unified_pd.py#L2749-L2791
[mdpepd]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/router/strategies/base.py#L886-L916
[mdpepdhead]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/router/strategies/unified_pd.py#L2820-L2826
[mdpepdfield]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/router/epd/rank.py#L17-L39
[ddpkey]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/kv-router/src/protocols.rs#L456-L463
[ddpscore]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/kv-router/src/scheduling/selector/mod.rs#L334-L395
[ddpadvert]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/handlers.py#L1210-L1214
[ddprange]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/dp_topology.py#L17-L35
[ddpsend]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/llm/src/kv_router/routing_host/kv.rs#L521-L533
[ddplocal]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/handlers.py#L2573-L2586
[ddpengine]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/handlers.py#L3539-L3548
[ddpread]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/handlers.py#L4148-L4155
[ddpnew]: https://github.com/ai-dynamo/dynamo/blob/f8811ac92ebd96b4d209fe4323962221ddec1f25/lib/router/host/src/routing_host/kv.rs#L623-L638
[ddpnewhandler]: https://github.com/ai-dynamo/dynamo/blob/f8811ac92ebd96b4d209fe4323962221ddec1f25/components/src/dynamo/vllm/handlers.py#L2357-L2370
[mdpdoc]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/docs/zh/user_guide/deployment/third_party_engine_integration.md#L282-L284
[ldplimit]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/datastore/datastore.go#L615-L636
[mdpepdscope]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/docs/zh/user_guide/features/inference_scheduling/EPD_disaggregation.md#L51-L58
[mdpbest]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/scheduler/policy/kv_cache_affinity.py#L512-L543
[lroles]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/scheduling/filter/bylabel/README.md#L40-L114
[lfilelist]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/datalayer/discovery/file/README.md#L38-L73
[lfilereload]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/datalayer/discovery/file/plugin.go#L219-L272
[lfileapply]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/datalayer/discovery/file/plugin.go#L279-L350
[lrollback]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/approximateprefix/plugin.go#L771-L829
[mreg]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/node_manager/core/register_manager.py#L419-L457
[mrole]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/common/resources/instance.py#L54-L68
[massemble]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/controller/core/instance_assembler.py#L345-L453
[mevent]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/controller/core/event_pusher.py#L176-L313
[mdelta]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/scheduler/runtime/scheduler_client.py#L2586-L2620
[mbuild]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/controller/core/instance_assembler.py#L1168-L1244
[mchoose]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/docs/zh/developer_guide/components/coordinator.md#L106-L131
[mcommit]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/scheduler/runtime/scheduler_client.py#L2054-L2076
[mlog]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/scheduler/runtime/scheduler_client.py#L2097-L2125
[mwork]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/common/resources/endpoint.py#L23-L37
[drole]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/worker_factory.py#L2607-L2635
[drangebuild]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/main.py#L941-L959
[dregister]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/components/src/dynamo/vllm/main.py#L1052-L1069
[dwatch]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/llm/src/discovery/watcher.rs#L1145-L1171
[dconfigs]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/llm/src/discovery/runtime_configs.rs#L30-L101
[denum]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/kv-router/src/scheduling/filter.rs#L375-L404
[dinhibit]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/concepts/system-architecture/architecture.md#L46-L48
[dqueue]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/modular-components/router/configuration-and-tuning.md#L321-L361
[dtraces]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/reference/observability/request-traces.mdx#L110-L129
[dendpoint]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/concepts/system-architecture/architecture.md#L35-L61
[lrank]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/data-parallel-ranks.md
[lplugins]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/plugins-vs-builtins.md
[lrunner]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/cmd/epp/runner/runner.go
[lcoordreadme]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/README.coord.md
[lconfig]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/config/coordinator/coordinator.yaml
[lhandler]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/handlers/server.go
[lserver]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/server/runserver.go
[lds]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/datastore/datastore.go
[ldl]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/datalayer/runtime.go
[lpeer]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/statesync/peerstore.go
[ldirector]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go
[lfc]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/flowcontrol/README.md
[lrhi]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/interface/requesthandling/plugins.go
[lsci]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/interface/scheduling/plugins.go
[lsched]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/scheduling/scheduler.go
[lprofile]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/scheduling/scheduler_profile.go
[ltop]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/scheduling/constants.go
[ldisagg]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/scheduling/profilehandler/disagg/disagg_profile_handler.go
[lhealth]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/scheduling/filter/endpointhealth/README.md
[lprobe]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/datalayer/source/health/README.md
[lapprox]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/approximateprefix/README.md
[lprecise]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/preciseprefixcache/README.md
[linflight]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/inflightload/README.md
[lredis]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/datalayer/cross_plugin/redis/README.md
[lp2p]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/datalayer/cross_plugin/p2p/README.md
[lpipe]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/pipeline/pipeline.go
[lstep]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/pipeline/step.go
[lctx]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/pipeline/context.go
[lcd]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/conditional_decode.go
[lencode]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/encode.go
[mcoord]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/docs/zh/developer_guide/components/coordinator.md
[mstand]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/docs/zh/user_guide/deployment/standalone.md
[mhint]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/docs/zh/user_guide/features/inference_scheduling/agent_hint.md
[mkv]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/docs/zh/user_guide/features/inference_scheduling/kvcache_affinity.md
[mpolicy]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/docs/zh/user_guide/features/inference_scheduling/scheduler_policy_plugin.md
[mepd]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/docs/zh/user_guide/features/inference_scheduling/EPD_disaggregation.md
[mcb]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/domain/circuit_breaker.py
[mrate]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/middleware/rate_limiter.py
[msc]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/scheduler/runtime/scheduler_client.py
[mbase]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/router/strategies/base.py
[munified]: https://github.com/Ascend/MindIE-Motor/blob/268d39b0f448f6e6673e7570b224636e49493278/motor/coordinator/router/strategies/unified_pd.py
[hmod]: https://gitcode.com/openFuyao/hermes-router/blob/2323c976b326677e552d7cc290316cf30fd51997/go.mod
[hmain]: https://gitcode.com/openFuyao/hermes-router/blob/2323c976b326677e552d7cc290316cf30fd51997/cmd/epp/main.go
[dplugins]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/kv-router/src/plugins.rs
[dguard]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/llm/src/kv_router/routing_host/request_guard.rs
[drouter]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/lib/llm/src/kv_router.rs
[dmigration]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/kubernetes/fault-tolerance/request-migration.md
[dreject]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/kubernetes/fault-tolerance/request-rejection.md
[dfront]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/reference/components/frontend-configuration.mdx
[depd]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/use-cases/multimodal-serving/encoder-disaggregation.md
[dfilter]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/modular-components/router/worker-filtering.md
[dpd]: https://github.com/ai-dynamo/dynamo/blob/v1.7.1/docs/fern/pages/developer-guide/knowledge-base/modular-components/router/disaggregated-serving.md
[lmetrics]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/datalayer/source/metrics/README.md
[gread]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.6.0/README.md
[bbr]: https://github.com/llm-d/llm-d-inference-payload-processor
[ganswer]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/issues/2430#issuecomment-4074880005
[r870]: https://github.com/llm-d/llm-d-router/pull/870
[r1026]: https://github.com/llm-d/llm-d-router/pull/1026
[r1135]: https://github.com/llm-d/llm-d-router/pull/1135
[r1504]: https://github.com/llm-d/llm-d-router/pull/1504
[r1727]: https://github.com/llm-d/llm-d-router/pull/1727
[r1872]: https://github.com/llm-d/llm-d-router/pull/1872
[r2134]: https://github.com/llm-d/llm-d-router/pull/2134
[r2259]: https://github.com/llm-d/llm-d-router/pull/2259
[r2359]: https://github.com/llm-d/llm-d-router/pull/2359
[r2837]: https://github.com/llm-d/llm-d-router/pull/2837
[r3670]: https://github.com/llm-d/llm-d-router/pull/3670
[r4077]: https://github.com/llm-d/llm-d-router/pull/4077
[r4352]: https://github.com/llm-d/llm-d-router/pull/4352
[r4732]: https://github.com/llm-d/llm-d-router/pull/4732
[gexec]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/plugin_executor.go#L28-L61
[gconst]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/director.go#L50-L55
[gcontinue]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/director.go#L168-L194
[gtest]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/plugin_executor_test.go#L97-L116
[lphases]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go#L449-L480
[lloop]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go#L1483-L1537
[ltpick]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/plugin_executor.go#L82-L91
[lta]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/interface/requesthandling/plugins.go#L140-L144
[ltdef]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go#L76-L80
[ltok]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/tokenizer/tokenizer.go#L488-L496
[ltoktest]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/tokenizer/tokenizer_test.go#L81-L101
[lhttp]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/tokenizer/vllm_http.go#L346-L388
[lrender]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/tokenizer/README.md#L164-L168
[lbursttime]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/burstprefix/plugin.go#L46-L89
[lwindow]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/burstprefix/types.go#L34-L72
[ldetach]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/plugin_executor.go#L97-L157
[ltpicktest]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/plugin_executor_test.go#L985-L1014
[lchaintest]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/producer_errors_test.go#L99-L166
[lhttptest]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/requesthandling/dataproducer/tokenizer/vllm_http_test.go#L70-L120
[hprefixquery]: https://gitcode.com/openFuyao/hermes-router/blob/2323c976b326677e552d7cc290316cf30fd51997/pkg/epp/framework/plugins/requestcontrol/dataproducer/prefixcache/plugin.go#L264-L287
[gcost]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/issues/2430#issuecomment-4078500582
[lsidedoc]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/disaggregation.md#L251-L260
[lsidedispatch]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/sidecar/proxy/dispatch.go#L93-L252
[lsideec]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/sidecar/proxy/connector_ec_nixl.go#L108-L166
[lsidekv]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/sidecar/proxy/connector_nixlv2.go#L94-L116
[capi]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/README.coord.md#L38-L53
[cpath]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/docs/coordinator_architecture.md#L89-L140
[lenvoycoord]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/test/e2e/artifacts/environments/dev/coordinator-e2e-infra/envoy.yaml#L102-L155
[lcentry]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/server/handlers.go#L218-L270
[lcprefill]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/prefill.go#L90-L160
[lcdecode]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/decode.go#L148-L173
[lcoptional]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/config/coordinator/coordinator.yaml#L542-L556
[lcgate]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/framework/plugins/scheduling/profilehandler/disagg/prefix_based_pd_decider.go#L196-L223
[lcdefault]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/epp/requestcontrol/director.go#L1176-L1187
[lcprobe]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/conditional_decode.go#L76-L176
[lcdedup]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/encode.go#L514-L575
[gengine]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/issues/2430#issuecomment-4078470273
[gdocs]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/issues/2430#issuecomment-4140850733
