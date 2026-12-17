---
title: "hermes-proxy 与 hermes-router 的 EPD 推理路由设计"
date: 2026-12-16
lastmod: 2026-12-17
draft: false
tags: ["Drafts", "Hermes Router", "GIE", "Istio", "EPD", "vLLM"]
categories: ["Design Drafts"]
summary: "一条带图的 Chat 请求进入 hermes-proxy，经过一次 Render，拆成以 Token IDs 为输入的 Encode、Prefill 和 Decode 请求。hermes-router 复用 GIE v1.5.0，在每个阶段独立选择 Worker。"
description: "以 EPD 为例，设计 Rust 实现的 hermes-proxy、按模型选择的 Render 与网关配置、阶段编排和流式响应，以及基于 GIE v1.5.0 的 Go EPP。"
---

用户发送一张图片和一句“图里有几只猫？”，希望边生成边看到答案。客户端只发出一次 `POST /v1/chat/completions`。在多模态推理集群里，图片可能由一台机器编码，图文序列由另一台机器预填充，最后由第三台机器生成回答。这就是 Encode、Prefill、Decode 分离的 EPD 模式。

这条请求有两件事情需要协调。其一，同一张图在 Token 序列里占了哪些位置，编码结果要交给谁？其二，当预填充结束时，哪台 Decode 实例最适合接着执行？前者需要在请求的整个生命周期里保存上下文，后者需要在每次派发前查看集群的最新状态。

