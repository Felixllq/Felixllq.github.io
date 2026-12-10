---
title: "AFD 独立实例故障恢复：当前实现与待验证问题"
date: 2026-12-08T00:00:00+08:00
lastmod: 2026-12-10
draft: false
tags: ["vLLM", "AFD", "Distributed Systems", "Ascend"]
categories: ["Engineering Notes"]
summary: "在 2A2F 中分别考察 F1 和 A0 故障：存活 worker 怎样停止旧 CAM 会话，谁能确认窗口可释放，以及哪些条件仍需在 Ascend A3 上验证。"
description: "AFD 故障恢复开发状态讨论稿。记录 Push 与 Pull 的设备时序、AFDConnectManager 与 worker 的职责，以及同槽位替换在 A3 上的验收条件。"
---

目前，`afd-plugin` 的恢复开发分支已把 `AFDConnectManager` 接到了实际 A/F worker。目标是：**一个服务故障后，在原槽位启动替换实例；其他服务保留进程、worker PID、模型权重和实例内原生通信组，共同退出旧 CAMWorld，再加入新组。** 当前实现覆盖 TP1、eager 且关闭 microbatching 的部署。每个服务使用单 API 前端，该服务的 worker 位于同一台主机。Push 和 Pull 都已接入；对端硬故障时，已发出的设备传输能否结束，仍待 Ascend A3 验证。

本文记录 2026 年 12 月 10 日 `codex/afd-recovery-and-scaling` 工作树的状态，包含尚未提交的 worker 和算子改动。

## 单个实例故障，哪些 worker 需要保留

以四个独立启动的服务 A0、A1、F0、F1 为例。A 承接推理请求并选择专家，F 计算分配给本地的专家。冷启动时，`dp_rank_offset` 和 `ep_rank_offset` 分别给各 A、F 服务确定角色内的 rank 范围。四个服务的设备 worker 加入同一个跨服务 CAM 通信组，下文称为 **CAMWorld**。每个服务还持有自己的 vLLM 原生通信组。

| 故障实例 | 要保留的服务及其 worker | 故障瞬间可能在做什么 |
|---|---|---|
| F1 | A0、A1、F0 | A0 已经 dispatch，正在等 F1 的 combine 完成标志。F0 可能空闲等下一批，也可能还在处理 A0 当前批。 |
| A0 | A1、F0、F1 | F 可能正在读 A0 的输入，或向 A0 写回结果。若 A0 同时承载旧 CAM Store，存活成员还会失去旧 Store。 |

恢复操作涉及所有存活服务。即使 A1 当时没有请求，它的 worker 也持有旧组和旧窗口，必须参加本轮切换。

## 一层 MoE 在 Push 和 Pull 上怎样执行

两张图各取一个 A worker 和一个 F worker。host 向本地 NPU 的箭头表示下发算子；跨 NPU 的箭头表示访问通信窗口。实际有多个 F 时，A 的 combine 要等各 F 的完成标志。

### Push 时序：A 把输入推到 F

{{< mermaid >}}
sequenceDiagram
    participant AH as A0 host
    participant A as A0 NPU
    participant F as F1 NPU
    participant FH as F1 host
    FH->>F: 下发 dispatch_recv
    Note over F: 在 F1 本地窗口等输入
    AH->>A: 下发 dispatch_send
    A->>F: 写入 token、路由元数据和就绪标志
    F->>F: 取出输入、专家计数和层号
    AH->>A: 下发 combine_recv
    Note over A: 在 A0 本地窗口等各 F 完成
    FH->>F: 下发专家计算 W13、激活、W2
    FH->>F: 下发 combine_send
    F->>A: 写回专家结果，最后写完成标志
    A->>A: 按原 token 和 top-k 权重合并
{{< /mermaid >}}

如果 F1 在专家计算中宕机，A0 的发送可能早已完成，卡住的是 `combine_recv`。反过来，如果 A0 在 F1 计算完成后宕机，F1 可能已经下发了 `combine_send`，此时要处理的是一次指向故障设备的写操作。这两种状态需要分别注入故障。

### Pull 时序：A 发布输入，F 主动来取

{{< mermaid >}}
sequenceDiagram
    participant AH as A0 host
    participant A as A0 NPU
    participant F as F1 NPU
    participant FH as F1 host
    FH->>F: 下发 afd_mega_moe_pull_native
    Note over F: 扫描各 A 的窗口，选择已发布的批次
    AH->>A: 下发 afd_mega_dispatch_send
    A->>A: 写本地输入和专家计数，最后发布 COMMIT 序号
    AH->>A: 下发 afd_mega_combine_recv
    loop 按 F1 工作区容量分轮
        F->>A: 从 A0 窗口发起远程读
        A-->>F: 返回本轮专家所需的输入行
        F->>F: 在 Mega 算子内完成专家计算
        F->>A: 将本轮结果写回 A0
    end
    F->>A: 最后一轮结束，写完成标志
    A->>A: 加权合并，本批窗口可复用
{{< /mermaid >}}

