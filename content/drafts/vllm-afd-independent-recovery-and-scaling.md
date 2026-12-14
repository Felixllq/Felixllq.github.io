---
title: "RFC：AFD Push 故障后的任务取消与 CAMWorld 重建"
date: 2026-12-08T00:00:00+08:00
lastmod: 2026-12-12
draft: false
aliases:
  - /posts/vllm-afd-independent-recovery-and-scaling/
tags: ["Drafts", "vLLM", "AFD", "MindIE Motor", "Distributed Systems", "Ascend"]
categories: ["Design Drafts"]
summary: "F1 在写回专家结果时宕机，A0 可能一直等不到完成标志。只重启 F1 的前提，是其余三个服务能终止旧计算，并在原进程里重建 CAMWorld。"
description: "以 2A2F 同槽位替换为例，讨论取消命令如何绕过阻塞的推理线程、哪些结果仍可交付，以及新旧 HCCL 通信窗口的隔离与回收。"
---

在混合专家（MoE）模型的推理集群中，Attention 和前馈网络（FFN）可以分开部署，按各自的负载配置算力。这种部署方式称为 AFD（Attention–FFN Disaggregation）。两类服务在推理时仍需逐层协作。每到一个 MoE 层，Attention 服务（A）都要把 token 发给负责相应专家计算的 FFN 服务（F），收齐结果后才能继续。一个 F 实例宕机，就可能让多个 A 实例同时陷入等待。

以 2A2F 部署为例，A0 和 A1 负责调度请求，两者通过同一个通信域 CAMWorld 与 F0、F1 交换数据。假设 A0 把一批 token 发给 F1。按照 Push 协议，F1 算完后先把结果写回 A0 的显存，再写入完成标志。如果 F1 在这两次写入之间宕机，即使数据一个字节都不缺，A0 也无法确认结果是否完整。

整组重启可以清除这次未完成的计算，代价是三个健康服务也得重新加载权重。若只重启 F1，**新进程能接手原来的专家，却无法替旧进程补上完成标志。**

这份 RFC 提议由 MindIE Motor（下称 Motor）只重启 F1，同时暂停向整组派发请求。A0、A1 和 F0 在原进程中取消旧任务，与新 F1 重建 CAMWorld。三个服务都保留原有的 Worker、模型权重和实例内部的通信组。恢复期间，尚未完成的请求可能中止，每个存活的 Worker 还需要额外的显存来建立新通信域。