在[上一篇对 llm-d Router 的调研](/drafts/gie-to-llm-d-router/#coordinator)中，Coordinator 把一次推理拆成了多次可独立调度的请求。本文把这个思路用到 Hermes，计划在现有仓库中用 Rust 新增 **hermes-proxy（Coordinator）**，由它接入不同协议、执行一次 Render、串联 EPD，并将结果还原为客户端所用的协议。**hermes-router（Endpoint Picker，EPP）** 保留 Go 实现，继续使用 Gateway API Inference Extension（GIE）v1.5.0，每次只为当前阶段选择一个真实的 Worker。两者通过 Istio Gateway 配合完成一次推理。

> **初版设计稿** · 调度框架固定使用 [GIE v1.5.0][gie]，内部请求采用 [vLLM `c1ce83e9` 的 Generate 协议][vgenerate]。Hermes 插件按 EPD 的数据和调用顺序重新设计，接口、依赖和配置无需兼容原有插件。下文描述目标架构，示例中的 Token 数量和负载均为构造数据。

## 1. 一条多模态请求怎样完成推理 {#architecture}

### 1.1 请求在哪一步变成 Token IDs {#render}

以开篇的请求 A 为例。用户指定模型 `qwen`，希望最多生成 256 个 token，开启流式输出。hermes-proxy 将原始 Chat 请求交给模型对应的 Render 服务。Render 应用对话模板、处理图片并完成分词，得到一份 `GenerateRequest`。假设这段输入共有 4,096 个 token，其中 576 个位置留给图片。

**从这一步开始，E、P、D 的 HTTP 入口统一为 `POST /inference/v1/generate`。** 三次请求都以 `token_ids` 为输入。E 只关心这张图，P 和 D 需要完整的图文序列。三者使用同一份渲染结果派生各自的请求体。

| 步骤 | 请求发往哪里 | 输入 | 交给下一步的结果 |
| --- | --- | --- | --- |
| Render | Render 服务的 `/v1/chat/completions/render` | 消息、图片、采样参数 | 完整 Token IDs、图片位置与特征、采样及解析上下文 |
| Encode（E） | 网关选出的 E2 | 图片对应的局部 Token 序列和预处理数据 | 访问编码结果所需的 EC 传输参数 |
| Prefill（P） | 网关选出的 P3 | 4,096 个输入 token、图片位置和 EC 参数 | 访问预填充结果所需的 KV 传输参数 |
| Decode（D） | 网关选出的 D4 | 同一份 4,096 个输入 token、KV 参数和原始生成预算 | Generate 响应流 |
| 返回 Chat 响应 | 客户端原连接 | D 返回的增量和 A 的协议上下文 | Chat SSE 事件、结束原因及按需返回的用量 |

这里的 EC 指 Encoder Cache，保存图像编码结果。KV Cache 保存预填充产生的注意力键值。hermes-proxy 在阶段之间传递访问这些数据所需的描述信息。实际张量通过引擎的传输后端交接。

[llm-d Router 在 `2565ed77` 的 Encode][lencode] 和 [Prefill][lprefill] 已经可以构造 Token 输入，[Decode 仍沿用客户端的原始路径][ldecode]。Hermes 在这里多走一步，将 D 的入口也统一到 Generate。因此，**如何将 Generate 的输出还原成原来的响应协议**也成为代理的职责。

### 1.2 部署视图 {#deployment}

两个组件从同一仓库分别构建，各自部署为 Deployment 和 Service。hermes-proxy 持有外部请求和输出流，按在途连接、输入大小及流量扩容。hermes-router 处理网关发来的选点调用，按阶段调度负载扩容。Render 服务可以独立扩容。

{{< mermaid >}}
flowchart TB
    U["客户端"] -->|原始请求| IN
    subgraph GW["Istio Gateway"]
        IN["外部入口 · HTTPRoute → Service"]
        ST["内部入口 · HTTPRoute → InferencePool"]
    end
    IN --> H["hermes-proxy<br/>Rust · 请求编排与协议转换"]
    H <-->|Render| R["模型对应的 Render 服务"]
    H -->|E、P、D 都调用 Generate| ST
    ST <-->|gRPC ext_proc| S["hermes-router<br/>Go · GIE v1.5.0 EPP"]
    ST -->|转发给本次选中的实例| W
    S -.->|发现候选、采集指标| W
    subgraph W["同一模型的 Worker"]
        direction LR
        E["Encode"] -.->|EC| P["Prefill"]
        P -.->|KV| D["Decode"]
    end
    classDef proxy fill:#daf1e7,stroke:#32876b,color:#16382c
    classDef epp fill:#deecff,stroke:#4072ad,color:#163450
    class H proxy
    class S epp
{{< /mermaid >}}

图中两个入口属于同一个网关。外部请求命中普通 Service，直接交给代理。代理访问 Render 服务使用独立的内部地址。只有发往 `InferencePool` 的阶段请求才需要 [Istio 的推理 `ext_proc` 处理][istio]。网关获得目标地址后直接把该次 Generate 请求发往 Worker。

首条路径假设同一模型池的 E、P、D 使用兼容的模型版本和传输协议，P 能取得任一 E 的编码结果，D 能拉取任一 P 的 KV。模型池只纳入提供 Generate 服务的 Worker。若后端在 P 开始前就需要确定 D 的地址，执行顺序也必须随之改变。

### 1.3 三次选点分别发生在什么时候 {#request-path}

{{< mermaid >}}
sequenceDiagram
    participant C as 客户端
    participant G as Istio Gateway
    participant H as hermes-proxy
    participant R as Render 服务
    participant S as hermes-router
    participant W as EPD Workers
    C->>G: Chat 请求 A，stream=true
    G->>H: 外部路由 → Service
    H->>R: Chat Render
    R-->>H: GenerateRequest
    H->>G: Generate · encode
    G->>S: ext_proc · A-E
    S-->>G: E2
    G->>W: E2 编码图片
    W-->>G: EC 参数
    G-->>H: EC 参数
    H->>G: Generate · prefill
    G->>S: ext_proc · A-P
    S-->>G: P3
    G->>W: P3 读取 EC 并预填充
    W-->>G: KV 参数
    G-->>H: KV 参数
    H->>G: Generate · decode
    G->>S: ext_proc · A-D
    S-->>G: D4
    G->>W: D4 拉取 KV，开始解码
    loop 生成期间
        W-->>G: Generate 增量
        G-->>H: Generate 增量
        H-->>G: Chat SSE
        G-->>C: Chat SSE
    end
{{< /mermaid >}}

A 经过一次外部路由和三次内部路由，触发三次独立的 EPP 选点。图中一次 `ext_proc` 代表一个阶段的处理流，包含头部和请求体等多条消息。D4 在 P3 返回有效的 KV 参数之后才确定，P3 执行期间 D 的负载变化有机会反映在这次选择中。

纯文本请求仍经过 Render，随后跳过 E。若一条输入有两张需要分别编码的图片，代理可以并发发出 A-E0 和 A-E1，按图片原始位置收齐两份结果，再发一次 P 和一次 D。此时有四次选点，P 只能使用两张图片都已就绪的输入。

## 2. 网关路由与内部协议 {#gateway}

### 2.1 为什么第一次经过 Istio 不需要 EPP

在同一 Gateway 上设置两个 Listener，通过 [`parentRefs.sectionName`][section] 绑定两条 HTTPRoute。**是否需要推理选点取决于路由的后端类型。** 外部入口的后端是 `hermes-proxy` Service，内部入口的后端是 `InferencePool`。即使客户端直接调用 Generate，也先由代理接收。

下面假设两个 Listener 分别命名为 `external` 和 `stages`，前者专供 Hermes 对外服务，后者监听集群内部的 8081 端口。Gateway、路由和后端位于同一命名空间。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: hermes-inference
spec:
  parentRefs:
    - name: inference-gateway
      sectionName: external
  rules:
    - matches:
        - path: {type: PathPrefix, value: /}
      backendRefs:
        - {group: "", kind: Service, name: hermes-proxy, port: 8080}
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: hermes-stages
spec:
  parentRefs:
    - name: inference-gateway
      sectionName: stages
  rules:
    - matches:
        - method: POST
          path: {type: Exact, value: /inference/v1/generate}
      backendRefs:
        - group: inference.networking.k8s.io
          kind: InferencePool
          name: qwen
```

同一条内部路由承载 E、P、D。加入 Encode 只需代理派发 `x-hermes-profile: encode`，EPP 配置同名 Profile。只要新阶段仍使用同一池和 Generate 入口，HTTPRoute 无需增加匹配规则。第一跳没有推理 EPP 调用，网关原有的鉴权、限流等策略仍然可以执行。若另行全局安装了 `ext_proc`，需要检查其匹配范围。

**阶段入口只允许 hermes-proxy 访问。** Listener 名称本身没有访问控制效果。对外仅暴露外部端口，内部入口按代理的工作负载身份授权。将 [`endpointPickerRef.failureMode`][failure] 显式设为 `FailClose`，避免 EPP 故障时将阶段请求发给错误角色。在这套部署中，代理和网关都关闭对阶段 POST 的自动重试，避免重复执行同一次推理。

### 2.2 请求头与请求体如何分工 {#wire}

| 字段 | 生成与消费方 | 请求 A 的取值或约束 |
| --- | --- | --- |
| `x-hermes-request-id` | 代理生成，所有组件用来关联日志 | A，贯穿 Render 与 EPD |
| `x-request-id` | 每次调用独立生成，EPP 据此记账 | A-E、A-P、A-D 分别代表独立 ID |
| `x-hermes-profile` | 代理写入，EPP 选择同名调度策略 | `encode`、`prefill` 或 `decode`，单值且必填 |
| 请求体 `request_id` | 代理与引擎按后端要求关联一次执行 | 区分输入和阶段，保留 Connector 返回的远端标识 |
| 请求体 `token_ids`、`features`、`sampling_params` | Render 产生，代理派生，Worker 消费 | 只把当前阶段所需内容放入请求体 |
| 请求体 `ec_transfer_params`、`kv_transfer_params` | 引擎和对应的 Connector 共同定义 | 由代理校验和交接，不能由外部调用方指定传输目标 |

外部入口清除保留头，代理根据受信配置重新构造内部请求。引擎参数既要检查顶层字段，也要检查采样参数中的扩展字段。网关可能改写 `x-request-id`，联调时以 EPP 实际收到的值核对阶段记账。客户端响应只保留外部协议允许的头和字段。

阶段调用必须带合法的 Generate 请求体。GIE v1.5.0 对[收到请求头即结束的无体请求][gempty]有随机选点分支，因此要在到达 EPP 之前拒绝空请求，健康检查使用独立管理端口。

## 3. hermes-proxy 的模块设计 {#proxy}

### 3.1 逻辑视图 {#proxy-logical}

**hermes-proxy 拟采用 Rust 实现。** 代理同时持有客户端长连接、图片编码任务和 Decode 响应流。这里选用 Tokio 调度异步 I/O，用 Rust 的所有权表达两件事。一条输入交给下一步时，连同它的 EC 或 KV 描述符一起移交。客户端连接结束时，与这条请求绑定的资源也应随之释放。

{{< mermaid >}}
flowchart TB
    C["hermes-proxy.yaml"] --> M["AppState<br/>查找模型计划，复用连接"]
    A["Axum Handler<br/>接收原始请求"] --> B["ProtocolAdapter<br/>识别协议和模型"]
    B --> R["RenderStep<br/>生成输入列表"]
    M -.->|ModelPlan| R
    R <-->|按需调用| T["Render 服务"]
    R --> Q{"含媒体？"}
    Q -->|有| E["EncodeStep<br/>并发编码"]
    Q -->|无| P["PrefillStep<br/>取得 KV 参数"]
    E --> P
    P --> D["DecodeStep<br/>按原参数生成"]
    D --> O["Output<br/>按原协议返回 JSON 或 SSE"]
    E & P & D --> G["GatewayClient<br/>调用 Generate"]
    M -.->|阶段入口和连接池| G
    G --> W["阶段网关"]
    classDef step fill:#e0f3eb,stroke:#39865b,color:#193b28
    class R,E,P,D step
{{< /mermaid >}}

参考 [llm-d 的 Pipeline Builder][lbuild]，步骤在启动时装配。Rust 进程从[代理配置](#proxy-config)为每个模型创建一份只读的 `ModelPlan`，其中包含 Render 和网关地址、EC 和 KV 适配器。协议适配器从请求中取得模型名，查到对应的计划。整条请求，包括所有输入和媒体，都使用这份计划。

在 `hermes-router` 仓库根目录新增 `proxy/`，用一个 Cargo 包生成 `hermes-proxy` 二进制。下表的 Rust 文件相对于 `proxy/src/`。Go 侧仍从现有入口构建 EPP，两者独立打包和发布。

| 文件或目录 | 主要对象 | 职责 |
| --- | --- | --- |
| `main.rs`、`config.rs` | `ProxyConfig`、`AppState`、`ModelPlan` | 反序列化 YAML，校验配置，为各模型装配计划和客户端 |
| `server.rs` | Axum Handler | 监听业务和管理端口，接收请求，返回响应，停机时排空在途请求 |
| `protocol/` | `ProtocolAdapter`、`Output` | 解析原始请求，按外部协议组装一次响应，合并多路输出 |
| `render.rs` | `Renderer` | 访问模型对应的 Render 服务，校验并归一化返回对象 |
| `pipeline/` | `Pipeline`、`RequestContext`、`Item` | 按阶段依赖推进每条输入，管理交接结果并传播取消信号 |
| `steps/` | `RenderStep`、`EncodeStep`、`PrefillStep`、`DecodeStep` | 执行各阶段，校验响应，推进成功的输入 |
| `connector/` | `EcConnector`、`KvConnector` | 构造阶段请求，解析传输描述符，检查交接条件 |
| `gateway.rs`、`wire.rs` | `GatewayClient`、`Stage`、`Generate` | 生成阶段头，序列化请求，调用内部网关，读取 JSON 或流式响应 |

代理与 EPP 通过网关交换阶段头和 Generate JSON。计划在仓库的 `testdata/epd/` 保存请求 A 的 E、P、D 头部、请求体及相应的交接响应。Rust 测试从 Render 结果派生请求，Go 测试用同一组样本验证 Parser、Profile 选择和请求重打包。这样，修改字段名、JSON 类型或阶段名时，两侧能用同一组用例核对变化。

### 3.2 接受不同格式的请求 {#ingress}

**用户可以按原来的方式调用 hermes-proxy，无需自己套模板、分词或指定 EPD 阶段。** 对外接入一种新的生成协议，需要能够将其输入变成 Generate 请求，也要能把结果转换回它的响应格式。协议适配器把这两项能力一起注册。

| 客户端入口 | RenderStep 的处理 | 输出适配 |
| --- | --- | --- |
| `/v1/chat/completions` | 调用 `/v1/chat/completions/render`，处理对话、图文、工具定义等，得到一个对象 | Chat Completion 或 Chat Completion Chunk |
| `/v1/completions` | 调用 `/v1/completions/render`，对单条或批量的 `prompt` 接收对象列表 | 按输入及 choice 顺序恢复 Completions，聚合用量 |
| `/v1/messages`、`/v1/responses` | 分别使用同名路径下的 `/render`，校验目标模型支持的特性 | 分别实现 Messages 事件和 Responses 事件适配，需要跨轮状态的能力单独声明 |
| `/inference/v1/generate` | 已有完整 `token_ids` 时在本地校验和归一化，跳过远程分词。若仍带待处理媒体，先补全预处理和占位布局 | 按调用者要求返回 Generate 格式 |
| 自定义生成 API | 注册对应的解析、渲染和输出适配器 | 保留自定义响应结构、结束标识和错误语义 |

[vLLM 的 Render 路由][vrender]定义了前四种外部协议的渲染入口和返回形状。`/render` 可以处理某种输入，只能说明有输入转换能力。比如 Responses 的多轮状态、工具调用事件以及 Messages 的事件顺序还需要各自的适配器。首轮联调从图文 Chat、Completions 和原生 Generate 开始。未注册的协议、无法还原的选项和不适用生成流程的请求，在派发 EPD 前明确报错。Embedding 等任务可以另行注册对应的执行流程。

### 3.3 Rust 类图与关键接口 {#proxy-class}

一次 Render 可以返回多条输入，每条输入又可以有多张图。以两条输入为例，第一条已经取得 KV 时，第二条可能仍在等图片编码。如果把 KV 放在请求共享的上下文里，后到的结果就可能覆盖先到的结果。为此，**同一请求的各条输入共享模型计划和取消信号，每条输入独占自己的 EC、KV 和阶段提示。**

{{< mermaid >}}
classDiagram
    direction TB
    class Handler {
        +handle(request)
    }
    class AppState {
        +resolve(model)
    }
    class ModelPlan {
        +render_url
        +gateway_url
    }
    class ProtocolAdapter["ProtocolAdapter · trait"] {
        +parse(request)
        +open_output(original)
    }
    class RequestContext {
        +root_id
        +cancel
    }
    class Pipeline {
        +execute(ctx, original)
        +run_item(ctx, item, out)
    }
    class Item~S~ {
        +index
        +input
        +state
    }
    class Output {
        +push(event)
        +finish()
    }
    class RenderStep {
        +run(ctx, original)
    }
    class EncodeStep {
        +run(ctx, rendered)
    }
    class PrefillStep {
        +run(ctx, encoded)
    }
    class DecodeStep {
        +run(ctx, prefilled, out)
    }
    class GatewayClient {
        +generate(ctx, call)
    }
    class EcConnector["EcConnector · trait"] {
        +build_encode()
        +parse_encode()
        +apply_to_prefill()
    }
    class KvConnector["KvConnector · trait"] {
        +build_prefill()
        +parse_prefill()
        +build_decode()
    }
    Handler --> AppState : 查模型
    AppState o-- ModelPlan
    Handler --> ProtocolAdapter
    ProtocolAdapter ..> Output : 创建
    Handler --> Pipeline
    Pipeline --> RequestContext
    RequestContext --> ModelPlan
    Pipeline ..> Item : 每条输入一份
    Pipeline *-- RenderStep
    Pipeline *-- EncodeStep
    Pipeline *-- PrefillStep
    Pipeline *-- DecodeStep
    RenderStep --> Renderer
    EncodeStep --> EcConnector
    PrefillStep --> EcConnector
    PrefillStep --> KvConnector
    DecodeStep --> KvConnector
    EncodeStep --> GatewayClient
    PrefillStep --> GatewayClient
    DecodeStep --> GatewayClient
    DecodeStep ..> Output : 发送事件
{{< /mermaid >}}

**为什么给每个 Step 不同的入参？** Encode 完成时，P 需要按媒体位置排好的 EC 描述符。Prefill 完成时，D 需要校验过的 KV 描述符。用 Rust 的类型参数表达每一步的前置条件，编译器就能检查调用顺序。下面节选拟议接口，省略 HTTP、错误类型和业务字段的完整定义。

```rust
struct RequestContext {
    root_id: String,
    plan: Arc<ModelPlan>,
    cancel: CancellationToken,
}

struct Item<S> {
    index: usize,
    input: Arc<Generate>,
    state: S,
}

struct Rendered;
struct Encoded { ec: Vec<EcHandle> }
struct Prefilled { kv: KvHandle, hints: StageHints }

impl Pipeline {
    async fn run_item(
        &self,
        ctx: &RequestContext,
        item: Item<Rendered>,
        out: OutputTx,
    ) -> Result<(), ProxyError> {
        let encoded: Item<Encoded> = self.encode.run(ctx, item).await?;
        let ready: Item<Prefilled> = self.prefill.run(ctx, encoded).await?;
        self.decode.run(ctx, ready, out).await
    }
}
```

`Pipeline::execute` 先执行一次 `RenderStep::run`，得到 `Vec<Item<Rendered>>`，再为每条输入执行 `run_item`。纯文本输入在 `EncodeStep::run` 内直接变成 EC 为空的 `Item<Encoded>`，不会发 E 请求。有图片时，Encode 按原始媒体下标收齐结果后才能构造 `Encoded`。Prefill 消费这些结果，只有检查通过的 KV 和允许向后传递的内部响应头才进入 `Prefilled`。缺少任一编码结果或必需的 KV 描述符时，当前步骤返回错误，后续调用不会执行。

`Item.input` 指向只读的完整 Generate 输入。E、P、D 各自构造请求，避免 P 的短生成参数影响 D。对于已经验证、只需原样转发的扩展字段，可用 [`serde_json::value::RawValue`][rraw] 保存 JSON 片段，启用 `raw_value` 特性。需要改写的采样参数、传输目标和媒体布局必须显式解析。

**Connector 负责构造和解析数据，Step 通过客户端发起调用。** 下面两个 trait 的实现可以在启动时按模型选定。它们只借用输入，返回构造好的请求或校验过的结果，便于把后端字段变化限制在各自的实现里。

```rust
trait EcConnector: Send + Sync {
    fn build_encode(&self, input: &Generate, media: usize)
        -> Result<Generate, ProxyError>;
    fn parse_encode(&self, reply: &StageReply)
        -> Result<EcHandle, ProxyError>;
    fn apply_to_prefill(&self, req: &mut Generate, ec: &[EcHandle])
        -> Result<(), ProxyError>;
}

trait KvConnector: Send + Sync {
    fn build_prefill(&self, input: &Generate)
        -> Result<Generate, ProxyError>;
    fn parse_prefill(&self, reply: &StageReply)
        -> Result<KvHandle, ProxyError>;
    fn build_decode(&self, input: &Generate, kv: &KvHandle)
        -> Result<Generate, ProxyError>;
}
```

以 P 为例，`PrefillStep` 先调用 `build_prefill` 构造一份短生成请求，再调用 `apply_to_prefill` 写入 EC。它将请求和 `Stage::Prefill` 交给 `GatewayClient::generate`，检查响应状态码，再将成功响应交给 `parse_prefill`。E、P 读取完整 JSON。D 还要支持在收到响应头后逐个读取事件。Render 与网关分别复用 [reqwest 客户端的连接池][rclient]，阶段请求显式[关闭客户端重试][rretry]。

**一个外部请求只有一个输出端。** 各路 D 将带输入序号和 choice 下标的事件经 `OutputTx` 发到 [Tokio 有界通道][rchannel]。唯一的接收端与各路生产者并发工作，按原协议合并事件。流式场景下，Handler 等到接收端拿到首个可输出事件，再用 Axum 的 [`Body::from_stream`][rbody] 返回包含该事件的响应流。非流式场景在所有输入完成后生成一份 JSON。任一路失败时，由 `Pipeline` 通知同一请求下的其余工作取消。

### 3.4 如何从一次 Render 构造三次 Generate {#handoff}

以 A 为例，设 Render 返回的 `token_ids` 为 `T`，图片的占位区间为 `[18, 594)`。这 576 个位置已经包含在 4,096 个 token 中。`features.mm_hashes.image[0]` 标识图片，`features.mm_placeholders.image[0]` 描述位置，`kwargs_data.image[0]` 携带编码需要的预处理数据，`mm_metadata.image[0]` 保存模型需要的布局信息。各数组必须按相同的媒体下标对应。

本例按 [vLLM 的多模态交接约定][vmm]选择 `mm_payload="tensors"`，假设模型能产出所需的 `mm_metadata`，且 D 支持消费多模态远端 KV。三次调用的主要差别如下。

| Generate 字段 | A-E 发给 E2 | A-P 发给 P3 | A-D 发给 D4 |
| --- | --- | --- | --- |
| `model` | `qwen` | `qwen` | `qwen` |
| `token_ids` | 1 个起始 token 加 `T[18:594]` | 完整的 `T` | 完整的 `T` |
| 图片的 `offset / length` | `1 / 576` | `18 / 576` | `18 / 576` |
| `features` 的数据 | 本图的哈希、局部位置和 `kwargs_data` | 完整哈希、位置及 `mm_metadata` | 与 P 相同的布局和元数据 |
| `ec_transfer_params` | 依 EC 后端发起编码 | E2 交给 P 的读取参数 | 省略 |
| `kv_transfer_params` | 省略 | 请求生成可供 D 拉取的 KV | P3 返回的描述符，`do_remote_prefill=true` |
| `sampling_params.max_tokens` | 1 | 1 | 256 |
| `stream` | `false` | `false` | `true` |
| `output_mode` | `tokens` | `tokens` | 这个 Chat 示例用 `derender` |

**EncodeStep** 参考 [llm-d 的局部输入构造][lspan]，由模型适配器确定起始 token 和占位片段，重算局部偏移。示例中 E 看见 577 个 token。换用其他模型时需要校验其特殊 token 和占位布局，不能把任意图片切片都套成这一格式。每项编码结果关联原始输入下标、媒体下标及哈希，检查缺项、重复项和错位。任一必需项失败时取消其余调用。

能否在 E 执行后再选 P，取决于 EC 的传输方式。本例参考 [llm-d 按图片哈希汇集 EC 描述符的做法][lec]，要求 E 先返回可供 P 拉取的参数。在 [vLLM 的 Mooncake EC 推送示例][vecpush]中，E 请求已经包含消费者的 `consumer_zmq`。这种后端需要先选定并绑定 P，再向 E 派发，不能直接复用图中的顺序。共享存储若[只通过哈希查找缓存][lshared]，也需确认 P 的输入满足 [Generate 的元数据校验][vmetadata]，不能用空的传输参数代替有效的缓存描述符。

**PrefillStep** 使用完整的 `T`，让 P 通过 EC Connector 取得编码结果。示例采用 Pull 方式，P 请求设置 `do_remote_decode=true` 和 `do_remote_prefill=false`。参照 [vLLM-Ascend 的 P 请求构造][vbuild]，P 仅执行交接所需的短生成。对于 Generate，要在 `sampling_params` 内设置生成上限、相容的 `min_tokens` 和单个候选，并去除流选项。E、P 不应继承只在最终生成时使用的工具约束和停止条件。它们的输出不直接写回客户端。

**DecodeStep** 在 [P 返回交接参数后][vselect]启动，恢复原始的生成预算、采样、解析上下文和流式参数。D 通过 KV 获得已有的计算结果，本例不再给它发送图片张量或 EC 参数。如果远端 KV 没有覆盖所需的图片区间，只有元数据的 D 不能自行补做编码，这次请求失败。若某个模型的布局无法满足该模式，需预先选择兼容的传输方案。

这些规则由具体 Connector 实现。以 [Mooncake Pull][vkv] 为例，远端请求 ID、块信息、租约和 `last_token_id` 等扩展字段需保留，合法的零块结果按该实现解释。代理不能自行把 P 产出的 token 拼到 `T` 尾部或扣减 256 的预算。联调时要核对首个输出 token 和总生成长度，避免重复或漏掉首 token。需要先确定 D、再回调 P 的 [Layerwise 方案][vlayer]需要另外的编排顺序。

### 3.5 如何把 Generate 的结果还给用户 {#response}

**输入使用 Token IDs，输出由外部协议和 D 的能力共同决定。** [目标版本的 Generate][vmode] 将这两个选择分开。对前面的 Chat 请求，D 在 `/inference/v1/generate` 上读取 Token IDs，按 `output_mode="derender"` 生成解析后的 `message` 或 `delta`，代理负责组装 Chat 响应的外层字段。这样无需为每个流式事件额外调用一次远程反分词服务。

| 客户端需要的结果 | D 的输出 | Output 的工作 |
| --- | --- | --- |
| Chat JSON 或 SSE | `derender`，携带 Render 返回的 `parse_context` | 取 `message` 或 `delta`，保留角色、文本、工具调用、推理字段和结束原因，组装 Chat 格式 |
| Completions | `text` | 取 `text` 和相应的 logprobs，恢复输入顺序、choice 编号和用量 |
| 原生 Token IDs | `tokens` | 返回允许对外暴露的 Generate 字段，清除内部传输信息 |

例如同一个生成增量，在两个连接上的核心字段如下。为便于对照省略时间戳等字段。

```text
D → hermes-proxy
data: {"request_id":"A-D","output_mode":"derender","choices":[{"index":0,"delta":{"content":"两只"}}]}

hermes-proxy → 客户端
data: {"id":"chatcmpl-A","object":"chat.completion.chunk","model":"qwen","choices":[{"index":0,"delta":{"content":"两只"},"finish_reason":null}]}
```

`text` 和 `derender` 要求 D [加载 Tokenizer][vcheck]，并启用 `sampling_params.detokenize`。这一步用于输出解析，输入仍然是 Render 产出的 Token IDs。启用工具或推理解析时，Render 与 D 的模板、Tokenizer 和解析器版本必须一致。对于 `echo` 等不能只凭 `parse_context` 还原的选项，代理要在执行前选择有相应能力的输出适配器。

如果 D 只返回 Token IDs，可选用 [独立的 Derender 接口][vderender]。非流式 Chat 将 Generate 响应和原请求上下文送往 `/v1/chat/completions/derender`。流式时每个 Generate 事件对应一次 JSON 调用，按输入和 choice 分别维护 `stream_state`，首次传入 `prompt_token_ids`，处理末尾的结束原因和仅含用量的事件，再由代理写出 SSE。该接口对流式字符串 `stop` 有限制，不能等已经输出文本后再截断。

**版本边界。** [vLLM v0.23.0 已有 Generate 路由][v023route]，其 [请求结构][v023schema] 与本文依赖的 [新版 GenerateRequest][vprotocol] 有差异。仅凭路径存在无法确认 EC、KV 和 `output_mode` 能否配合使用。目标版本的普通 `vllm serve` 需[开启相应的 Scale-out 接口][venable]。部署时按镜像核对 Render、E、P、D 的能力，尤其是 [Generate 到引擎的传输参数透传][vforward]。vLLM-Ascend 示例用于说明 Pull 的交接语义，仍需在目标镜像上联调完整 EPD。

### 3.6 取消与响应提交 {#commit}

给请求 A 再加一张图。第一张已经编码完成，第二张仍在执行。这时如果代理收到取消信号，就要停止等待第二张图，并跳过 P 和 D。如果客户端在看到第一段回答后才断开，代理则需要停止读取 D 的响应流。这两种情况共用一个请求级取消信号。

{{< mermaid >}}
stateDiagram-v2
    [*] --> Render
    Render --> Encode : 有媒体
    Render --> Prefill : 纯文本
    Encode --> Prefill : 全部 EC 就绪
    Prefill --> Decode : KV 参数有效
    Decode --> Committed : 输出首部或数据
    Render --> Failed : 输入无效
    Encode --> Failed : 编码失败
    Prefill --> Failed : 交接失败
    Decode --> Failed : 提交前失败
    Committed --> Closed : 完成或中断
    Failed --> Closed : 返回一次错误
    Closed --> [*]
{{< /mermaid >}}

**取消信号要覆盖整个响应流。** Handler 为本次请求创建 [`CancellationToken` 和 `DropGuard`][rcancel]。构造流式响应时，将 Guard 移交给返回的 Body。这样 Handler 可以在交出响应头后返回，后续增量仍能继续写出。若代理观察到连接中断，Handler 或响应体被丢弃，Guard 触发取消。访问上游和等待写入输出通道的任务都要监听这个信号。

**客户端读取变慢时，代理随之放慢读取 D 的速度。** 通道写满后，发送方等待接收端取走事件，腾出空间后继续。这种背压只影响当前响应流，不会因为等待中的事件较多就丢弃内容或拒绝另一条请求。

写出状态码之前可以返回原协议的错误。提交响应头后，单个输入失败也不能再发送第二份 HTTP 响应。只在协议支持时发出流内错误，随后结束连接。仅在正常完成时发送协议规定的结束标记。对一次 Chat 流，收到多个内部结束标记也只输出一次 `[DONE]`。

关闭 HTTP 连接不能证明引擎已释放 EC 和 KV。已知失败时按 Connector 支持的方式中止任务，未被消费的缓存由引擎按租约回收。特别要覆盖 P 已经成功、D 尚未收到请求的窗口，此时不会有 D 发来的完成通知。

## 4. hermes-router 的 EPP 设计 {#router}

**hermes-proxy 准备输入，hermes-router 直接用这份输入选点。** 对同一次阶段调用，解析器、调度插件和记账插件共享同一份 Generate 数据。框架沿用 GIE v1.5.0 的 Director、Scheduler 和插件扩展点，Hermes 插件按各自需要的数据实现。

### 4.1 先让 EPP 读懂 Generate {#parser}

GIE v1.5.0 [默认装配 `openai-parser`][gdefault]。它[按路径后缀识别 API][gopenai]，无法识别的路径回落到 Completions，随后要求 `prompt` 非空。`/inference/v1/generate` 携带的是 `token_ids`。如果只新增三个调度 Profile，合法的 Generate 请求在运行 Profile 之前就会被拒绝。

用下面这份最小请求就能复现。这里省略了媒体和交接参数，只检查 Parser 能否识别 Token 输入。

```http
POST /inference/v1/generate HTTP/1.1
Content-Type: application/json
x-hermes-profile: prefill

{
  "model": "qwen",
  "token_ids": [1, 2, 3],
  "sampling_params": {"max_tokens": 1},
  "stream": false
}
```

将上述路径和请求体传给 v1.5.0 的 `OpenAIParser.ParseRequest`，返回 `invalid completions request: must have prompt field`。这一步只调用了本地 Parser，还没有访问网关或 Worker。

在 `EndpointPickerConfig` 中通过 [`parser.pluginRef`][gparser] 指定 `generate-parser`，实现 GIE 的 [`requesthandling.Parser`][gparseriface]。该插件要处理请求和响应两个方向。

1. **ParseRequest** 校验方法、路径、阶段、模型、非空的 `token_ids` 和 `sampling_params`。检查 Token ID 的取值范围、多模态数组的一致性和占位区间的边界。返回带 `Stream` 和 [`PayloadMap`][gpayload] 的 `LLMRequestBody`。
2. **ParseResponse** 从 Generate 的 JSON 或可完整解析的 SSE 事件提取 `usage`，交给 [StreamingServer 的指标处理][gusage]。没有用量时允许为空。客户端事件的重组和业务用量统计由代理完成，E、P 的短生成不能重复计费。

[Director 构造 `LLMRequest`][gdir] 时将解析结果放入 `request.Body`。Hermes 在 `pkg/epp/internal/generate` 中提供一组只读函数，让插件从 `request.Body.Payload` 访问经过校验的字段。解析一个阶段请求只需读一次 JSON，后续插件共享解析结果。

| 字段 | 解析与读取方式 | 用途 |
| --- | --- | --- |
| `model` | 在 `PayloadMap` 中保留字符串，Director 据此设置 `TargetModel` | 确定当前阶段的模型 |
| `token_ids` | Parser 解码成 `[]uint32`，`generate.TokenIDs(req)` 返回原切片，`generate.InputLength(req)` 取其长度 | 调度策略读取 Token 序列，生命周期插件登记输入长度 |
| `features` | `generate.Media(req)` 按占位位置返回媒体类型、下标、哈希和区间。纯文本输入返回空列表 | 识别图像及其在该阶段输入中的位置 |
| 其余字段 | 不参与调度的内容以 `json.RawMessage` 保留，包括媒体张量、传输描述符和后端扩展 | 保持转发给 Worker 的请求语义 |

以输入长度为例，下面两个函数只做类型检查和字段读取。Parser 已经拒绝了非法 Token 序列。如果内部数据格式不符合约定，函数显式返回错误，调用方不能把它记成一次长度为零的有效请求。

```go
func TokenIDs(req *scheduling.LLMRequest) ([]uint32, error) {
    if req == nil || req.Body == nil {
        return nil, errors.New("missing Generate request")
    }
    payload, ok := req.Body.Payload.(scheduling.PayloadMap)
    if !ok {
        return nil, errors.New("invalid Generate payload")
    }
    ids, ok := payload["token_ids"].([]uint32)
    if !ok || len(ids) == 0 {
        return nil, errors.New("missing or invalid token_ids")
    }
    return ids, nil
}

func InputLength(req *scheduling.LLMRequest) (int, error) {
    ids, err := TokenIDs(req)
    if err != nil {
        return 0, err
    }
    return len(ids), nil
}
```

Director 选点后会[重新序列化 `PayloadMap`][grepack]。因此 `features` 的解析结果要能按原始 JSON 结构写回，按位置排序只影响 `Media` 返回的视图，不能打乱原始媒体数组。调度得分和缓存命中结果也不能写入请求体。模型别名在 Render 前确定，三个阶段保持相同的模型和词表。

### 4.2 一次阶段请求在 Director 中的执行顺序 {#director}

以 A-P 为例，`generate-parser` 解析出 4,096 个 Token IDs。基础调度只需要阶段名、端点角色和等待队列长度。选中 P3 后，`request-lifecycle-tracker` 在 `PreRequest` 直接调用 `generate.InputLength(req)` 登记这次预填充的输入长度。

{{< mermaid >}}
sequenceDiagram
    participant E as StreamingServer
    participant D as Director
    participant P as GenerateParser
    participant T as 生命周期插件
    participant S as Scheduler
    E->>D: HandleRequest(A-P)
    D->>P: ParseRequest(body, headers)
    P-->>D: LLMRequestBody，包含 4096 个 Token IDs
    D->>D: 确定模型，构造 LLMRequest，Admit
    D->>D: Locate 候选并创建快照
    Note over D: PrepareData 和插件准入列表均为空
    D->>S: Schedule(候选快照)
    S-->>D: SchedulingResult(P3)
    D->>D: 设置 TargetPod 和 TargetEndpoint
    D->>T: PreRequest(P3)，登记 4096 个 token
    D-->>E: 重打包请求并返回目标
    Note over E,S: 网关向 P3 发送 Generate
    E->>D: HandleResponseHeader
    Note over D: 基础配置无响应头插件
    E->>P: ParseResponse
    P-->>E: 可用的 usage
    E->>D: HandleResponseBody(endOfStream)
    D->>T: ResponseBody，结算 A-P
{{< /mermaid >}}

**基础 EPD 配置没有 `PrepareDataPlugin`。** RenderStep 已经完成输入预处理。Director 仍会检查扩展点，[插件列表为空时立即返回][gskip]，随后进入调度。`request.Body.Payload` 中的 Token IDs 已可直接使用，GIE 的可选字段 [`LLMRequest.TokenizedPrompt`][gtoken] 可以保持为空。

**什么时候才需要 PrepareData？** 假设 P 阶段要按前缀缓存命中率选点。请求本身携带了 Token IDs 和图片哈希，只有各个 P 的缓存命中情况需要另查。此时才配置查询插件。它先检查 `x-hermes-profile`，仅为 `prefill` 请求查询候选 P，再把命中结果提供给 Scorer。查询插件通过 `Produces()` 声明命中结果，Scorer 通过 `Consumes()` 声明对该结果的依赖。读取请求本身的字段无需建立插件依赖。

数据准备先于 Profile 选择。配置了查询插件时，GIE 为[一次请求的全部准备插件设置 400 ms 预算][gbudget]，[超时会提前返回][gtimeout]，Director 记录错误后仍可能调度。前缀查询超时时，前缀评分对所有候选返回相同分数，仍由队列评分决定选点。查询插件应响应取消，超时后停止写入结果。请求格式、Token IDs 和媒体位置由 Parser 同步校验，校验失败直接拒绝当前调用。

### 4.3 三份 Scheduling Profile 如何选点 {#scheduler}

`x-hermes-profile` 的值决定本次运行哪份 Profile。同一模型的所有可用 Worker 进入候选快照。下面是请求 A 在三个时刻的示例，括号中为当次观察到的等待队列长度。

| 阶段头 | 运行的 Profile | 角色过滤后的全部候选 | 目标 |
| --- | --- | --- | --- |
| `encode` | `encode` | E1（3）、E2（1） | E2 |
| `prefill` | `prefill` | P1（5）、P2（8）、P3（3）、P4（6） | P3 |
| `decode` | `decode` | D1（4）、D2（2）、D3（7）、D4（1） | D4 |

{{< mermaid >}}
sequenceDiagram
    participant S as Scheduler
    participant H as HeaderProfileHandler
    participant P as prefill Profile
    participant F as RoleFilter
    participant Q as Scorer 和 Picker
    S->>S: 创建 CycleState
    S->>H: Pick(A-P, 空结果)
    H-->>S: prefill
    S->>P: Run(全部候选)
    P->>F: Filter(role=prefill)
    F-->>P: P1、P2、P3、P4
    P->>Q: 按等待队列评分，选最高分
    Q-->>P: P3
    P-->>S: ProfileRunResult(P3)
    S->>H: Pick(已有 prefill 结果)
    H-->>S: 空集合
    S->>H: ProcessResults()
    H-->>S: 主 Profile 为 prefill，目标 P3
{{< /mermaid >}}

[`Scheduler.Schedule`][gschedule] 会重复调用 `Pick`。`HeaderProfileHandler` 首次返回与阶段同名的 Profile，对应的 [`SchedulerProfile.Run`][grun] 依次调用 Filter、Scorer 和 Picker。第二次 `Pick` 看到该 Profile 已经执行就返回空集合。这里必须检查结果表中是否存在该键，执行失败时键对应的值可能为 `nil`。

`ProcessResults` 要求有且仅有一个成功的 Profile 和一个有效目标。空结果或目标角色不符时返回错误。Director [根据主 Profile 设置目标并执行 PreRequest][gtarget]。A-D 即使落到另一台 EPP，也独立选出 D4。A-P 的调度周期没有替 D4 预留负载。

### 4.4 插件如何分工 {#epp-modules}

| 模块 | 需要读取的数据 | 输出或行为 |
| --- | --- | --- |
| `generate-parser` | Generate 请求体、阶段头和响应事件 | 向 Director 返回可转发的 `LLMRequestBody`，从响应中提取用量 |
| `header-profile-handler` | `x-hermes-profile` 和当前调度周期的执行结果 | 通过 `Pick`、`ProcessResults` 运行一个 Profile 并返回一个真实目标 |
| `role-filter` | 本 Profile 的目标角色、候选 Pod 的角色标签 | 仅保留角色相符的可用实例 |
| `queue-scorer` | [每个候选实例的等待队列长度][gqueue] | 队列越短，得分越高 |
| `maximum-score-picker` | 实例得分 | 选出一个最高分实例，同分时随机选择 |
| `request-lifecycle-tracker` | 阶段 ID、真实目标、`generate.InputLength(req)` | 在 `PreRequest` 登记，在 `ResponseBody` 结束回调中幂等结算 |
| 可选的前缀缓存查询插件 | P 的 Token IDs、图片哈希与位置、缓存隔离标识、可查询的 P 端点 | 给出每个 P 的缓存命中情况，供前缀亲和评分使用 |

这里有三类数据，来源和生命周期各不相同。**请求字段**由 Parser 解析一次，所有插件只读。**端点指标**由数据层周期采集，调度时读取快照。**额外计算结果**由按需启用的插件提供，例如这条输入能在 P3 复用多少缓存。读取请求字段的 `generate` 包由各插件直接调用，无需注册。

[请求控制回调按接口注册][ghooks]，启用可选查询插件时，插件自身负责判断阶段。EPP 在[已选点但流异常结束时][gcleanup]也可能补发结束回调。`EndOfStream=true` 表示可以清理本次记账，最终是否成功由代理根据外部响应判定。

## 5. EPD 的基础配置 {#configuration}

### 5.1 hermes-proxy 需要配置什么 {#proxy-config}

从请求 A 看，代理收到 `model=qwen` 后，必须知道去哪执行 Render、把 Generate 发往哪个内部入口，以及怎样把 E 和 P 的结果交给下一阶段。**模型名、两个服务地址和两个 Connector 就能确定这条 EPD 链路。** Worker 列表、指标来源、过滤条件和评分权重都由 EPP 管理。

下面是拟议的最小 `hermes-proxy.yaml`。首版只需填写 `version` 和 `models`，[`server`](#proxy-limits) 可选。`version` 标识代理配置格式，独立于 GIE 的版本。部署时可通过 ConfigMap 将文件挂载到容器中，使用 `hermes-proxy --config /etc/hermes/proxy.yaml` 启动。

```yaml
version: v1alpha1
models:
  - name: qwen
    renderUrl: http://qwen-render.inference.svc:8000
    gatewayUrl: http://inference-gateway-istio.inference.svc:8081
    ecConnector: ec-pull
    kvConnector: mooncake-pull
```

| 每个模型的必填项 | 谁使用它 | 请求 A 中的行为 |
| --- | --- | --- |
| `name` | 协议适配器、模型查找表 | 按 `qwen` 精确匹配，Render 和 E、P、D 均使用该模型名 |
| `renderUrl` | RenderStep | Chat 追加 `/v1/chat/completions/render`，Completions 追加 `/v1/completions/render`。完整 Token 输入走本地校验 |
| `gatewayUrl` | GatewayClient | 固定访问 [第 2 节的内部 Listener](#gateway)，三次 POST 共用地址和 `/inference/v1/generate` |
| `ecConnector` | EncodeStep、PrefillStep | `ec-pull` 要求 E 先返回描述符，允许随后选出的 P 读取 EC |
| `kvConnector` | PrefillStep、DecodeStep | `mooncake-pull` 要求 P 先返回 KV 参数，D 再按这些参数拉取 |

两个 Connector 名称是**代理侧拟议的协议适配器**。Worker 上的传输后端、设备和租约由引擎配置。代理加载配置时可以检查适配器能否按 E → P → D 的顺序执行，实际能否取得缓存仍需联调。

**一个代理服务多个模型时**，为每个模型增加一项。可选的 `aliases` 默认为空，例如 `aliases: [qwen-vl]` 使客户端的 `qwen-vl` 在 Render 前解析成 `qwen`。响应适配器保留客户端所用的名称。未知模型在调用 Render 前返回模型不存在的错误。原生 Generate 同样先查模型，不能用请求体指定上游地址。

第 2 节的 HTTPRoute 只有一个 `qwen` 后端。若第二个模型使用另一个池，需要给它可区分的内部入口。例如让两个不同的 DNS 名解析到同一网关，再用 [HTTPRoute 的 `hostnames`][section] 绑定对应的 InferencePool，代理的 `gatewayUrl` 使用各自的主机名。只增加 `models` 条目而仍命中同一个无主机名限制的路由，两个模型都会进入原来的池。

#### 可选的服务配置 {#proxy-limits}

如果要调整监听地址或只开放部分协议，可以在同一份文件中增加 `server`。省略时使用下面的默认值。业务端口接收推理请求，管理端口提供存活、就绪和指标接口。

```yaml
server:
  listen: "0.0.0.0:8080"
  adminListen: "0.0.0.0:9090"
  protocols: [chat-completions, completions, generate]
```

**首版只配置服务入口和模型的执行方式。** 两张图可以并发编码，P 何时启动取决于两份 EC 何时就绪。代理暂不另设请求并发配额、输入数量和报文大小阈值，也不对整条请求或各阶段设置固定超时。网关、HTTP 库和引擎已有的行为仍需在部署时核对。

如果 D 长时间没有返回数据，代理会继续等待，直到收到结果、错误或取消信号。若各层都没有设置超时且连接一直存活，这条请求可能一直占用资源。首轮联调先观察实际等待时间、在途请求数和内存占用，再决定是否需要额外的控制策略。

#### 哪些约定由代码保证 {#proxy-constraints}

- **执行顺序。** 首版装配固定的 EPD 流程。无媒体时自动跳过 E，完整 Token 输入跳过远程 Render。新增需要预选下游的 Connector 时，应先提供相应的执行流程。
- **内部协议。** `Stage` 生成 `x-hermes-profile` 的三个值，与[下节的 Profile](#epp-config)逐一对应。代理重建保留头，固定 Generate 路径，关闭自动重定向和阶段 POST 重试。协议适配器按第 3 节选择 `output_mode`，图文 Render 采用 `mm_payload="tensors"`。
- **配置生效。** 启动时用 Serde [拒绝未知字段][rserde]，检查版本、非空模型列表、名称和别名唯一、地址合法、协议与 Connector 已注册。两个地址都要求带协议的服务根地址。部署时还要核对内部路由确实指向目标池，避免阶段请求绕回代理。首版通过滚动更新加载新配置，每条请求从头到尾持有同一个模型计划。

### 5.2 hermes-router 的 EndpointPickerConfig {#epp-config}

按 [GIE v1.5.0 的配置结构][gcfg] 注册插件，通过 `parser.pluginRef` 指定 Generate 解析器。基础配置只有 `encode`、`prefill` 和 `decode` 三份 Profile。Render 访问独立服务，三个 Profile 共用等待队列指标和选点策略。

```yaml
apiVersion: inference.networking.x-k8s.io/v1alpha1
kind: EndpointPickerConfig
plugins:
  - type: generate-parser
  - type: header-profile-handler
    parameters: {headerName: x-hermes-profile}
  - type: request-lifecycle-tracker
  - type: metrics-data-source
    parameters: {scheme: http, path: /metrics}
  - type: core-metrics-extractor
  - type: role-filter
    name: encode-filter
    parameters: {labelKey: openfuyao.com/pdRole, role: encode}
  - type: role-filter
    name: prefill-filter
    parameters: {labelKey: openfuyao.com/pdRole, role: prefill}
  - type: role-filter
    name: decode-filter
    parameters: {labelKey: openfuyao.com/pdRole, role: decode}
  - type: queue-scorer
  - type: maximum-score-picker

parser:
  pluginRef: generate-parser

dataLayer:
  sources:
    - pluginRef: metrics-data-source
      extractors:
        - pluginRef: core-metrics-extractor

schedulingProfiles:
  - name: encode
    plugins:
      - pluginRef: encode-filter
      - pluginRef: queue-scorer
        weight: 1.0
      - pluginRef: maximum-score-picker
  - name: prefill
    plugins:
      - pluginRef: prefill-filter
      - pluginRef: queue-scorer
        weight: 1.0
      - pluginRef: maximum-score-picker
  - name: decode
    plugins:
      - pluginRef: decode-filter
      - pluginRef: queue-scorer
        weight: 1.0
      - pluginRef: maximum-score-picker
```

角色标签由 `role-filter` 的 `labelKey` 指定，示例中三个角色分别为 `encode`、`prefill`、`decode`。`dataLayer` 周期采集指标，即使没有请求级的数据准备插件，队列评分也可以正常工作。以上 YAML 用于说明目标插件的装配关系，需要配套的 EPP 镜像。

## 6. 如何验证基础链路 {#validation}

先用模拟 Worker 验证 Render 和三次 Generate 之间的数据交接，再接入 Istio 和真实引擎。一次外部请求由同一个代理副本持有，EPP 各阶段可以命中不同副本。代理退出时需要先停止接收新请求并等待在途请求完成。首版不提供跨副本续传。

| 验收层次 | 需要验证的行为 |
| --- | --- |
| 代理配置 | 分别省略和显式填写默认的 `server`，应为 A 生成相同的计划。重复别名、未知字段、未注册的 Connector 均不能通过启动校验。未知模型不产生上游调用 |
| Rust 与 Go 的协议测试 | 用同一批阶段样本，核对 Rust 派发的阶段头、模型、请求体和 Go 解析再序列化后的字段语义，覆盖大整数、图片位置和内部头的清理 |
| 取消与背压 | 同时发送两条流式请求，暂停读取第一条，第二条应能继续输出。恢复读取后核对第一条事件无丢失、无重复。再断开第一条，检查其上游任务退出，第二条不受影响 |
| 协议适配单测 | 一次图文 Chat 只远程 Render 一次，原生完整 Token IDs 不重复分词。多输入和 `n > 1` 的索引、事件顺序及用量正确。未支持的能力在派发前报错 |
| 模拟 EPD Worker | 核对三个请求均为 Generate，E 有 577 个 token，P、D 的 4,096 个 ID 逐项相同。打乱两张图片的返回顺序，P 仍收到正确的 EC 参数。缺一项就不发 P |
| 插件输入与记账 | 基础配置不装配任何 `PrepareDataPlugin`。在 `TokenizedPrompt` 为空时，A-E、A-P、A-D 分别记 577、4,096、4,096 个输入 token。客户端只统计一次 4,096 个输入 token |
| GIE 插件联测 | 合法 Generate 无需 `prompt` 即可调度。分别注入未知阶段、负 Token ID、越界占位、缺模型和空目标。改变 D 的队列后，D 依新快照选点，P 从未预留 D |
| 可选前缀查询 | 开启后只有 A-P 触发查询。查询超时后仍按队列选择 P，输入长度和转发给 Worker 的请求体保持不变 |
| Istio 与模拟服务 | A 只触发三次推理选点，纯文本触发两次。阶段可落在不同 EPP 副本。伪造阶段头、内部空请求、EPP 故障都不能把流量送到错误角色 |
| 流式与非流式对照 | 与同版本直连结果比较首 token、结束原因、工具参数、停止字符串及用量。分别在 Render、E、P 和 D 流中取消，确认后续调用停止，响应只提交一次 |
| 真实引擎联调 | 验证 EC 命中、远端 KV 覆盖与首 token 一致性。在 P 成功后阻断 D，验证租约释放 |

另一个需要尽早测量的成本是多模态请求体。`mm_payload="tensors"` 会让图片的预处理数据经过 Render、代理、网关和 EPP。联调时测量各段实际报文大小以及代理、EPP 解析和重打包时的内存峰值，核对 HTTP 库、Envoy 缓冲区和两端 gRPC 消息限制。若某一层拒绝请求，要能定位到具体环节，不能截断后继续选点。若占用过高，可以评估[传递受控的张量引用][vfeatures]，由 E 获取数据。

按根请求 ID 记录各阶段耗时、候选数量、目标和错误原因，避免记录原始图片及 Token 序列。对照同一模型、输入分布和并发量，分别测量 Render 开销、E 并发等待、P 到 D 的交接、首 token 时延、每输出 token 耗时和吞吐。这样才能判断延后选点得到的收益能否覆盖多次网关调用的成本。

## 7. 可选能力：PDGroup {#groups}

现在给部署加一个约束。E2 的编码结果仍然能被所有 P 读取，但 P3 的 KV 只有 D3、D4 能拉取。如果 D1 恰好最空闲，按前面的基础配置就可能选到它。这时可以启用 PDGroup，让 EPP 在 P 阶段先选一个可用的通信范围，在 D 阶段沿用这个范围。

**PDGroup 默认关闭。** 不配置插件时，E、P、D 分别在全池符合条件的同角色实例中选点。Pod 上即使存在分组标签，也不会改变结果。启用后只改变 P、D 的候选范围，Render 和 Encode 保持原样。若 E 到 P 也有拓扑限制，必须独立保证 EC 可达，PDGroup 只表达 P 到 D 的约束。

### 7.1 一个插件如何完成组过滤和组评分

`pd-group-selector` 实现 GIE 的 [`scheduling.Filter`][gfilter] 和 `requestcontrol.ResponseHeader`，由 `prefill`、`decode` 两份 Profile 共用。P 阶段只确定允许通信的组并选出一个 P 实例，D 阶段重新获取候选后才确定 D 实例。**组只存在于一次 Filter 调用中，GIE 始终处理真实 Worker。**

{{< mermaid >}}
flowchart TB
    A["候选快照"] --> F{"本次调用"}
    F -->|encode| E["Encode 策略"]
    F -->|prefill| B["按标签聚合真实 P、D"]
    B --> G["GroupFilter<br/>检查成员和输入长度"]
    G -->|加权| S["GroupScorer<br/>比较角色负载"]
    S --> W["选出 g2<br/>返回真实成员"]
    G -->|随机| W
    F -->|decode| D["按 P 回传的 g2<br/>过滤当前快照"]
    W --> R["RoleFilter"]
    D --> R
    R --> Q["实例评分与选点"]
    classDef group fill:#deecff,stroke:#4072ad,color:#163450
    class B,G,S,W,D group
{{< /mermaid >}}

在 `pkg/epp/internal/pdgroup` 内实现 `BuildGroups`、`GroupFilter`、`GroupScorer` 与 `SelectGroup`。前两者建立成员表、剔除不满足硬约束的组，后两者在合格组中比较负载或随机选组。`pkg/epp/framework/plugins/scheduling/filter/pdgroupselector` 负责对接 GIE。组分只用于比较组，选出组后，实例 Scorer 继续对该组内的同角色成员评分。

### 7.2 在 EndpointPickerConfig 上怎么开启 {#group-config}

保留[第 5 节的基础配置](#epp-config)。以下片段展示需要追加到 `plugins` 的声明和需要更新的两份 Profile。按名称合并，`encode` 和其余插件保持原样。直接用整段 YAML 覆盖原有数组会丢失基础配置。

```yaml
plugins:
  - type: pd-group-selector
    parameters:
      pdGroupLabelName: openfuyao.com/pdGroupID
      pdLabelName: openfuyao.com/pdRole
      prefillValue: prefill
      decodeValue: decode
      selectionPolicy: weighted
      prefill: {weight: 0.6, aggregation: max}
      decode: {weight: 0.4, aggregation: mean}
      lengthBucket:
        enabled: true
        minLabelKey: openfuyao.com/minInputTokens
        maxLabelKey: openfuyao.com/maxInputTokens
        policy: strict

schedulingProfiles:
  - name: prefill
    plugins:
      - pluginRef: pd-group-selector
      - pluginRef: prefill-filter
      - pluginRef: queue-scorer
        weight: 1.0
      - pluginRef: maximum-score-picker
  - name: decode
    plugins:
      - pluginRef: pd-group-selector
      - pluginRef: decode-filter
      - pluginRef: queue-scorer
        weight: 1.0
      - pluginRef: maximum-score-picker
```

P 的 Selector 必须先于 `prefill-filter` 执行，才能同时看到 P、D 两侧的状态。D 使用同一实例，只做组号匹配。Chart 可在 `inferenceExtension.routing` 下提供 `pdGroup.enabled`，一次生成或移除一条声明和两处引用。配置校验要拒绝单侧启用、角色标签冲突、非法聚合方式、负权重和加权时总权重为零。

| 希望怎样挑选 PDGroup | `selectionPolicy` | P、D 权重 | 长度配置 |
| --- | --- | --- | --- |
| 只看 Prefill 负载 | `weighted` | 1、0 | 可选 |
| 只看 Decode 负载 | `weighted` | 0、1 | 可选 |
| 综合两侧负载 | `weighted` | 例如 0.6、0.4 | 可选 |
| 只按请求长度 | `random` | 无需配置 | `enabled: true`，`policy: strict` |
| 先匹配长度，再比较负载 | `weighted` | 选用上述任一种权重 | `strict` 或 `prefer` |

### 7.3 长度决定哪些组有资格参与 {#length}

P 阶段的 Selector 直接调用 `generate.InputLength(req)`。A-P 的 4,096 个 token 包含对话模板和已经展开的图片占位，E 的 577 个局部 token 与缓存命中数量均不参与长度分桶。开启长度过滤无需添加数据准备插件。

每个成员声明 `openfuyao.com/pdGroupID` 和 `openfuyao.com/pdRole`。启用长度过滤时，同组 Pod 还要声明一致的 `openfuyao.com/minInputTokens` 和 `openfuyao.com/maxInputTokens` 标签。范围采用左闭右开区间，允许不同组重叠。P 阶段跳过无组号的成员，剔除缺少可用 P 或 D 的组。缺失或冲突的长度标签、下界不小于上界的配置都会导致对应组被排除。

- **`strict`** 只保留命中区间的组。无匹配组或无法获得输入长度时返回空集。
- **`prefer`** 优先在命中区间的可用组中选点。长度已知但无匹配时，可回退到其他满足传输条件且配置有效的组。长度未知时返回空集。区间若代表模型硬上限，应使用 `strict`。
- **关闭长度过滤** 时无需长度标签。若只按长度分配，采用 `strict` 和 `random`，跳过 GroupScorer，在符合条件的组间等概率选择。

以上回退只发生在 P 选组之前。D 阶段不再做长度判断，也不要求当前仍有能接收新请求的 P。先前选出的 P 是否仍能提供这次 KV，最终由引擎的传输结果确认。

### 7.4 P、D 或两者如何代表一组 {#group-score}

{{< katex >}}

按权重选组时，先将每个成员的负载转换成 0 到 1 之间的分数，越高越好。首版建议 P 侧用等待队列和 KV 占用率，D 侧用运行请求数和 KV 占用率，每侧两项等权。计数用本次所有合格组中同角色的最大值归一化，最大值为 0 时这项负载为 0。每个成员的得分为 1 减去平均负载。缺少必需指标的成员不参与该侧聚合，正权重侧没有可用得分时排除该组。

对每个组 \(G\)，令 \(P_G\)、\(D_G\) 为相应角色的成员得分集合。`max` 取最优成员，`mean` 取成员均值。

$$
S(G)=\frac{w_P\,A_P(P_G)+w_D\,A_D(D_G)}{w_P+w_D}
$$

权重均为非负数，`weighted` 模式下两者不能同时为零。零权重一侧跳过评分，仍需有可用成员。并列最高分的组随机打破平局，组内实例由后续 Profile 插件选择。统计候选时只遍历真实成员，组内 P 与 D 无需两两配对。

沿用 A 的输入，换一份负载快照比较三种权重配置。P1 至 P4 的等待请求数分别为 1、20、3、6，KV 占用率分别为 5%、10%、15%、40%。D1 至 D4 的运行请求数分别为 10、6、1、4，KV 占用率分别为 60%、60%、10%、20%。因此 P3 得分为 `1 − (3/20 + 0.15)/2 = 0.85`。下表对 P 取最大值、对 D 取均值。

| 组 | 输入范围 | P 成员得分 | D 成员得分 | P 代表分 | D 代表分 |
| --- | --- | --- | --- | ---: | ---: |
| `g1` | [0, 8192) | P1 0.95，P2 0.45 | D1 0.20，D2 0.40 | 0.95 | 0.30 |
| `g2` | [4096, 32768) | P3 0.85，P4 0.65 | D3 0.90，D4 0.70 | 0.85 | 0.80 |

| P、D 权重 | `g1` | `g2` | A 的选组结果 |
| --- | ---: | ---: | --- |
| 1、0 | 0.95 | 0.85 | `g1` |
| 0、1 | 0.30 | 0.80 | `g2` |
| 0.6、0.4 | 0.69 | 0.83 | `g2` |

A 正好达到 `g2` 下界，两组都参与。采用第三行策略时，`g2` 以 0.83 胜出。P3 等待 3 个请求，P4 等待 6 个，组内 Picker 选出 P3。此时即使 D3 的分数最高，EPP 也没有为它登记请求。P3 完成时 D1、D2、D3、D4 分别排队 0、2、7、1 个请求。A-D 先排除组外 D1，再由队列评分选出 D4。

把输入改成 4,095 token，严格过滤下只剩 `g1`。改成 8,192 token，就只剩 `g2`。若关闭分组，D1 也有资格进入 D 阶段的评分。

### 7.5 P 的选择如何约束下一次调度 {#group-handoff}

选中 `g2` 后，P 阶段只为 P3 记账。等 P3 返回，Director 将[本次实际选中的目标][ghdr]传给 Selector 的 `ResponseHeader` 回调。插件只在 `prefill` 阶段读取 `targetEndpoint.Labels`，把组号写入 `x-hermes-pd-group-id`。[StreamingServer 把响应头变更交给网关][gresp]。代理从成功的 P 响应中提取这一保留头，随 KV 参数一起保存到该输入的上下文，再附到 D 请求。

{{< mermaid >}}
sequenceDiagram
    participant H as hermes-proxy
    participant G as 阶段网关
    participant P as EPP 副本 1
    participant W as P3
    participant D as EPP 副本 2
    H->>G: A-P，完整 Token IDs
    G->>P: HandleRequest(prefill)
    P->>P: 先选 g2，再选 P3
    P-->>G: 仅 P3 的地址
    G->>W: Generate
    W-->>G: 响应头和 KV 描述符
    G->>P: HandleResponseHeader
    P-->>G: 写入组号 g2
    G-->>H: g2 和 KV 描述符
    H->>G: A-D，g2 和 KV 描述符
    G->>D: HandleRequest(decode)
    D->>D: 新快照中保留 g2 的 D
    D-->>G: 仅 D4 的地址
{{< /mermaid >}}

Worker 不得自设保留头。代理只透传允许的单值提示，拒绝重复或非法的值，客户端看不到该头。代理不解释组的成员和权重。D 阶段的 Selector 根据配置决定组号是否必需，不能依赖 P 所在 EPP 副本的内存。

| 验收条件 | A-P 可选实例 | A-D 可选实例 |
| --- | --- | --- |
| 关闭插件，Pod 有分组标签 | P1、P2、P3、P4 | D1、D2、D3、D4 |
| 开启插件，P 选出 `g2` | P3、P4 | 最新快照中的 D3、D4 |
| P3 执行完，D3 下线 | 已选 P3 | D4 |
| P 响应缺少组号，或 D3、D4 均下线 | 已选 P3 | 空集，本次调用失败 |

若 `Locate` 返回空集，Director 直接返回 `ServiceUnavailable`。若池中仍有实例，但组内没有可用 D，Filter 返回空切片，Profile 执行失败，`ProcessResults` 必须返回错误。按 [Director 的处理路径][gdir]和 [GIE 的 HTTP 映射][gerrors]，上面两种情况分别返回 503 和 429。日志需标明缺少组号、长度不匹配或组内无成员等具体原因，代理不能去掉约束重试。

联调时让 P、D 命中不同 EPP 副本，检查组号能否经网关完整传递。切换插件开关或变更通信范围时，先排空在途请求，或按配置版本隔离阶段入口，确保同一次请求的 P、D 遵循一致的约束。

[gie]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/tree/v1.5.0
[vgenerate]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/entrypoints/scale_out/token_in_token_out/api_router.py#L55-L75
[lencode]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/encode.go#L106-L158
[lprefill]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/prefill.go#L209-L228
[ldecode]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/decode.go#L193-L225
[istio]: https://istio.io/latest/docs/tasks/traffic-management/ingress/gateway-api-inference-extension/
[section]: https://gateway-api.sigs.k8s.io/reference/api-types/httproute/
[failure]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/api/v1/inferencepool_types.go#L168-L188
[gempty]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/handlers/request.go#L37-L54
[lbuild]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/pipeline/builder/builder.go#L39-L149
[vrender]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/entrypoints/scale_out/render/api_router.py#L27-L108
[rraw]: https://docs.rs/serde_json/latest/serde_json/value/struct.RawValue.html
[rclient]: https://docs.rs/reqwest/0.13.5/reqwest/struct.Client.html
[rretry]: https://docs.rs/reqwest/0.13.5/reqwest/retry/fn.never.html
[rchannel]: https://docs.rs/tokio/latest/tokio/sync/mpsc/fn.channel.html
[rbody]: https://docs.rs/axum/latest/axum/body/struct.Body.html#method.from_stream
[rcancel]: https://docs.rs/tokio-util/0.7.20/tokio_util/sync/struct.CancellationToken.html#method.drop_guard
[rserde]: https://serde.rs/container-attrs.html#deny_unknown_fields
[vmm]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/docs/serving/online_serving/renderer.md#L151-L186
[lspan]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/steps/encode.go#L226-L289
[lec]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/connectors/ec/nixl.go#L30-L54
[vecpush]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/examples/disaggregated/disaggregated_encoder/disagg_epd_proxy.py#L781-L799
[lshared]: https://github.com/llm-d/llm-d-router/blob/2565ed77cda2eb6450daf48533b14cb55e6f50a5/pkg/coordinator/connectors/ec/shared_storage.go#L25-L37
[vmetadata]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/entrypoints/scale_out/token_in_token_out/protocol.py#L314-L330
[vbuild]: https://github.com/vllm-project/vllm-ascend/blob/cf6f2502e26b05193af3e09ba563420dd2a50447/examples/disaggregated_prefill_v1/load_balance_proxy_server_example.py#L957-L973
[vselect]: https://github.com/vllm-project/vllm-ascend/blob/cf6f2502e26b05193af3e09ba563420dd2a50447/examples/disaggregated_prefill_v1/load_balance_proxy_server_example.py#L1084-L1127
[vkv]: https://github.com/vllm-project/vllm-ascend/blob/cf6f2502e26b05193af3e09ba563420dd2a50447/vllm_ascend/distributed/kv_transfer/kv_p2p/mooncake/pull_scheduler.py#L665-L730
[vlayer]: https://github.com/vllm-project/vllm-ascend/blob/cf6f2502e26b05193af3e09ba563420dd2a50447/examples/disaggregated_prefill_v1/load_balance_proxy_layerwise_server_example.py#L592-L619
[vmode]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/docs/serving/online_serving/token_in_token_out.md#L85-L106
[vcheck]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/entrypoints/scale_out/token_in_token_out/serving.py#L362-L395
[vderender]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/docs/serving/online_serving/derenderer.md#L108-L138
[v023route]: https://github.com/vllm-project/vllm/blob/0fc695fc6d1d82e9a5ac6835ac8e4e1c83703665/vllm/entrypoints/serve/disagg/api_router.py#L49-L70
[v023schema]: https://github.com/vllm-project/vllm/blob/0fc695fc6d1d82e9a5ac6835ac8e4e1c83703665/vllm/entrypoints/serve/disagg/protocol.py#L62-L124
[vprotocol]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/entrypoints/scale_out/token_in_token_out/protocol.py#L280-L411
[venable]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/docs/serving/online_serving/renderer.md#L9-L28
[vforward]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/entrypoints/scale_out/token_in_token_out/serving.py#L443-L451
[gdefault]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/config/loader/defaults.go#L242-L260
[gopenai]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/framework/plugins/requesthandling/parsers/openai/openai.go#L161-L222
[gparser]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/config/loader/configloader.go#L292-L307
[gparseriface]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/framework/interface/requesthandling/plugins.go#L28-L45
[gpayload]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/framework/interface/scheduling/types.go#L99-L147
[gusage]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/handlers/response.go#L44-L66
[gdir]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/director.go#L132-L209
[grepack]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/director.go#L233-L273
[gskip]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/director.go#L403-L423
[gtoken]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/framework/interface/scheduling/types.go#L59-L88
[gbudget]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/director.go#L51-L55
[gtimeout]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/plugin_executor.go#L43-L61
[gschedule]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/scheduling/scheduler.go#L53-L102
[grun]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/scheduling/scheduler_profile.go#L115-L146
[gtarget]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/director.go#L313-L340
[gqueue]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/framework/plugins/scheduling/scorer/queuedepth/queue.go#L64-L108
[ghooks]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/request_control_config.go#L77-L100
[gcleanup]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/handlers/server.go#L179-L193
[gcfg]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/apix/config/v1alpha1/endpointpickerconfig_types.go#L33-L166
[vfeatures]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/entrypoints/scale_out/token_in_token_out/protocol.py#L133-L172
[gfilter]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/framework/interface/scheduling/plugins.go#L58-L62
[ghdr]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/requestcontrol/director.go#L351-L362
[gresp]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/epp/handlers/response.go#L69-L136
[gerrors]: https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/v1.5.0/pkg/common/error/error.go#L59-L82