Pull 改变了输入搬运的发起方，结果仍由 F 写回 A。假设故障的是同组的另一个成员，A0 已经收到了取消命令，而 F1 的 Mega 仍在读 A0 已发布的输入。**A0 可以停止推理，但必须保留这块窗口，直到 F1 的访问也结束。**

## Manager 怎样通知已经阻塞的 worker

{{< mermaid >}}
classDiagram
    direction TB

    class AFDAsyncLLM
    class AFDConnectManager {
        +on_peer_join(registration)
        +on_topology(target)
        +leave_group()
        +rebuild_group(target)
    }
    class EngineCore
    class AFDNPUAttentionWorker
    class AFDNPUFFNWorker
    class AFDNPUAttentionModelRunnerV2
    class AsyncNPUFFNModelRunner
    class CAMAsyncAFDConnector

    AFDAsyncLLM *-- AFDConnectManager : 每个服务持有一个 Manager

    AFDConnectManager ..> AFDNPUAttentionWorker : 本地 IPC 通知取消
    AFDConnectManager ..> AFDNPUFFNWorker : 本地 IPC 通知取消

    AFDConnectManager --> EngineCore : 下发清理和重建命令
    EngineCore --> AFDNPUAttentionWorker : A 服务的 worker RPC
    EngineCore --> AFDNPUFFNWorker : F 服务的 worker RPC

    AFDNPUAttentionWorker *-- AFDNPUAttentionModelRunnerV2
    AFDNPUFFNWorker *-- AsyncNPUFFNModelRunner
    AFDNPUAttentionModelRunnerV2 --> CAMAsyncAFDConnector : 持有本 rank 的会话
    AsyncNPUFFNModelRunner --> CAMAsyncAFDConnector : 持有本 rank 的会话
{{< /mermaid >}}

每个服务有自己的 Manager。服务启动时，Manager 通过常规 worker RPC 建立本地 Unix socket 通道。发生故障后，即使执行线程卡在一次接收上，worker 的独立控制线程仍有路径接收 `CANCEL(change_id, generation)`，并在单独的 NPU stream 上写入本地取消标志。EngineCore 这条路径负责 A 的请求清理、调度暂停和后续 worker 重建 RPC。算子能否观察到取消，要由设备侧验证。

**一轮替换由 Launcher 协调。** Launcher 暂停外部流量、隔离旧实例及其设备，并把本轮标识、存活服务地址和新的 Store 地址交给替换实例。新 A 或 F 在引擎启动前，主动向各存活服务已有的 HTTP 端口发送 `POST /afd/topology`。存活端通过 `on_peer_join(registration)` 接受注册并异步切换；Launcher 也可以先通过 `on_topology(target)` 下发完整目标拓扑。注册 ACK 只表示对方接受了这一轮，此时新实例自己的 HTTP 服务可以尚未启动。

| 可以观察到的状态 | 可以据此确认什么 |
|---|---|
| Worker 回复 `ACCEPTED` | 该 worker 已关闭旧代 CAM 操作的提交入口，先前下发的设备操作可能仍在运行。 |
| Worker 回复 `QUIESCED` | 该 worker 已完成本地设备同步和协议状态检查；在 F 侧，旧接收线程也已退出。其他成员仍须分别确认。 |
| 服务轮次 `pending → ready / failed` | 通过现有服务端口的 `GET /afd/changes/{change_id}` 查询。存活服务在本地各 rank 完成退出、重建和就绪检查后报告 `ready`；worker 报错或整轮超时会使该服务进入 `failed`。Launcher 汇总目标服务状态后决定何时恢复流量。 |

## 存活 worker 怎样退出旧 CAMWorld

### 第一步：停止提交和中止旧请求

各存活 A 的 Manager 关闭推理准入，中止旧请求并暂停调度，同时通过本地 IPC 取消旧会话。旧请求按中止处理，取消过程中产生的占位输出不会作为成功结果交付。各存活 F 关闭旧代提交入口，停止发起新的接收或 Mega 事务。Pull 的正常关闭还会检查旧 Store 上的退出状态，恢复模式把这项观察放在独立线程中，避免一次阻塞的 Store 查询占住 F 的接收线程。

### 第二步：让已经下发的操作结束