> **开发前评审稿** · Felix · [AFD RFC #701][1]
>
> 讨论范围为 2A2F、TP1、eager 模式，每个服务只有一个 API 前端，Worker 均在本机，关闭 microbatching 和 DBO。各槽位的角色、rank 范围和专家归属保持不变。原型与目标版本见[实现范围](#implementation)。

## 1. F1 故障对其余成员的影响 {#overview}

CAMWorld 基于 HCCL 建立。每个 rank 都在本地预留一段显存供对端访问，称为窗口。Push 协议下，A 直接把输入写进 F 的窗口，F 再把专家结果写回 A 的窗口。两个方向的传输都靠发送方最后写入的标志通知接收方读取数据。

{{< mermaid >}}
sequenceDiagram
    participant A as A0
    participant F as F1
    F->>F: dispatch_recv 等待输入
    A->>F: dispatch_send 写入 token、路由信息和就绪标志
    F->>F: 读取层号和专家计数，执行专家计算
    A->>A: combine_recv 等待各 F 完成
    F->>A: combine_send 写回专家结果
    alt F1 正常完成
        F->>A: 写入 F1 的完成标志
        A->>A: 收齐标志，按 top-k 权重合并
    else F1 在写标志前宕机
        Note over A,F: A0 无法确认结果是否完整，继续轮询
    end
{{< /mermaid >}}

即使 F0 已经写完，A0 仍需[等到 F1 的完成标志][2]，才知道哪些数据可以参与加权合并。只用 F0 的结果会漏掉一部分专家的贡献。反过来，如果宕机的是 A0，F0 可能还在向它的窗口写数据。接收方可以放弃等待，发送方还得处理已经发出的写操作。第 4 节分别讨论[这两种情况](#push-exit)。

A1 此时即使没有请求，通信上下文里也还保留着旧 F1 的窗口地址。槽位号相同，并不意味着替换进程会得到原来的地址。只有四个成员共同建好新域，下一批请求才有可用的收发路径。

## 2. 由 Motor 发起同槽位替换 {#motor-contract}

[恢复原型][3]要求替换进程启动时逐一向存活实例注册。新进程借此告知各方自己的槽位和 Store 地址。问题在于，A0 即使已经收到目标拓扑、结束了本地计算，还得[等注册消息到达][4]才能开始重建。

在拟议的流程中，Motor 确定替换槽位后就能生成完整的成员表，连同新 Store 地址一起发给各方。这样，新 F1 加载模型时，A0 已经可以取消旧任务。A0 仍得等 F1 参加建组，但双方不再需要一次额外的注册握手。相应地，Motor 的 Controller 要保证发给存活服务和替换进程的配置一致，还要处理重发和乱序。

{{< mermaid >}}
sequenceDiagram
    participant M as Motor Controller
    participant S as A0、A1、F0
    participant N as F1 的 NodeManager
    participant F as 新 F1
    M->>M: 暂停路由，分配 change_id 和新 Store
    par 通知存活服务
        M->>S: POST /afd/topology
        S-->>M: 202 pending
        S->>S: 停止接收请求，发送 RECOVER
    and 替换故障进程
        M->>N: POST /node-manager/engine-restart
        N->>F: 按 F1 的槽位和本轮配置启动
        N-->>M: 报告旧进程退出和新进程启动进度
    end
    Note over S,F: 四个成员通过新 Store 交换建组参数
    M->>S: 查询本轮状态
    M->>F: 查询本轮状态
    M->>M: 四个服务均为 ready 后恢复路由
{{< /mermaid >}}

Store 是各成员交换建组参数的服务。每次恢复都使用新的 Store，旧 Store 即使随故障服务一起消失，也不影响成员重新会合。Store 有独立地址，Motor 的管理请求仍走各 vLLM 实例原有的 HTTP 端口。

### Motor 如何触发恢复和查询进度 {#recovery-endpoints}

A0 可以立即开始取消旧任务，但要等新 F1 加载完权重、参加建组，才能确认恢复成功。如果 HTTP 请求一直等到那时才返回，Motor 很难区分请求没有送达和 A0 仍在等待。因此，Motor 分两步提交拓扑和查询进度。

提案沿用原型的 [`RecoveryEndpoints`][81]，通过 vLLM 的 [`vllm.endpoint_plugins`][82] 入口加载。`attach_router(app)` 在已有的 FastAPI 应用上注册两条路由，`init_state()` 把前端创建的 `AFDConnectManager`（下称 Manager）保存到 `app.state`，供两条路由访问。

- **提交拓扑**　`POST /afd/topology` 将请求体解析为 `TargetTopology`，调用 [`manager.on_topology(target)`][83]。首次受理后返回 `202 pending`，Manager 在后台组织取消和重建。
- **查询进度**　`GET /afd/changes/{change_id}` 调用 [`manager.get_change(change_id)`][84]，读取该轮的状态。查询不会再次触发恢复。

如果 Motor 没收到首次应答，可以重发相同的拓扑。Manager 按 `change_id` 核对请求，返回已有进度，不会再次取消设备任务。

### 存活服务与替换进程的配置

Motor 通过各存活服务的 `POST /afd/topology` 提交 [`TargetTopology`][5]。所有实例收到相同的 `change_id`、有序的 `attention` 和 `ffn` 成员表、各成员的 rank 数、`replacement` 和 `store_endpoint`。其中 `afd` 描述接收方自己的分配，例如 A0 收到的是自己的 DP 偏移。插件校验调用方、接收实例及槽位范围。受理后，Manager 立即停止接收新请求，通过 `EngineCoreProc` 向本地 Worker 下发 `RECOVER`，要求它们取消旧任务。

对于故障槽位，Controller 调用 NodeManager 的 `POST /node-manager/engine-restart`。下面的请求中，新 F1 沿用原来的 EP 偏移，`host` 和 `port` 指向本轮的新 Store。实例编号和地址均为示例。

```json
{
  "action": "restart",
  "instance_id": 17,
  "additional_config": {
    "afd": {
      "role": "ffn",
      "num_attention_ranks": 2,
      "num_ffn_ranks": 2,
      "ep_rank_offset": 1,
      "host": "a0",
      "port": 12501,
      "change_id": "4ff3de0f-c22f-495e-9470-432cf18bf696"
    }
  }
}
```

`additional_config` 只对这次启动生效。NodeManager 将 `afd` 子树[递归合并到已有配置][6]，保留模型和编译参数。若多个槽位共用一个 NodeManager，Controller 必须先确认重启范围只包含 F1，否则同机的健康服务也会丢失状态。

### 命令重试与进度查询

若同一个 `change_id` 对应不同配置、另一轮恢复尚未结束，或新的分配改变了原有槽位，接收端就返回冲突。NodeManager 同样要按轮次、槽位和配置核对重试。仅凭 HTTP 409，Controller 无法判断先前受理的是哪条命令。

`change_id` 是 UUID，只能判断两次请求是否属于同一轮。如果网络延迟让一条旧命令晚于新命令到达，接收端无法按 UUID 判断先后。提案建议在请求中同时携带前一轮标识，供接收端核对。

重启接口返回成功时，F1 可能还在加载权重。在新 F1 的 HTTP 服务启动前，Controller 从 NodeManager 查询进程进度。此后，Controller 通过 `GET /afd/changes/{change_id}` 查询各服务的 `pending`、`ready` 或 `failed` 状态。处于 `pending` 的实例可附上当前阶段、本地 rank、剩余时间和首个错误。只有四个服务都通过[新域上的收发验证](#service-ready)，Controller 才恢复路由。

## 3. 推理线程阻塞时的取消路径 {#worker-control}

### 普通 RPC 可能排在旧计算之后 {#cancel-bypass}

A0 向 NPU 提交 `combine_recv` 后，Python 调用就可以返回。等到 Worker 尝试取回采样结果时，阻塞才在主机上显现。主机线程在 [`copy_event.synchronize()`][7] 等待输出拷贝，拷贝流又在等模型流，而模型流上的 `combine_recv` 还在轮询 F1 的完成标志。

除了完成标志，接收算子还会检查本地显存中的一个整数，即取消字。Worker 把它置为 1，算子就可以放弃等待。但如果 Manager 用普通 `collective_rpc` 通知 Worker，EngineCore 要[等这一步推理结束][8]才能派发命令。这就形成了循环等待。

具体哪条线程还能执行命令，取决于 executor 和调度方式。

| 故障发生时的执行状态 | 普通 RPC 的进展 |
|---|---|
| A 空闲，或 F 只有接收线程在等输入 | [F 的引擎主循环][9]仍能处理命令，Worker 也可以执行取消。 |
| A 使用 `uni` | EngineCore 与 Worker 在同一进程内。[取模型输出][10]的调用就可能阻塞主线程。 |
| A 使用 `mp`，关闭异步调度 | [Worker 的 RPC 线程][11]自己调用 `get_output()`，等待期间无法取下一条命令。 |
| A 使用 `mp`，开启异步调度 | [独立输出线程][12]承担等待。即使 RPC 线程能执行取消，普通回执仍可能排在旧模型输出之后。 |

RPC 超时只能让调用方停止等待。在插件所用的 vLLM 版本中，`mp` 的[模型 RPC][14] 默认在 [300 秒][13]后超时，设备任务仍可能在运行。`uni` 直接取输出，连这项等待期限也没有。

计划维护时，所有对端都还在，可以让调度器[等在途请求执行完毕][15]。故障恢复缺少这个前提。上游 vLLM 的 [`pause`][16] 可以先拒绝新请求，但主循环中的 `FT_PAUSE` 仍可能[推迟到当前步返回以后][17]。请求级 `ABORT` 只更新调度状态，无法写入 CAM 取消字。此外，[该版本的 Ascend Worker][18] 在初始化时会拒绝启用原生 GPU 容错机制。插件可以借用上游的输入线程分发方式，在设备同步前先解除 CAM 等待。

### 由输入线程分发取消命令 {#engine-threads}

在线服务的前端通过 [`AsyncMPClient`][19] 与 EngineCore 通信。`uni` 和 `mp` 决定的是 Worker 是否与 EngineCore 同进程，两种配置都保留这段前端通信。插件可以沿用现有传输，把 `RECOVER` 交给 [EngineCore 的输入线程][20]，在普通命令进入 `input_queue` 之前单独处理。

{{< mermaid >}}
sequenceDiagram
    participant M as Manager
    participant I as 输入线程
    participant E as executor
    participant W as 控制线程
    M->>M: 受理拓扑，确定截止时间
    M->>I: 发送 RECOVER
    I->>I: A 侧追加切换标记
    I->>E: Sentinel 转发 RECOVER
    E->>W: 唤醒目标 rank
    W->>W: 停止向旧会话提交
    W-->>E: ACCEPTED
    E-->>M: 经输出线程报告进度
    W->>W: 取消旧任务，处理依赖流
    W->>W: 等待旧调用退出，同步设备
    alt 全部本地 rank 成功
        W-->>E: PREPARED
        E-->>M: 汇总退出结果
    else 任一 rank 报错
        W-->>E: FAILED
        E-->>M: 报告 rank 和故障阶段
    else 截止时仍缺回执
        M->>M: 标记 failed，停止重建
    end
{{< /mermaid >}}

Sentinel 是输入线程调用的命令处理器。校验并转发命令后，输入线程就可以继续接收消息。同步设备、等待 F 接收线程退出等操作都留在 Worker 侧，否则一次阻塞就可能让整个 EngineCore 无法再接收控制消息。

executor 为每个支持恢复的 rank 管理一条控制线程，并单独收集回执。控制线程收到 `RECOVER` 后直接调用本地 Worker 的 `prepare_afd_recovery()`。即使同一对象上的 `execute_model()` 还没有返回，控制线程也可以发起取消。这增加了线程和进程间通信的维护成本，因此只有解除阻塞所需的 `RECOVER` 走这条通路。等当前这一步结束，主循环能处理命令时，Manager 再通过[原有 Worker RPC][21]执行重建。

### 取消时，哪些结果可以返回 {#output-drain}

A0 正在等 F1 时，上一批请求的最终结果可能已经进了 EngineCore 的输出队列，只是前端还没来得及转发。如果前端一收到故障通知就清空请求，这批已经完成的结果也会丢失。反过来，若允许当前推理步继续提交输出，取消后用于结束调用的占位张量就可能参与生成。

提案以每个 EngineCore 的 [`output_queue`][22] 为界。主线程每次提交有效结果都要持锁检查会话状态。输入线程使用同一把锁关闭旧会话的输出，并在队尾追加一条切换标记。设备同步和网络发送都在锁外进行，因此慢客户端不会拖住取消。

假设同一条输出队列中，标记前依次有请求甲的最终结果和请求乙的两个流式 token。前端按序交付这三项。读到标记时，甲已经正常结束，乙收到一次中止通知。仍未产生任何输出的旧请求也在此时中止。即使 A0 的旧算子随后恰好正常返回，它产生的结果也不能再越过标记。

已经算完却尚未入队的有效结果会因此丢失。相应地，前端仅凭队列顺序就能判断每个请求如何结束，无需比较不同进程的时间戳，也无需等设备取消完成。

## 4. Push 任务的取消与设备同步 {#push-exit}

### 主机提交结束后，设备可能还在等 {#cam-session}

一个 rank 上的多层 MoE 和多次请求会复用同一个 `PushCAMSession`。会话记录主机正在提交的工作，也保存设备轮询时读取的取消字。这两类状态更新的时机不同。

#### dispatch 和 combine 的配对 {#cam-session-push}

A0 下发 `dispatch_send` 时，把上下文、专家编号和 top-k 权重放入 [`pending[stage_idx]`][23]。下发 `combine_recv` 时，A0 取队首的路由信息并移除该条目。F1 则把来源 rank、层号和 token 数保存在[本批次的上下文][24]里，计算完后据此写回 A0。

因此，A0 的 `pending` 为空只说明主机已经取走配对信息。`_active` 为零也只说明没有线程停留在 [`submission()`][25] 内。开篇的故障发生时，这两个条件可能早已满足，而 NPU 仍在等待 F1。

#### 先唤醒接收算子，再等提交线程退出 {#cam-session-exit}

F0 的[接收线程][26]在 `submission()` 内同步执行流，等待 `dispatch_recv` 返回。此时 `_active` 一直大于零。如果控制线程先等计数归零再写取消字，接收线程就没有机会离开提交区。

控制线程先调用 `stop_submitting()`，禁止再向旧会话提交任务，随即在独立的 NPU 流上把 `1` 写入 [`comm_args` 的首个 32 位字][27]。独立流避免把这次拷贝排在正在等待的接收算子之后。[A 侧 `combine_recv`][28] 和 [F 侧 `dispatch_recv`][29] 在轮询时读到取消字，便可以退出。

F0 从同步调用返回后，先[检查取消状态][30]，再决定能否读取层号和 token 数。若本轮已取消，接收线程通过 `CAMReceiverStoppedError` 退出，避免用无效元数据启动专家计算。

A0 还需维持 dispatch 与 combine 的配对。即使发送已被拒绝，原型仍会登记配对信息。对应的 combine 取走条目，返回与正常输出形状相同的零张量，让主机完成这次调用。这正是[切换标记](#output-drain)必须先于设备取消入队的原因。

### 流中止对发送和后续计算的影响 {#push-send-exit}

如果 F1 在 A0 向它写入 token 时宕机，[数据搬运][31]可能还在进行，[就绪标志][32]尚未发布。F0 [写回专家结果][33]时遇到 A0 宕机，也有同样的问题。两种发送算子都直接访问对端窗口，既不轮询本地取消字，也不会逐笔等待对端确认。[发送接口返回的张量][34]无法证明对端已经收到数据。

此时，关掉主机提交入口只能阻止后续调用。已经排进执行流的发送任务仍可能访问旧窗口。选择 [`aclrtStreamStop`][35] 会保留排队任务，而恢复后这些任务已经没有继续执行的意义。提案因此选择 [`aclrtStreamAbort`][36]，尝试中止正在执行的任务，并丢弃同一条流上尚未执行的任务。

假设 A0 的模型计算和 CAM 收发共用一条流。中止这条流时，排在 `combine_recv` 后面的采样计算也会被丢弃。旧请求本来就要中止，丢弃这部分计算符合预期。问题在于，**其他流可能还在等这条流发出事件**。

### A 侧的采样结果拷贝为何会阻塞 {#attention-output-stream}

A 侧的 [ModelRunner V2][69] 沿用 [vLLM 的采样流程][70]。采样结果在模型主流 `main_stream` 上产生，随后 [`AsyncOutput`][7] 用 `output_copy_stream` 把 token ID 等结果从 NPU 拷回主机。拷贝流要等采样结束，主机又要等拷贝完成。

{{< mermaid >}}
sequenceDiagram
    participant M as main_stream
    participant C as output_copy_stream
    participant H as 主机线程
    M->>M: combine_recv 等待 F1
    C->>C: 等待主流事件 E
    H->>H: get_output 等待 copy_event
    alt F1 正常返回
        M->>M: 完成计算和采样
        M-->>C: 记录 E
        C->>C: 拷回采样结果
        C-->>H: 记录 copy_event
        H->>H: 读取结果
    else F1 宕机，只中止主流
        Note over M,C: 拷贝流等不到 E
        Note over C,H: 主机等不到 copy_event
    end
{{< /mermaid >}}

[`copy_stream.wait_stream(main_stream)`][71] 会在主流上插入一条记录事件 E 的指令。主机提交这条指令时，NPU 可能还在执行 `combine_recv`。如果此时只中止主流，记录 E 的指令就会被丢弃。拷贝流等不到 E，也就无法完成 `copy_event`。主机上的 `get_output()` 可能一直停在 `copy_event.synchronize()`，随后发起的设备同步也可能被阻塞。[CANN 的流中止说明][36]要求调用方处理这类跨流依赖。

**只要拷贝流还在等这个事件，A Worker 就需要一并中止拷贝流。** 如果拷贝已经完成，或尚未提交且后续提交已被禁止，就可以跳过。V2 生成路径即使关闭异步调度也会创建 `AsyncOutput`。在 `mp` 下，调度方式影响的是[由哪条主机线程取结果][11]。

### 各 Worker 如何确定需要中止的流 {#recovery-streams}

`CAMSession` 知道本次通信使用的取消字，却看不到采样结果的去向。控制线程临时调用 `current_stream()`，拿到的也可能是自己的流。为此，A、F Worker 在提交任务时记录流句柄，恢复时通过 `get_afd_recovery_streams()` 返回旧任务使用的执行流及其依赖流。相同句柄只处理一次，写取消字的流始终排除在外。

| 任务 | Worker 如何处理 |
|---|---|
| A 侧推理 | 检查 `main_stream`、`output_copy_stream` 和本步用到的其他依赖流。解除主机等待，丢弃未完成的拷贝结果。 |
| F 侧专家计算 | 检查接收线程用于 `dispatch_recv`、专家计算和 `combine_send` 的流及其依赖流。确认旧循环退出，不再读取输入或写回结果。 |
| A、F 写入取消字 | 保留 `CAMSession` 的独立拷贝流，让取消字写入完成。 |

例如，开启部分投机推理配置后，Ascend 还会用 [`num_computed_tokens_stream`][72] 等待主流并拷回 token 计数。如果只检查主流和采样结果拷贝流，就会漏掉这种依赖。反过来，遍历并中止设备上所有流，又可能把恢复本身所需的取消字拷贝丢掉。

### 先中止旧任务，再做一次设备同步 {#worker-recovery-steps}

上游 vLLM 的 [GPU Worker Sentinel][78] 处理 `pause` 时直接调用 `self.worker.synchronize_device()`。AFD 可以复用这一步，但如果先同步，A0 就可能一直等着已经宕机的 F1。控制线程必须先让旧任务有机会退出。

[原型的 `cancel_device()`][37] 在写入取消字后立即等待拷贝完成和 `_active` 归零。若此时 F 的接收线程仍阻塞在设备上，后面的 `aclrtStreamAbort` 就没有机会执行。提案把发起拷贝和等待完成拆开，让控制线程先处理可能阻塞的流。

A、F Worker 把相同的操作交给 [`recovery.py` 中的公共函数](#worker-design-options)。下面的伪代码展示首次处理 `RECOVER` 的路径，`report` 由控制线程传入，用于向 executor 报告进度。

```python
# afd_plugin/v1/worker/npu/recovery.py
def prepare_afd_recovery(worker, command, report):
    state = worker.afd_recovery
    with state.lock:
        begin_prepare(state, command)

    torch.npu.set_device(worker.device)
    session = worker.model_runner.connector.ffn_session()
    session.stop_submitting()
    worker.stop_old_step_submissions()
    report(ACCEPTED)
    session.issue_cancel_copy()  # 独立流，异步写入取消字

    for stream in worker.get_afd_recovery_streams():
        abort_if_needed(stream)

    worker.wait_old_submissions_stopped()
    worker.wait_afd_execution_exit()
    worker.synchronize_device()

    with state.lock:
        check_current_change(state, command)
        state.prepared = True
    return PREPARED
```

`begin_prepare()` 校验旧会话的代号，登记本轮 `change_id` 并清除 `prepared` 标记。设备操作在锁外执行。返回前再次检查轮次和会话，避免把过期的退出结果记到新会话上。

`abort_if_needed()` 跳过已确认完成的流，对仍忙或无法确认完成的旧执行流调用 `aclrtStreamAbort`。CANN 9.3.0 的 [`Context::StreamAbort()`][73] 会查询设备是否已终止任务，回收队列资源，并在成功路径上恢复流状态。它只处理指定的流。

若任一步出现非预期错误，控制线程保留原始错误和失败阶段，向 executor 返回 `FAILED`。即便流中止成功，Worker 还要确认两件事。

**主机还会不会下发旧任务？** `stop_submitting()` 只管 CAM 会话，Worker 还要阻止旧推理步继续提交计算和输出拷贝。即便两个入口都已关闭，先前获准的调用仍可能在运行。启用任务队列时，[torch-npu 在设备同步前会先等待主机队列排空][74]。如果一次旧发送直到流中止后才下发，它仍会访问故障对端。因此，`wait_old_submissions_stopped()` 要确认旧提交者已经退出，主机队列也不会再向这些流追加旧任务。目标版本能否提供这项保证仍需验证。无法确认时，Worker 必须报告失败。

**等待设备的线程能否退出？** `wait_afd_execution_exit()` 在 A 侧确认旧输出的等待已经结束，在 F 侧[等待旧接收线程退出][51]。若旧推理步中的同步调用因本轮主动中止返回 `ACL_ERROR_RT_STREAM_ABORT`，只有核对过会话和被中止的流，才能按预期取消处理。A 侧丢弃未完成的采样结果，F 侧跳过无效的层号和计数。其他异常保留原始错误并上报。

确认旧任务不会再提交、旧调用都已返回后，每个存活 Worker 在自己的设备上调用一次 [`synchronize_device()`][75]，等待取消字拷贝和其他参与同步的本地任务完成。这样做省去了为每条流单独记录完成事件的开销，但无关任务也可能延长恢复时间。最终设备同步成功，Worker 才返回 `PREPARED`。这次同步如果报错，本轮恢复失败。

### 整轮恢复由 Manager 计时 {#recovery-deadline}

假设 A0 没收到 `RECOVER`。如果计时从 Worker 发起取消时开始，A0 的计时器就不会启动。无论 Worker 是否计时，Manager 都需要为整轮恢复设置期限。给每个 rank 再设一个更短的期限，能提前发现部分阻塞，却要让 executor 单独跟踪每个 rank 的起始时间和回执。即使期限到了，计时器也无法让设备调用返回。

因此，每个存活实例只保留 [Manager 的整轮恢复期限][4]。Manager [首次受理拓扑时][77]，将本机单调时钟的当前读数加上 [`control_timeout_s`][76]，得到本轮截止时间。原型默认配置为 30 秒。命令投递、本地所有 rank 退出、等待替换进程、建组和预热共用这段时间。同轮重试不延长期限。上游 `mp` 在[收集一次 RPC 的多个回执][79]时也按同一截止时间计算剩余等待时间。

在准备阶段，任一 rank 报错，Manager 立即把本轮标记为 `failed`。截止时仍未收齐 `PREPARED`，也判定失败。在这两种情况下，实例都保留旧组和旧会话，迟到的成功回执不能触发重建。若重建开始后才发生错误或超时，Manager 则按[各 rank 实际的回收进度](#cam-rebuild)记录资源状态。Motor 查询到失败后继续暂停路由。

如果设备调用一直不返回，Manager 最长要等到整轮期限用尽才能报告失败。缩短期限可以更早发现阻塞，也可能让仍在加载权重的替换进程来不及参加建组。默认值能否覆盖目标模型的恢复过程，需要在 A3 上实测。

## 5. CAMWorld 重建与旧窗口回收 {#cam-rebuild}

A0 的 Worker 完成设备同步并报告 `PREPARED` 时，已经没有本地任务需要继续使用旧窗口。但旧 F1 在宕机前发出的最后一次写入，目标地址来自[旧通信上下文][38]。A0 能确认自己的执行流已经退出，却无法据此判断那笔写入是否还在途中。

如果 A0 先释放旧窗口，新域申请显存时就有可能拿到同一段地址。一旦旧写入仍然有效，新域里的第一批结果就可能被覆盖。提案让 A0 **保留旧窗口，直到它拿到新通信域的独立窗口**。两块显存同时存在时，分配器不能把旧窗口的地址分给新窗口。

### 两代窗口共存的显存成本

在使用 CANN 9.3.0 的 A3 设备上，[HCCL 按通信域分配 CCL Buffer][39]。使用相同的非空 [`hcclBufferName`][40] 会启用共享，因此新旧域均保留空名称。假设每个域配置的 `hccl_buffer_size` 为 B，输入区和输出区合计约为 2B。重建时每个存活 rank 需要同时容纳约 4B，另加扩展区和通信资源。新 F1 只分配一份。

即使正常推理时显存够用，A0 也可能在创建第二个窗口时分配失败。此时 A0 保留旧组并报告失败，不能先释放旧窗口来腾出空间重试。

### 如何确认新窗口已经分配 {#local-window-ready}

[原型][41]在新 Store 的回调中销毁旧组。这时各成员已交换启动参数，但 [PyTorch 建组调用][42]还没开始。把销毁操作简单移到 Python 建组函数之后，仍然太早。插件调用 `_new_process_group_helper()` 时没有传入 `device_id`，不会触发 PyTorch 2.10 的[显式 eager-connect 分支][43]。拿到 Python 进程组句柄时，设备窗口可能还没有分配。

A0 需要继续保留旧组，直到 HCCL 返回新窗口的地址和大小。图中只展开 A0 的本地操作，A1 和 F0 各自执行相同的步骤。

{{< mermaid >}}
sequenceDiagram
    participant W as A0 Worker
    participant S as 新 Store
    participant H as 新 HCCL 通信域
    Note over W,H: 四个成员共同建组，A0 仍持有旧窗口
    W->>S: 提交本轮参数
    S-->>W: 交换成员信息
    W->>H: 初始化 communicator
    W->>H: HcclGetHcclBuffer
    alt 取得独立的新窗口
        H-->>W: 返回本地地址和大小
        W->>W: 销毁旧进程组
        W->>W: 释放旧会话
    else 建组或窗口分配失败
        W->>W: 保留旧组，报告失败
    end
{{< /mermaid >}}

每个成员用相同的 `change_id` 构造 PyTorch 组名，例如 `afd_async_cam_<change_id>`，避免与进程内的[旧组重名][44]。这个名字只用于区分进程组。CAM 算子使用的通信域名由[新组的 HCCL 后端][45]提供，窗口是否共享则取决于前述缓冲区配置。

四个 rank 都要参与 [HCCL 拓扑交换][46]，随后各自在本地初始化 communicator。Worker 在新 communicator 上调用 [`HcclGetHcclBuffer`][47]，检查返回码、地址、大小和新旧窗口的范围，并将新会话与该通信域关联。

在 A3 上，窗口查询和旧组销毁由同一条重建线程顺序执行。确认拿到独立的新窗口后，存活 Worker 立即对保存的旧句柄调用 `dist.destroy_process_group(old_cam_pg)`，成功后才释放旧会话。替换进程没有旧组可销毁。

### 本地回收的收益与风险

另一种做法是等全部 rank 都报告新窗口就绪，再统一释放旧组。这样更容易处理部分成员分配失败的情况，但所有成员都得为最慢的 rank 保留两份窗口。更重要的是，即使全员通过这道检查，也只能证明新域建好了，仍然无法证明旧 F1 的最后一次远端写入已经结束。

因此，提案省去额外的 `GROUP_CREATED` 汇总，各 rank 独立回收旧组。代价是一次失败可能留下不同的本地状态。例如，A0 已经销毁旧组，F0 随后才报告分配失败。此时 F0 保留旧句柄，A0 记录已经销毁的事实。Motor 继续暂停路由，不能要求全组退回旧域。

销毁本身也可能失败。[torch-npu 的 `shutdown()`][48] 会先同步组内的 HCCL 流，再调用 `HcclCommDestroy`。若仍有通信算子在展开，A3 上[可能返回 `HCCL_E_AGAIN`][49]。Worker 必须先结束对旧域的主机调用和查询，按轮次与句柄避免重复销毁。销毁报错或超时都要上报，不能把旧资源记为已释放。

**双窗口只能保证新窗口分配时避开旧地址。**旧域销毁后，迟到的访问可能触发[地址转换错误][50]。如果旧访问仍然有效，而那块显存又被分给其他对象，迟到的写入还可能破坏这些对象。即使新域第一次推理完全正确，这个风险也依然存在。A3 故障实验必须覆盖旧地址被再次使用的情况。

### 新域的收发验证 {#service-ready}

F0 把接收循环绑定到新会话并[重新启动接收线程][51]。新 F1 加载完权重、建好通信域后，也开始等待输入。随后 A0、A1 各用固定输入执行一轮完整的 dispatch 和 combine，校验专家结果。存活实例还须确认本地旧组销毁成功，才能报告 `ready`。

Motor 收齐同一 `change_id` 下四个服务的 `ready` 后，才恢复外部路由。若任一服务失败或超时，整组继续停止接收请求，由 Motor 决定后续处置。这样，旧窗口保留多久由各 rank 的本地进度决定，用户请求何时进入新域则取决于整组能否协同工作。

## 6. 实现范围与原型差异 {#implementation}

恢复原型为 [`afd-plugin@7e6af39`][52]。[依赖版本][53]为 vLLM `62d4bc3c`、vLLM-Ascend `7dcdb690`、CANN 9.3.0 和 CAM 1.3.0。上游容错机制以 [vLLM `c1ce83e924`][54] 为对照。此次开发范围限于 `afd-plugin`，包括对 vLLM 和 vLLM-Ascend 的适配。Motor 侧的协议变更需要另行实现。

### 相对 PR #1 的类与模块改动 {#recovery-class-diagram}

下图以 [PR #1][80] 在 `feat/support_recovery_and_scaling` 上的预合并版本 `b09a29a` 为基线。绿色标出新增的类和模块，橙色标出需要修改的实现，紫色表示插件对上游 vLLM 的适配，灰色表示沿用现有接口。例如，[恢复原型中的 `RecoveryEndpoints`](#recovery-endpoints) 已经能接收 HTTP 请求，但 PR #1 的基线中还没有这个类，因此图中将它标为新增。

{{< mermaid >}}
%%{init: {"class":{"hideEmptyMembersBox":true,"nodeSpacing":30,"rankSpacing":35,"padding":7}}}%%
classDiagram
    direction TB
    class RecoveryEndpoints["RecoveryEndpoints · 新增"] {
        attach_router(app)
        init_state(engine_client, state, args)
    }
    class ServingApp["FastAPI · 复用"] {
        app.state.afd_connect_manager
    }
    class AFDConnectManager["AFDConnectManager · 新增"] {
        on_topology(target)
        get_change(change_id)
        leave_group()
        rebuild_group(target)
    }
    class TargetTopology["TargetTopology · 新增"] {
        change_id
        replacement
        store_endpoint
        attention / ffn
    }
    class AFDConfig["AFDConfig · 修改"] {
        change_id
        control_timeout_s
    }
    class EngineCoreProc["EngineCoreProc · 适配"] {
        输入线程分发 RECOVER
        A 侧在输出队列追加切换标记
    }
    class Executors["UniProcExecutor / MultiprocExecutor · 适配"] {
        控制线程处理 RECOVER
        普通 RPC 执行重建
    }
    RecoveryEndpoints ..> ServingApp : 注册路由
    RecoveryEndpoints ..> AFDConnectManager : 提交拓扑或查询状态
    AFDConnectManager ..> TargetTopology
    AFDConnectManager ..> AFDConfig
    AFDConnectManager ..> EngineCoreProc : 经 AsyncMPClient
    EngineCoreProc ..> Executors
    class NPUWorker["NPUWorker · 复用"] {
        synchronize_device()
    }
    class AFDNPUAttentionWorker["AFDNPUAttentionWorker · 修改"] {
        prepare_afd_recovery()
        rebuild_afd_group()
        解除采样结果等待
    }
    class AFDNPUFFNWorker["AFDNPUFFNWorker · 修改"] {
        prepare_afd_recovery()
        rebuild_afd_group()
        等待并重启接收线程
    }
    class AFDRecoveryState["AFDRecoveryState · 新增"] {
        generation
        change_id
        prepared
        lock
    }
    class Recovery["recovery.py · 新增"] {
        prepare_afd_recovery(worker, command, report)
        rebuild_afd_group(worker, target)
    }
    class AFDNPUAttentionModelRunnerV2["AFDNPUAttentionModelRunnerV2 · 修改"] {
        跟踪本步用到的流
        main_stream
        output_copy_stream
    }
    class AsyncNPUFFNModelRunner["AsyncNPUFFNModelRunner · 修改"] {
        bind_cam_session()
    }
    Executors ..> AFDNPUAttentionWorker
    Executors ..> AFDNPUFFNWorker
    NPUWorker <|-- AFDNPUAttentionWorker
    NPUWorker <|-- AFDNPUFFNWorker
    AFDNPUAttentionWorker *-- AFDNPUAttentionModelRunnerV2
    AFDNPUFFNWorker *-- AsyncNPUFFNModelRunner
    AFDNPUAttentionWorker *-- AFDRecoveryState
    AFDNPUFFNWorker *-- AFDRecoveryState
    AFDNPUAttentionWorker ..> Recovery
    AFDNPUFFNWorker ..> Recovery
    class CAMSession["CAMSession · 新增"] {
        submission()
        stop_submitting()
        issue_cancel_copy()
    }
    class PushCAMSession["PushCAMSession · 修改"] {
        dispatch()
        combine()
    }
    class CAMAsyncAFDConnector["CAMAsyncAFDConnector · 修改"] {
        old_cam_pg
        new_cam_pg
        rebuild_session()
    }
    class AsyncCAMGraphStartup["AsyncCAMGraphStartup · 修改"] {
        initialize()
        service_ready()
        协调恢复预热
    }
    class PushRecv["csrc/npu · 修改"] {
        AfdAsyncCombineRecv
        AfdAsyncDispatchRecv
        轮询取消字
    }
    class Native["HCCL / torch.distributed · 复用"] {
        HcclGetHcclBuffer()
        destroy_process_group()
    }
    Recovery ..> CAMSession : 停止提交并写取消字
    Recovery ..> CAMAsyncAFDConnector : 重建
    AFDNPUAttentionModelRunnerV2 --> CAMAsyncAFDConnector
    AsyncNPUFFNModelRunner --> CAMAsyncAFDConnector
    CAMSession <|-- PushCAMSession
    CAMAsyncAFDConnector *-- PushCAMSession
    CAMAsyncAFDConnector *-- AsyncCAMGraphStartup
    CAMAsyncAFDConnector ..> Native : 核验新窗口后销毁旧组
    CAMAsyncAFDConnector ..> PushRecv : F 侧接收
    PushCAMSession ..> PushRecv : A 侧接收
    style RecoveryEndpoints fill:#def5e9,stroke:#278368,color:#07513f
    style AFDConnectManager fill:#def5e9,stroke:#278368,color:#07513f
    style TargetTopology fill:#def5e9,stroke:#278368,color:#07513f
    style AFDRecoveryState fill:#def5e9,stroke:#278368,color:#07513f
    style Recovery fill:#def5e9,stroke:#278368,color:#07513f
    style CAMSession fill:#def5e9,stroke:#278368,color:#07513f
    style AFDConfig fill:#fff0d8,stroke:#c78933,color:#804408
    style AFDNPUAttentionWorker fill:#fff0d8,stroke:#c78933,color:#804408
    style AFDNPUFFNWorker fill:#fff0d8,stroke:#c78933,color:#804408
    style AFDNPUAttentionModelRunnerV2 fill:#fff0d8,stroke:#c78933,color:#804408
    style AsyncNPUFFNModelRunner fill:#fff0d8,stroke:#c78933,color:#804408
    style PushCAMSession fill:#fff0d8,stroke:#c78933,color:#804408
    style CAMAsyncAFDConnector fill:#fff0d8,stroke:#c78933,color:#804408
    style AsyncCAMGraphStartup fill:#fff0d8,stroke:#c78933,color:#804408
    style PushRecv fill:#fff0d8,stroke:#c78933,color:#804408
    style EngineCoreProc fill:#ececff,stroke:#6867c1,color:#43479a
    style Executors fill:#ececff,stroke:#6867c1,color:#43479a
    style ServingApp fill:#eaf0f5,stroke:#94a7b9,color:#35495d
    style NPUWorker fill:#eaf0f5,stroke:#94a7b9,color:#35495d
    style Native fill:#eaf0f5,stroke:#94a7b9,color:#35495d
{{< /mermaid >}}

沿着 `AFDConnectManager` 到 Worker 的调用关系，可以看到恢复分成两步。为了让阻塞中的 Worker 也能接收取消命令，插件需要适配输入线程和 executor。等旧任务退出、主循环恢复，重建就能沿用普通 RPC。两条路径在 Worker 上共用同一份退出记录。

### A、F Worker 如何共享恢复逻辑 {#worker-design-options}

取消和重建之间可能收到重复命令，甚至上一轮的迟到回执。因此，重建前必须确认**本轮取消的正是当前这代会话，且旧任务已经退出**。

[恢复原型][57]把状态和操作放在 `CAMRecoveryWorker` 中，[A Worker][55] 和 [F Worker][56] 共同继承它。这样做可以复用取消顺序，但父类还要处理 F 接收线程的等待和重启。A 侧没有这条线程，真正需要检查的是采样结果拷贝和主机取值是否结束。

提案让两个 Worker 直接继承 `NPUWorker`。每个 Worker 各自保存一份 `AFDRecoveryState` 数据类实例，通过 `recovery.py` 中的两个函数共享取消和重建流程。图中的实心菱形表示持有关系，虚线表示调用关系。

{{< mermaid >}}
classDiagram
    direction TB
    class NPUWorker {
        synchronize_device()
    }
    class AFDNPUAttentionWorker {
        prepare_afd_recovery()
        rebuild_afd_group()
        get_afd_recovery_streams()
        wait_afd_execution_exit()
    }
    class AFDNPUFFNWorker {
        prepare_afd_recovery()
        rebuild_afd_group()
        get_afd_recovery_streams()
        wait_afd_execution_exit()
        start_ffn_server_loop()
    }
    class AFDRecoveryState {
        generation
        change_id
        prepared
        lock
    }
    class Recovery["recovery.py · 公共函数"] {
        prepare_afd_recovery(worker, command, report)
        rebuild_afd_group(worker, target)
    }
    class CAMSession {
        stop_submitting()
        issue_cancel_copy()
    }
    class CAMAsyncAFDConnector {
        rebuild_session()
    }
    NPUWorker <|-- AFDNPUAttentionWorker
    NPUWorker <|-- AFDNPUFFNWorker
    AFDNPUAttentionWorker *-- AFDRecoveryState
    AFDNPUFFNWorker *-- AFDRecoveryState
    AFDNPUAttentionWorker ..> Recovery
    AFDNPUFFNWorker ..> Recovery
    Recovery ..> CAMSession : 取消旧任务
    Recovery ..> CAMAsyncAFDConnector : 重建会话
{{< /mermaid >}}

`recovery.py` 不保存进程级状态。控制线程和执行重建 RPC 的线程都通过 `worker.afd_recovery` 访问同一份记录。把记录留在 Worker 上还有一个好处，替换 CAM 会话时，Worker 仍然知道上一代会话处理过哪轮命令。

公共函数规定[先中止旧任务、再同步设备](#worker-recovery-steps)的顺序。具体检查哪些流、等哪些调用返回，由各自的 Worker 决定。A 负责结束旧输出的等待。F 还要等接收循环退出，并在重建时绑定新会话、重新启动接收线程。

这样做需要两个 Worker 各自保留很短的入口方法，并遵守同一组方法约定。新增一种执行方式时，开发者需要检查它是否带来新的流或后台线程。只要取消和重建的顺序不变，改动就可以留在对应的 Worker 内。

### 命令、回执与线程生命周期 {#worker-control-object}

[原型的 `WorkerChannels`][58] 通过 Unix socket 将前端 Manager 直接连到每个 Worker。新方案仍需要独立线程，但把通知和回执交给 executor 管理。executor 创建 Worker，掌握每个进程的 rank 和 PID，因而也能识别 Worker 重启前发出的迟到回执。

`AFDConnectManager.leave_group()` 通过 `AsyncMPClient.call_utility_all_async()` 发送 `RECOVER`。插件在 `afd_plugin/compat` 中为 [EngineCore][59] 的输入线程安装 AFD 处理器，即使原生 FT 关闭也能独立工作。其他命令沿用原分发逻辑。

- `UniProcExecutor` 在初始化本进程的 Worker 时绑定控制线程，用进程内事件唤醒它。
- `MultiprocExecutor` 在创建子进程前为每个 rank 分配共享状态、唤醒事件和回执句柄。发送方先写入命令序号和会话标识，再触发事件。接收方按序号去重，回执保留到被读取，线程和句柄随 Worker 退出而回收。

`change_id` 在服务间标识一次恢复，`generation` 只标识当前 Worker 的一代 CAM 会话。新 F1 刚启动，本地计数可以和 A0 不同。`RECOVER` 携带 `change_id` 和旧 `generation`。控制线程核对本地会话，避免上一轮的消息取消新会话。executor 按 rank 和 PID 核对回执，经 EngineCore 输出线程交回 Manager。`ACCEPTED` 只表明 Worker 已停止接受旧提交，既不能触发重建，也不会延长[本轮期限](#recovery-deadline)。

本实例在截止时间前收齐 `PREPARED` 且主循环恢复后，`AFDConnectManager.rebuild_group(target)` 通过普通 RPC 调用 Worker 的 `rebuild_afd_group(change_id, generation, host, port, deadline)`。Worker 把参数整理为 `target`，交给 `recovery.rebuild_afd_group(self, target)`。

公共函数持锁核对 `change_id`、`generation` 和 `prepared`。三者都匹配时，先清除 `prepared` 再释放锁，以免重复的 RPC 同时进入建组。Store 会合、窗口分配和线程等待都在锁外执行。重建成功后，Worker 持锁递增 `generation` 并清除本轮标识，随后返回 rank。重建失败时保留本轮标识和实际回收进度，重复命令不能再次启动建组。

主循环还要区分本轮主动取消与其他推理异常。前者结束旧请求并保持暂停，其他异常沿用[原有错误处理][60]。在新路径通过阻塞投递和设备退出测试前，原型的 `attach_afd_control()`、`open_worker_channel()` 和 `WorkerChannels` 仍需保留。

### 启动配置与 Motor 对接

插件需要解除[配置校验][61]对 `change_id`、`addr` 和 `peer_control_addrs` 的绑定。新进程从 `--additional-config` 的 `afd` 子树读取本轮参数，`engine_started()` 开始跟踪进度。迁移后移除 `announce_replacement()`、`register_replacement()`、由 `on_peer_join()` 触发的切换和 `_joined.wait()`。仍使用旧注册消息或旧地址列表的部署应收到明确的协议错误与迁移提示。普通冷启动沿用原配置。

在 [Motor `5d2a14e3`][62] 中，[重启流程][63]会遍历故障实例的 NodeManager，[客户端][64]与[接收端][65]传递 `action` 和可选的 `instance_id`。第 2 节提出的 AFD 拓扑下发、重启时传递 `additional_config` 以及全组就绪判断都需要 Motor 补充。Controller 可从 `EngineRecoveryStrategy` 接入，`NodeManagerApiClient.restart_engine()` 和 `Daemon.restart_engine()` 负责将本轮参数传给目标进程。

## 7. 验证方案 {#acceptance}

[已有双卡用例][66]让接收算子在没有匹配发送的情况下等待，再触发取消。它能覆盖接收轮询，无法回答发送途中对端掉电后，原进程还能否安全使用设备。[上游暂停机制的测试][67]使用 H100 和 NIXL EP。原型的 Linux 多进程通信、Manager 状态转换和 Pull 重新绑定测试也没有覆盖本提案的输入线程分发、流中止和旧窗口回收。以下均为待执行的验证。

### 先在 Linux 上验证并发顺序

| 注入条件 | 通过条件 |
|---|---|
| 分别阻塞 EngineCore 等待输出的位置和 Worker 普通 RPC 线程，覆盖 `uni`、`mp` 及相应调度配置 | 在解除人为阻塞前，每个目标 rank 已收到命令并能回传进度。前端状态查询仍可用。 |
| 让替换进程先启动，重发、乱序发送拓扑，混入错误槽位、旧 PID、过期回执或缺失 rank | 只有授权且匹配的命令生效。同轮只取消和重建一次。缺少成员时不会报告就绪。 |
| 在同一进程中构造两个 Worker，暂停其中一个的设备同步。同步返回后并发投递两次相同的重建 RPC | 两个 Worker 的锁和退出记录相互独立。同步成功前不能重建，成功后只有一次调用能进入建组。A 结束输出等待，F 只重启一次接收线程。 |
| 让结果与切换标记竞争入队，延迟前端发送 | 已完成请求正常结束，流式结果按序交付后只中止一次。占位结果和迟到输出均不发送。 |
| 分别延迟命令送达、流中止、旧线程退出和设备同步，用可控时钟推进时间 | 同轮重试和进度回执不延长期限。任一 rank 报错立即失败，截止时缺少退出回执也判失败。两种情况都不重建、不销毁旧组，迟到回执无效。 |
| 分别暂停在 Store 会合、Python 建组返回、新窗口分配成功处，再令另一个 rank 分配失败 | 前两处保留旧组。取得新窗口的 rank 只销毁自己的旧组一次，替换进程无需销毁。记录各 rank 的实际状态，整组保持暂停。 |

### A3 上的四个故障注入点

发送测试需要能观察到数据已经开始搬运、最终标志尚未发布的时刻。只在请求发出后随机终止进程，可能每次都落在接收等待上，漏掉最需要验证的远端写入。

| 故障时刻 | 需要确认的行为 |
|---|---|
| A0 正在执行 `dispatch_send`，F1 宕机 | A0 能确认发送流已结束或已中止。记录实际执行流、依赖流和运行时错误码。 |
| A0 已进入 `combine_recv`，F1 尚未发布完成标志就宕机 | 接收算子读到取消字退出，或随主流中止。拷贝流和主机等待均解除，切换标记后的输出不再交付。 |
| F0 正在执行 `combine_send`，A0 宕机 | F0 能处理已发出的写回和依赖任务。若无法确认退出，必须报告失败。 |
| F0 长时间等待 `dispatch_recv`，A0 宕机，同时旧 Store 不可用 | F0 在旧接收线程退出后绑定新会话，所有成员可经新 Store 会合。 |

其中，A0 等待 `combine_recv` 的场景要分别在 `uni` 和 `mp` 下测试，覆盖各自支持的同步和异步调度配置。让 `output_copy_stream` 已经开始等主流事件，主机也已进入 `get_output()`，再触发取消。检查两条流和主机的等待能否全部结束，确认未完成的采样结果不会被读取。另做两组对照，分别在尚未提交输出拷贝和拷贝已经完成时触发取消，验证 Worker 不会误中止空闲的拷贝流。

还要故意让一次旧发送滞留在 torch-npu 的主机队列中，检查它能否在流中止后才下发。分别注入流状态未知、中止报错、设备同步报错和调用无响应，确认 Worker 只在能够证明旧任务全部退出时返回 `PREPARED`。设备同步已经阻塞时，另一个线程能否中止相应的流，也需要单独验证。

重建期间记录同卡新旧窗口的地址范围与显存峰值，反复执行恢复和内存再分配，检查地址转换错误、异常写入和句柄泄漏。恢复后核对存活 Worker 的 PID、权重和实例内集合通信，从两个 A 入口分别执行确定性生成，与相同拓扑的冷启动结果比较。正常流量下另测吞吐和延迟，检查是否引入逐层主机同步。

每轮记录 `change_id`、实例、rank、PID、新旧 `generation`、所处阶段和首个错误。Manager 用单调时钟记录从受理拓扑到就绪或失败的总耗时。各进程分别统计命令投递、流中止、主机线程退出、设备同步、建组、窗口分配、旧组销毁和预热耗时。日志保留请求完成与中止数量，省略提示词、模型输入和管理凭据。

Motor 尚未对接时，测试驱动可以向存活服务下发目标拓扑，并用相同的轮次标识和新 Store 启动替换进程。正式联调还要让真实 Controller 经 NodeManager 完成参数传递，验证同机健康槽位不受重启影响，并注入销毁失败和预热结果错误，确认 Motor 不会提前恢复路由。

### 哪些配置可以省去 Worker 控制线程 {#simplify-cancel-path}

每种 executor 和调度配置都需要在 A3 上单独验证。实验保留输入线程的分发逻辑，改由普通 Worker RPC 执行取消，分别记录命令入队、Worker 进入取消方法和 Manager 收到回执的时刻。只有旧输出仍被阻塞时，这三个步骤都能完成，才有依据在对应配置中去掉 Worker 控制线程。

### 何时可以让主循环直接处理取消 {#cancel-bypass-validation}

另一组实验关闭整条取消旁路，重复四种故障注入。若通信后端能像上游 [`nixl_ep`][68] 那样自行限时退出，且原 EngineCore 能接着处理恢复命令、原 Worker 能通过新域的收发校验，取消才可以回到主循环。这项实验还要测量从故障发生到当前推理步返回的时间，确认留给建组和预热的时间是否足够。

## 附录　Pull 与扩缩容的限制 {#pull}

Push 由 A 把输入写到 F，Pull 则由 A 在本地窗口发布输入，F 主动分轮读取。这个差别直接影响 A 何时可以释放窗口。

{{< mermaid >}}
sequenceDiagram
    participant A as A0
    participant F as F1 的 Mega 算子
    A->>A: 写入输入和专家计数，发布 COMMIT 序号
    F->>F: 扫描各 A 的窗口，选中 A0 的批次
    loop 按 F1 工作区容量分轮
        F->>A: 读取本轮所需的输入
        A-->>F: 返回输入行
        F->>F: 执行专家计算
        F->>A: 写回本轮结果
    end
    F->>A: 发布完成标志
    A->>A: 加权合并，窗口可复用
{{< /mermaid >}}

假设此时故障的是 F0。即使 A0 已经停止本地推理，健康的 F1 仍可能在读 A0 上一轮发布的输入。A0 必须保留窗口，直到 F1 的访问结束。Pull 因而需要单独验证 Mega 算子的分轮退出与远端读写。

FULL 模式还要处理已排队的图回放、依赖流和重新捕获。若恢复同时改变 A/F 数量或 rank 范围，专家归属也可能变化，届时需要另行设计权重迁移和流量切换。

[1]: https://github.com/vllm-project/afd-plugin/issues/701
[2]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/csrc/npu/ascend_kernels/afd_async_combine_recv/op_kernel/afd_async_combine_recv.h#L418-L439
[3]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/compat/patches/recovery.py#L44-L72
[4]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/recovery/manager.py#L276-L301
[5]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/recovery/protocol.py#L59-L137
[6]: https://github.com/Ascend/MindIE-Motor/blob/5d2a14e32e573ee67bb525581873b7ca24734965/motor/node_manager/core/services/native_engine/backends/base.py#L115-L146
[7]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/v1/worker/gpu/async_utils.py#L143-L179
[8]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/v1/engine/core.py#L1928-L1955
[9]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/compat/patches/engine_core.py#L430-L453
[10]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/v1/executor/uniproc_executor.py#L32-L48
[11]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/v1/executor/multiproc_executor.py#L1161-L1195
[12]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/v1/executor/multiproc_executor.py#L1130-L1195
[13]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/envs.py#L1972-L1974
[14]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/v1/executor/multiproc_executor.py#L522-L533
[15]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/v1/engine/core.py#L2568-L2579
[16]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/v1/fault_tolerance/engine_core_sentinel.py#L324-L340
[17]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/v1/engine/core.py#L2037-L2061
[18]: https://github.com/vllm-project/vllm-ascend/blob/7dcdb690caf879a17ab07382880d5773f5202e20/vllm_ascend/worker/worker.py#L217-L220
[19]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/v1/engine/core_client.py#L1337-L1344
[20]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/v1/engine/core.py#L2247-L2268
[21]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/recovery/manager.py#L258-L274
[22]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/v1/engine/core.py#L1962-L1972
[23]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/connectors/npu/async_cam_runtime/async_cam_session.py#L135-L168
[24]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/connectors/npu/async_cam.py#L617-L706
[25]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/connectors/npu/async_cam_runtime/async_cam_session.py#L57-L99
[26]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/connectors/npu/async_cam.py#L649-L659
[27]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/connectors/npu/async_cam_runtime/async_cam_session.py#L123-L133
[28]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/csrc/npu/ascend_kernels/afd_async_combine_recv/op_kernel/afd_async_combine_recv.h#L415-L438
[29]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/csrc/npu/ascend_kernels/afd_async_dispatch_recv/op_kernel/afd_async_dispatch_recv.h#L603-L631
[30]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/connectors/npu/async_cam.py#L650-L659
[31]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/csrc/npu/ascend_kernels/afd_async_dispatch_send/op_kernel/afd_async_dispatch_send.h#L257-L286
[32]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/csrc/npu/ascend_kernels/afd_async_dispatch_send/op_kernel/afd_async_dispatch_send.h#L755-L815
[33]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/csrc/npu/ascend_kernels/afd_async_combine_send/op_kernel/afd_async_combine_send.h#L258-L305
[34]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/csrc/npu/pybind/afd_async_bindings.cpp#L229-L239
[35]: https://www.hiascend.com/doc_center/source/zh/CANNCommunityEdition/920beta1/API/runtimeapi/aclcppdevg_03_1997.html
[36]: https://www.hiascend.com/doc_center/source/en/CANNCommunityEdition/910/API/runtimeapi/aclpythondevg_01_1037.html
[37]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/connectors/npu/async_cam_runtime/async_cam_session.py#L64-L99
[38]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/csrc/npu/ascend_kernels/afd_async_combine_send/op_kernel/afd_async_combine_send.h#L53
[39]: https://gitcode.com/cann/hcomm/blob/93ccd587c793678cef8c3603dbbfc6dd0922bf14/src/legacy/ascend910/algorithm/impl/resource_manager/ccl_buffer_manager.cc#L63
[40]: https://gitcode.com/cann/hcomm/blob/93ccd587c793678cef8c3603dbbfc6dd0922bf14/docs/zh/api_ref/comm_mgr_c/data_type_definition/HcclCommConfig.md#L45
[41]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/connectors/npu/async_cam.py#L418-L435
[42]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/distributed/afd_process_group.py#L86
[43]: https://github.com/pytorch/pytorch/blob/v2.10.0/torch/distributed/distributed_c10d.py#L2035
[44]: https://github.com/pytorch/pytorch/blob/v2.10.0/torch/distributed/distributed_c10d.py#L1775
[45]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/connectors/npu/async_cam.py#L349
[46]: https://gitcode.com/cann/hcomm/blob/93ccd587c793678cef8c3603dbbfc6dd0922bf14/src/legacy/ascend910/framework/op_base/src/op_base_host.cc#L1007
[47]: https://gitcode.com/cann/hcomm/blob/93ccd587c793678cef8c3603dbbfc6dd0922bf14/docs/zh/api_ref/comm_opdev/control_plane_api/comms_domain_resource_mgmt/HcclGetHcclBuffer.md#L21
[48]: https://github.com/Ascend/pytorch/blob/v26.2.0-pytorch2.10.0/torch_npu/csrc/distributed/ProcessGroupHCCL.cpp#L1418
[49]: https://gitcode.com/cann/hcomm/blob/93ccd587c793678cef8c3603dbbfc6dd0922bf14/docs/zh/api_ref/comm_mgr_c/HcclCommDestroy.md#L41
[50]: https://www.hiascend.com/doc_center/source/zh/canncommercial/900/API/hcclug/hcclug_000060.html
[51]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/v1/worker/npu/ffn_worker.py#L277-L289
[52]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/v1/worker/npu/recovery.py#L17-L25
[53]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/docs/installation.md#ascend-npu-installation
[54]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/v1/engine/core.py#L2401-L2408
[55]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/v1/worker/npu/attention_worker.py#L41-L48
[56]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/v1/worker/npu/ffn_worker.py#L85-L91
[57]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/v1/worker/npu/recovery.py#L25-L79
[58]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/recovery/ipc.py#L45-L150
[59]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/compat/patches/engine_core.py#L556-L594
[60]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/compat/patches/async_dp_engine.py#L191-L210
[61]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/config.py#L372-L396
[62]: https://github.com/Ascend/MindIE-Motor/blob/5d2a14e32e573ee67bb525581873b7ca24734965/motor/controller/fault_tolerance/engine_recovery/runner.py#L33-L89
[63]: https://github.com/Ascend/MindIE-Motor/blob/5d2a14e32e573ee67bb525581873b7ca24734965/motor/controller/fault_tolerance/strategy/engine_ft/engine_relaunch.py#L256-L287
[64]: https://github.com/Ascend/MindIE-Motor/blob/5d2a14e32e573ee67bb525581873b7ca24734965/motor/controller/api_client/node_manager_api_client.py#L116-L150
[65]: https://github.com/Ascend/MindIE-Motor/blob/5d2a14e32e573ee67bb525581873b7ca24734965/motor/node_manager/api_server/node_manager_api.py#L388-L449
[66]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/tests/npu/test_async_cam_connector.py#L95-L104
[67]: https://github.com/vllm-project/vllm/pull/65200
[68]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/docs/serving/expert_parallel_deployment.md#L556-L571
[69]: https://github.com/vllm-project/vllm-ascend/blob/7dcdb690caf879a17ab07382880d5773f5202e20/vllm_ascend/worker/v2/model_runner.py#L375-L403
[70]: https://github.com/vllm-project/vllm/blob/62d4bc3c7e33b1b6c906e233e6af2d3506c482ca/vllm/v1/worker/gpu/model_runner.py#L2267-L2319
[71]: https://github.com/Ascend/pytorch/blob/v26.2.0-pytorch2.10.0/torch_npu/npu/streams.py#L39-L50
[72]: https://github.com/vllm-project/vllm-ascend/blob/7dcdb690caf879a17ab07382880d5773f5202e20/vllm_ascend/worker/v2/model_runner.py#L1496-L1532
[73]: https://gitcode.com/cann/runtime/blob/a82673852dfb84f0a222313a4de06b978e3261e4/src/runtime/core/src/context/context.cc#L2117
[74]: https://github.com/Ascend/pytorch/blob/v26.2.0-pytorch2.10.0/torch_npu/csrc/core/npu/NPUStream.cpp#L692-L718
[75]: https://github.com/vllm-project/vllm-ascend/blob/7dcdb690caf879a17ab07382880d5773f5202e20/vllm_ascend/worker/worker.py#L1327-L1328
[76]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/config.py#L86-L93
[77]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/recovery/manager.py#L73-L87
[78]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/v1/worker/sentinel/gpu_worker_sentinel.py#L133-L137
[79]: https://github.com/vllm-project/vllm/blob/c1ce83e9243c020d7a1b865d1ca4e1662046ce0b/vllm/v1/executor/multiproc_executor.py#L553-L574
[80]: https://github.com/wy17003/afd-plugin/pull/1
[81]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/recovery/api.py#L55-L118
[82]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/pyproject.toml#L53-L54
[83]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/recovery/manager.py#L140-L159
[84]: https://github.com/wy17003/afd-plugin/blob/7e6af39bc44865b43252baa1078c535ae6ed9a65/afd_plugin/recovery/manager.py#L64-L68