| 故障方向 | Push 当前的退出路径 | Pull 当前的退出路径 |
|---|---|---|
| **F1 故障，保留 A0、A1、F0** | A 的 combine 等待循环和空闲 F0 的 dispatch 接收循环都可观察取消。若 F0 已经发起计算或写回，仍要等本地设备操作结束。 | A 可以因本地取消退出对 F1 完成标志的等待。空闲 F0 可以退出扫描；活跃 F0 要完成当前分轮已经发出的读写，在发布完成标志或进入下一轮前检查取消。这段时间 A 保留已发布的源窗口。 |
| **A0 故障，保留 A1、F0、F1** | 空闲 F 可以退出接收。最难的情形是 F 已经把结果写向 A0：关闭提交入口只能阻止后续操作，存活 F 仍需确认这笔写操作已结束。A1 也要取消自己在旧组的请求。 | F 可以停止扫描旧来源。如果已选中 A0，当前分轮可能正在读 A0 或向它写回。只有这些访问返回，Mega 才能走到分轮边界退出。即便旧 Store 随 A0 消失，存活 worker 仍通过本地 IPC 收取取消。 |

这里有一个直接决定方案能否成立的硬件问题：**如果故障发生在远程传输已经发出之后，这笔传输会完成、返回可处理的错误，还是一直阻塞？** 已写入设备的取消标志只能在算子再次执行检查时生效。如果算子卡在传输里，Manager 的超时只会结束本轮等待，不能证明设备已经停下来。

### 第三步：确认旧窗口可释放，再原地重建

`leave_group()` 收齐本服务的 `QUIESCED` 后，worker 继续持有旧组和窗口。`rebuild_group(target)` 通过 EngineCore 向各本地 worker 下发重建命令。存活 rank 只能在本地静止后进入新 Store；替换 rank 则从启动参数加入。**退出旧组依赖两个条件同时成立：Launcher 已隔离故障成员，且所有目标 rank 已在新 Store 发布启动信息。** 前者排除旧故障设备继续访问窗口，后者让各存活成员确认其他存活 rank 也已走过本地退出步骤。

到达这个会合点后，worker 才销毁旧 CAM 通信组、释放旧会话并加入新组。固定槽位下，存活 F 的专家归属不变，可复用已加载的权重；Pull 还需把 Mega 执行器重新绑定到新状态张量和 HCCL 组。F 重启接收，各 A 实际完成一次 dispatch/combine 预热。若无法确认旧窗口已安全退出，相关资源继续保留，本轮记为 `failed`，推理入口保持关闭。

## 已有证据与 A3 验收计划

本地已跑通 Manager 状态迁移、Linux 多进程 IPC、Pull 的提交门控、状态检查和 Mega 重新绑定。已有 A3 双卡用例覆盖 Push 两端阻塞接收，以及 Pull 空闲扫描和活跃多轮事务；活跃用例要求先观察到设备分轮游标前进，再触发取消。**本轮新增的 CANN 算子尚未在 A3 编译运行，双卡用例和以下四服务硬故障场景均待实测。**

| 在 A3 上注入的故障 | 要拿到的证据 |
|---|---|
| F1 已收到 dispatch，在 combine 写回前终止 F1 | A0 能结束等待，旧请求向调用方返回中止。A0、A1、F0 保留原服务和 worker PID。 |
| F 正向 A0 写回，或 Mega 正从 A0 远程读取时终止 A0；同时覆盖旧 Store 随 A0 消失 | 记录每个存活 F 最后一次设备访问、接收线程退出及 `QUIESCED` 的顺序。验证 IPC 仍可达，且窗口释放晚于所有相关访问的结束。 |
| 传输失去响应，或运行时报告设备错误 | 记录运行时错误和设备同步结果。能安全中止时，验证原设备和实例内原生组可继续使用；无法确认时，核对本轮为 `failed`、准入关闭且未提前释放窗口。 |

两个方向共用同一个成功标准：对照故障前后的 PID 和存活 F 的专家权重，在原生组上完成一次集合通信，并在新 CAMWorld 上从两个 A 入口发出确定性请求，比较输出与同拓扑冷启动基线。只看到新成员注册成功，还不能据此判定原设备可复用。

后续算子工作取决于实测卡在哪一步。如果某类在途传输到不了协作取消点，需要确认运行时是否提供可限于旧任务或旧通信组的中止能力，以及中止后设备能否继续工作。FULL 模式还要处理已排队的 graph replay 及后续算子，确认旧图退出后才能释放窗口。扩缩容则另有 rank 范围变化和专家重新分片问题，存活 F 需要按目标拓扑判断哪些权重应当重载。
