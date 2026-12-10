---
title: "EPD 分离部署与路由调研（一）：vLLM / vLLM Ascend 部署形态"
date: 2026-12-09T00:00:00+08:00
draft: false
tags: ["vLLM", "vLLM Ascend", "EPD", "PD Disaggregation", "Ascend"]
categories: ["Engineering Notes"]
summary: "从单机、分布式并行到 P/D、E/PD、E/P/D 分离，梳理 vLLM 与 vLLM Ascend 当前部署形态、启动方式、Connector 和 Proxy 的职责，以及 main 分支文档里的支持边界。"
description: "基于固定 commit 的 vLLM、vLLM Ascend 与 llm-d-router 官方文档和示例，记录单节点、多节点、DP/EP、P/D 与 EPD 分离部署方式，并区分上游能力、Ascend 适配和示例级支持。"
---

这篇文章是 EPD 分离部署与路由调研的第一部分，先回答两个问题：**vLLM / vLLM Ascend 现在有哪些部署形态？每种形态怎样启动？** 路由策略和 llm-d-router 的实现放到下一篇。

调研基线是 2026-12-09 fetch 到的以下提交。`main` 描述的是开发分支现状，不等同于任何一个稳定 release 的支持承诺。

| 仓库 | 固定提交 |
|---|---|
| vllm-project/vllm | [`22a9260702`](https://github.com/vllm-project/vllm/commit/22a9260702e375f710f50821734934a5a1dcd3c0) |
| vllm-project/vllm-ascend | [`227a21b45a`](https://github.com/vllm-project/vllm-ascend/commit/227a21b45a32b4c4946bb0ec79702a68cc3b5883) |
| llm-d/llm-d-router | [`30bddf5936`](https://github.com/llm-d/llm-d-router/commit/30bddf59367ab64f5d7edd82a17d1253a218c2c9) |

## 结论先行：部署形态不是一个单轴列表

我把它拆成四个可以组合的选择：

1. **调用方式**：Python 离线推理，或 `vllm serve` 在线服务。
2. **单个引擎如何占卡**：单卡、TP、PP、DP、EP，以及 Context Parallel 等并行方式。
3. **请求阶段是否拆到不同实例**：EPD 合设、P/D、E/PD、E/P/D。
4. **谁来编排**：手工多进程、Docker、Ray、Kubernetes、MindIE Motor、Kthena，或带路由能力的 llm-d。

因此，“多节点”“EP”“P/D 分离”不是三个互斥选项。一套 DeepSeek 服务完全可以同时是**多节点、DP+EP、P/D 分离**，再由外部 Proxy 或 Router 接流。

### EPD 里的 E 是 Encode，不是 Expert Parallel

按照 [llm-d-router 的拓扑定义][router-disaggregation]，E、P、D 分别表示 Encode、Prefill、Decode。E 只处理图像、视频、音频等多模态输入；纯文本请求不需要 E 阶段。

{{< mermaid >}}
flowchart LR
    A["EPD 合设<br/>Encode + Prefill + Decode<br/>一个 vLLM 实例"]
    B1["Encode + Prefill"] -->|"KV Cache"| B2["Decode"]
    C1["Encode"] -->|"Encoder Embeddings"| C2["Prefill + Decode"]
    D1["Encode"] -->|"Encoder Embeddings"| D2["Prefill"] -->|"KV Cache"| D3["Decode"]
{{< /mermaid >}}

对应关系如下。斜杠表示实例边界，例如 `E/PD` 是 E 一个实例，P 和 D 合在另一个实例。

| 阶段拓扑 | 请求实际经过的实例 | 实例间传输 | 当前定位 |
|---|---|---|---|
| **EPD 合设** | E+P+D | 无跨实例阶段传输 | 默认形态；文本模型可理解为 P+D 合设 |
| **P/D**，也可写成 **EP/D** | E+P → D | KV Cache | vLLM Ascend 标记为 Functional，支持 xPyD |
| **E/PD** | E → P+D | Encoder Cache / Embeddings | 多模态 Encode 分离；仍在活跃开发 |
| **E/P/D** | E → P → D | E→P 传 Embeddings，P→D 传 KV Cache | 完整三阶段分离；仍在活跃开发 |

这里有两个 Transport 配置，不能混用：

- `--ec-transfer-config`：传多模态编码结果，E→P 或 E→PD。
- `--kv-transfer-config`：传语言模型 KV Cache，P→D。

Proxy / Router 负责选择实例并串联请求，**它本身不是 Embedding 或 KV 的数据面**。真正搬运数据的是 EC/KV Connector。

### 当前部署形态速览

| 部署形态 | 典型启动方式 | vLLM | vLLM Ascend 当前文档 |
|---|---|---|---|
| 离线批式推理 | Python `LLM(...)` | 支持 | 支持 |
| 单卡在线服务 | `vllm serve MODEL` | 支持 | 支持 |
| 单机多卡、单模型副本 | TP，必要时 PP；默认 multiprocessing | 支持 | TP、PP 均为 Functional，PP 仍取决于模型实现 |
| 多节点、单模型副本 | MP 的 head/headless，或 Ray | 支持 | 有 MP、Ray 教程 |
| 多 DP 副本 | 内部、混合或外部负载均衡 | 支持 | DP 为 Functional；仍须查具体模型和组合矩阵 |
| MoE 大规模 EP | DP/TP + `--enable-expert-parallel` | 支持 | EP 为 Functional，可与 P/D 组合 |
| P/D 分离 | P/D 各自 `vllm serve` + KV Connector + Proxy/Router | 上游文档仍标 Experimental | Functional，xPyD；有单机、多节点 Mooncake 教程 |
| E/PD、E/P/D | 各角色实例 + EC Connector；全分离再加 KV Connector + Proxy/Router | 有示例和集成脚本 | 有 ECExample 与 ECMooncake 两条示例路径 |
| PD 合设、多实例共享 KV | 多个完整实例 + KV Store | 取决于 Connector | 有 Mooncake 多实例教程；**这不是 P/D 分离** |

## 1. 最基础形态：离线推理与在线合设服务

### 1.1 准备环境

[vLLM Ascend Quick Start][ascend-quickstart] 推荐使用与硬件匹配的预构建镜像。镜像内包含校验过的 CANN、PyTorch、TorchNPU、vLLM 和 vLLM Ascend。宿主机需要先安装 Ascend Docker Runtime，并确认：

```bash
docker info --format 'default={{.DefaultRuntime}}'
# 期望：default=ascend
```

A2 单卡的最小容器骨架如下。`<RELEASE>` 要替换为实际版本，而不是直接照抄变量模板。

```bash
export IMAGE=quay.io/ascend/vllm-ascend:<RELEASE>
export MODEL_CACHE="$HOME/.cache"

docker run --rm \
  --name vllm-ascend \
  --shm-size=1g \
  -e ASCEND_VISIBLE_DEVICES=0 \
  -v "$MODEL_CACHE:/root/.cache" \
  -p 8000:8000 \
  -it "$IMAGE" bash
```

A3 镜像标签带 `-a3`。还要注意 [A3 的 dual-DIE 设备映射][ascend-a3-container]：官方示例中 `ASCEND_VISIBLE_DEVICES=0-1` 选择的是一颗双 DIE NPU，不是两颗独立 NPU。

这里有两层设备变量：

| 设置 | 作用域 |
|---|---|
| `ASCEND_VISIBLE_DEVICES` | Ascend Docker Runtime 用它决定哪些设备进入容器 |
| `ASCEND_RT_VISIBLE_DEVICES` | 限制某个 vLLM 进程可见的 NPU |
| `--device-ids` | 选择 multiprocessing Worker 使用的设备；若设置了可见设备列表，这里的整数是**列表下标**，不是宿主机物理 ID |

`--tensor-parallel-size` 只决定 Worker 数，不负责选中某几张卡。Ray 模式下 `--device-ids` 不生效，由 Ray placement group 分配资源。这些规则见 [NPU Device Selection][ascend-device-selection]。

### 1.2 离线推理

离线方式不暴露 OpenAI HTTP 服务，适合批量任务和最小正确性验证：

```python
from vllm import LLM, SamplingParams

llm = LLM(model="Qwen/Qwen3-0.6B")
outputs = llm.generate(
    ["Hello, my name is", "The future of AI is"],
    SamplingParams(temperature=0.0, max_tokens=32),
)
for output in outputs:
    print(output.outputs[0].text)
```

官方示例使用下面的启动方式：

```bash
VLLM_WORKER_MULTIPROC_METHOD=spawn python3 example.py
```

### 1.3 在线服务

在线方式启动一个合设实例，Encode（若为多模态模型）、Prefill、Decode 都在这一个服务内完成：

```bash
vllm serve Qwen/Qwen3-0.6B
curl --fail http://localhost:8000/v1/models
```

后续所有分布式与分离部署，本质上仍是在组合一个或多个 `vllm serve` 实例。

## 2. 单个服务如何扩展：TP、PP、DP、EP

### 2.1 单机多卡：优先 TP，按需 PP

模型放不进单卡、但能放进一台机器时，上游 [Parallelism and Scaling][vllm-parallelism] 建议先用 TP：

```bash
ASCEND_RT_VISIBLE_DEVICES=0,1,2,3 vllm serve /path/to/model \
  --tensor-parallel-size 4
```

PP 按层切分模型，每个 PP stage 可以包含一个 TP group。一个不含 DP 的模型副本，所需 Worker 数可理解为 `TP × PP`。vLLM Ascend 的 [PP 指南][ascend-pp]给了两个建议：

- 模型能用单机 TP 放下时，先以 TP-only 为基线；PP 会引入 stage 间激活传输和流水线气泡。
- 跨节点时，通常把高频 TP 集合通信留在节点内，用 PP 连接不同节点。

PP 不是纯 CLI 层面的无条件能力。模型实现必须支持 `SupportsPP`，还要查 vLLM Ascend 的模型矩阵与特性组合矩阵。

### 2.2 多节点：Multiprocessing 或 Ray

**Multiprocessing（MP）**不需要先建 Ray 集群，但每个节点都要启动命令。下面是官方 PP 指南中的两节点、每节点 8 卡、TP8 PP2 骨架。

头节点：

```bash
vllm serve /path/to/model \
  --distributed-executor-backend mp \
  --tensor-parallel-size 8 \
  --pipeline-parallel-size 2 \
  --nnodes 2 --node-rank 0 \
  --master-addr <HEAD_NODE_IP> \
  --master-port <MASTER_PORT>
```

工作节点：

```bash
vllm serve /path/to/model \
  --distributed-executor-backend mp \
  --tensor-parallel-size 8 \
  --pipeline-parallel-size 2 \
  --nnodes 2 --node-rank 1 \
  --master-addr <HEAD_NODE_IP> \
  --master-port <MASTER_PORT> \
  --headless
```

只有头节点暴露 API。各节点的软件、模型、TP/PP 和通信配置必须一致，并提前检查 HCCL 网络。

**Ray**先启动 head/worker 集群，再由一条 `vllm serve` 命令使用整个集群：

```bash
# head
ray start --head

# worker
ray start --address='<HEAD_NODE_IP>:6379' --node-ip-address='<WORKER_NODE_IP>'

# 在 head 上启动两节点 TP8 PP2 服务
vllm serve /path/to/model \
  --distributed-executor-backend ray \
  --tensor-parallel-size 8 \
  --pipeline-parallel-size 2
```

Ascend 的 [Ray 教程][ascend-ray]还要求在 `ray start` **之前**设置 `ASCEND_RT_VISIBLE_DEVICES`、HCCL 和网卡环境变量；之后改当前 shell 不会重配已运行的 Ray 集群。

### 2.3 多副本 DP：三种负载均衡位置

上游 [Data Parallel Deployment][vllm-dp] 将在线 DP 分成三类：

| 模式 | API 入口与调度位置 | 部署要点 |
|---|---|---|
| Internal LB | 一个入口，API Server 在本地 DP rank 间调度 | `--data-parallel-size N`；跨节点时配置 local size 和 start rank |
| Hybrid LB | 每节点一个入口，先由上游 LB 选节点，再在节点内选 rank | 增加 `--data-parallel-hybrid-lb`，各节点不能是 `--headless` |
| External LB | 每个 rank/实例一个入口，外部 Router 调度 | 非 MoE 可直接启动多个完全独立实例；MoE DP+EP 仍有跨 rank 协调 |

单机 DP4、每个副本 TP2 的例子：

```bash
vllm serve "$MODEL" \
  --data-parallel-size 4 \
  --tensor-parallel-size 2
```

它需要 8 个设备。`--max-num-seqs` 按 DP rank 生效，而入口排队限制按整个 Server 生效，做容量规划时不能把两者都当成全局值。

Ascend 的特性矩阵把 DP 标为 Functional，但这不等于所有模型、图模式和 Connector 组合都已验证。尤其不要直接把上游 CUDA/DeepEP 的启动参数当成 Ascend 通用配置；应以对应模型的 Ascend 教程和当前特性矩阵为准。

### 2.4 MoE EP：模型内部并行，不是请求阶段拆分

[Expert Parallel Deployment][vllm-ep] 中，EP 把 MoE Expert 分布到不同设备。启用方式是：

```bash
vllm serve "$MODEL" \
  --tensor-parallel-size 1 \
  --data-parallel-size 8 \
  --enable-expert-parallel
```

在该模型中 `EP_SIZE = TP_SIZE × DP_SIZE`。Attention 可以按 DP 复制、按 TP 切分，而 Expert 在 EP group 内切分。

这与 EPD 的 E 完全无关：

- **EP**发生在模型的一次 Forward 内，是设备间的 Expert Dispatch/Combine。
- **Encode 分离**发生在一次请求的处理阶段之间，是实例间的 Embedding 传输。
- 二者可以组合。vLLM Ascend 的 [大规模 EP 指南][ascend-large-ep]和[多节点 PD 教程][ascend-pd-multi]都把 EP 放进了 P/D 部署。

## 3. P/D 分离：xPyD 怎样部署

### 3.1 拓扑与职责

[P/D 设计文档][ascend-pd-design]将 Prefill 和 Decode 放进不同 vLLM 实例，使两侧可以使用不同的 TP、DP、EP 和实例数量，分别优化 TTFT 与 TPOT/ITL。上游文档同时明确提醒：**P/D 分离并不天然提高总吞吐量**，它首先解决的是阶段干扰、尾延迟和独立调优问题。

一个实例可以由多卡甚至多节点组成。因此，多节点教程中的 **2P1D 使用四台 A3 服务器**并不矛盾：两个 P 实例各占一台，一个 D 实例跨两台；P/D 数量是服务实例数，不是物理机数。

Ascend 官方当前给出两类入门拓扑：

| 教程 | 示例模型 | 拓扑 | 重点 |
|---|---|---|---|
| [单机 P/D][ascend-pd-single] | Qwen2.5-VL-7B-Instruct | 一台 A2 上 1P1D，也可增加 P | 同机不同 NPU、端口和 KV role |
| [多节点 P/D][ascend-pd-multi] | DeepSeek-R1-W8A8 | 四台 A3 上 2P1D | 多节点实例、EP、RoCE/HCCS、跨节点 KV |

### 3.2 单机 1P1D 命令骨架

下面保留官方示例的关键配置，删去模型长度等调优参数。`MODEL` 指向 Qwen2.5-VL-7B-Instruct，P 使用 NPU 0，D 使用 NPU 1。

**Prefill：KV producer**

```bash
export ASCEND_RT_VISIBLE_DEVICES=0
export HCCL_IF_IP=192.0.0.1
export GLOO_SOCKET_IFNAME=eth0
export TP_SOCKET_IFNAME=eth0

vllm serve "$MODEL" \
  --host 0.0.0.0 --port 13700 \
  --served-model-name qwen25vl \
  --no-enable-prefix-caching \
  --tensor-parallel-size 1 \
  --kv-transfer-config '{
    "kv_connector": "MooncakeConnectorV1",
    "kv_role": "kv_producer",
    "kv_port": "30000",
    "kv_connector_extra_config": {
      "prefill": {"dp_size": 1, "tp_size": 1},
      "decode":  {"dp_size": 1, "tp_size": 1}
    }
  }'
```

**Decode：KV consumer**

```bash
export ASCEND_RT_VISIBLE_DEVICES=1
export HCCL_IF_IP=192.0.0.1
export GLOO_SOCKET_IFNAME=eth0
export TP_SOCKET_IFNAME=eth0

vllm serve "$MODEL" \
  --host 0.0.0.0 --port 13701 \
  --served-model-name qwen25vl \
  --no-enable-prefix-caching \
  --tensor-parallel-size 1 \
  --kv-transfer-config '{
    "kv_connector": "MooncakeConnectorV1",
    "kv_role": "kv_consumer",
    "kv_port": "30100",
    "kv_connector_extra_config": {
      "prefill": {"dp_size": 1, "tp_size": 1},
      "decode":  {"dp_size": 1, "tp_size": 1}
    }
  }'
```

**Proxy：对客户端暴露一个入口**

```bash
export VLLM_ASCEND_ROOT=/path/to/vllm-ascend
python "$VLLM_ASCEND_ROOT/examples/disaggregated_prefill_v1/load_balance_proxy_server_example.py" \
  --host 192.0.0.1 --port 8080 \
  --prefiller-hosts 192.0.0.1 --prefiller-ports 13700 \
  --decoder-hosts 192.0.0.1 --decoder-ports 13701
```

实际部署前还要完成官方教程中的 Mooncake 安装/版本匹配、`/etc/hccn.conf`、NPU 网络与 TLS 检查。这里的关键不是把三个进程启动起来，而是理解：

1. P、D 都是独立的 OpenAI Server，但客户端只访问 Proxy。
2. Proxy 选择 P 和 D，并在请求中协调 KV 传输；它不是普通的一层 HTTP 反向代理。
3. 同机 P/D 必须使用不相交的设备和不同端口；P/D 的 TP/DP 拓扑通过 Connector 元数据匹配。
4. 示例 Proxy 只暴露 `/v1/completions` 与 `/v1/chat/completions`。后端即使支持 `/v1/responses`、`/v1/messages`，经过这个 Proxy 也不会自动获得这些 API。
5. Ascend [特性组合矩阵][ascend-feature-matrix]当前注明：PP 可用于 Prefill 节点，Decode 节点必须为 PP1。其他组合也应逐项查矩阵，而不是从单项 Functional 推出组合可用。

多节点部署是在同一骨架上扩展：每个角色启动自己的多节点引擎，P 侧配置 `kv_producer`，D 侧配置 `kv_consumer`，Proxy 注册所有 P/D 实例入口。2P1D 就注册两个 P 和一个 D，而不是把四台物理机分别当成四个独立 P/D 角色。

## 4. EPD 分离：在 P/D 之外再拆 Encode

### 4.1 上游通用示例

上游 [Disaggregated Encoder][vllm-epd] 已给出两条拓扑：

- **1E1PD**：E 独立，P+D 合设。
- **1E1P1D**：E、P、D 各自独立。

示例目录中的 [`disagg_epd_proxy.py`][vllm-epd-example] 负责把请求串起来。`ECExampleConnector` 用文件系统目录保存 Encoder Cache，适合功能验证；P→D 示例使用 `NixlConnector`。若跨主机使用文件系统 Connector，`shared_storage_path` 必须真正指向各方可访问的共享存储，不能只是不同机器上同名的本地目录。

通用示例对 Encoder 实例列出了 `--enforce-eager`、`--disable-prefix-caching`、较大的 `--max-num-batched-tokens` 等要求，并提供可选的 `--mm-encoder-only` 来跳过语言模型加载。这些要求应以所选 Connector 和对应版本的示例为准，不能机械套到所有后端。

### 4.2 vLLM Ascend 有两条示例路径

| 路径 | E→P/PD | P→D | Proxy | 适用边界 |
|---|---|---|---|---|
| [Ascend EPD 示例][ascend-epd-example] | `ECExampleConnector`，文件目录 | 1E1P1D 示例使用 `MooncakeLayerwiseConnector` | Ascend `epd_load_balance_proxy_layerwise_server_example.py` | 给出 1E1PD、1E1P1D 的 Qwen3-VL-8B 启动脚本 |
| [Ascend ECMooncake 指南][ascend-epd-mooncake] | `ECMooncakeConnector`，Ascend Direct | 若继续拆 P/D，再单独配置 KV Connector | 上游 `disagg_epd_proxy.py` | 给出 1E1PD、2E1PD、PD 侧 TP/DP，以及可选 Mooncake Store |

第二条路径是当前更完整的 Ascend 数据传输指南，支持：

- **A2**：EC Embedding 走 Ascend Direct RoCE。
- **A3**：EC 可在支持的 HCCS 域内传输；可选 Store 使用 FabricMem，也可在验证网络后使用 RoCE。
- **可选跨 Encoder 缓存**：E 侧将编码结果发布到 Mooncake Store；Store 是共享缓存，不负责转发 Proxy 请求。

这两份文档存在明显的新旧口径差异：旧示例仍写着“未来支持 Mooncake 和 SHM”，同一提交下的 ECMooncake 用户指南已经给出完整部署命令。因此我会把后者视为主分支当前路径，但实际落地仍要固定一套相互匹配的 vLLM、vLLM Ascend、CANN、Mooncake 版本，不能只升级其中一份文档对应的代码。

### 4.3 1E1PD：ECMooncake 的最小结构

E 和 PD 使用同一模型，但角色配置不同。

**Encoder producer 的关键参数：**

```bash
ASCEND_RT_VISIBLE_DEVICES=0 vllm serve "$MODEL" \
  --host 0.0.0.0 --port 19534 \
  --enable-request-id-headers \
  --ec-transfer-config '{
    "ec_connector": "ECMooncakeConnector",
    "ec_role": "ec_producer",
    "ec_buffer_device": "npu",
    "ec_buffer_size": 134217728,
    "ec_connector_extra_config": {"mooncake_protocol": "ascend"}
  }'
```

**PD consumer 的关键参数：**

```bash
ASCEND_RT_VISIBLE_DEVICES=1 vllm serve "$MODEL" \
  --host 0.0.0.0 --port 19537 \
  --enable-mm-embeds \
  --enable-request-id-headers \
  --ec-transfer-config '{
    "ec_connector": "ECMooncakeConnector",
    "ec_role": "ec_consumer",
    "ec_ip": "127.0.0.1",
    "ec_port": 19019,
    "ec_buffer_device": "npu",
    "ec_buffer_size": 268435456,
    "ec_connector_extra_config": {"mooncake_protocol": "ascend"}
  }'
```

**上游 EPD Proxy：**

```bash
export VLLM_ROOT=/path/to/vllm
python "$VLLM_ROOT/examples/disaggregated/disaggregated_encoder/disagg_epd_proxy.py" \
  --host 0.0.0.0 --port 10002 \
  --encode-servers-urls http://127.0.0.1:19534 \
  --prefill-servers-urls disable \
  --decode-servers-urls http://127.0.0.1:19537 \
  --ec-consumer-zmq-addrs tcp://127.0.0.1:19019
```

`--prefill-servers-urls disable` 表示没有独立 P，请求走 E→PD。这里还有三类不同地址：

| 地址 | 用途 |
|---|---|
| E/PD 的 HTTP 端口 | OpenAI 风格请求与响应 |
| PD 的 `ec_ip:ec_port` | ZMQ 控制面：预留接收空间、交换传输地址 |
| Mooncake transport endpoint | 真正传输 Embedding 的数据面 |

一次多模态请求可以概括为：Proxy 先让 E 编码，E 返回元数据；Proxy 将元数据请求发给 PD；E 与 PD 通过 EC Connector 协调并传输 Embedding；PD 完成 Prefill 和 Decode。

当前约束需要原样保留：

- **E producer 必须 TP=1、PP=1、DP=1**。增加编码能力时启动独立 E 实例，而不是给 E 开 TP/DP。
- PD 可以使用 TP/DP，但每个 DP 副本都有对应 EC 控制地址。请求与 Embedding 必须落到同一个副本。
- 静态 `--ec-consumer-zmq-addrs` 只适用于 **E+PD**，不能同时配置独立 P URL。
- 上游 ECMooncake 文档将静态模式写为 1E1PD；Ascend 新指南又给出 2E1PD 和共享 Store 示例。这是版本/文档支持边界，不应据此宣称上游任意 xEyPD 都已稳定支持。
- 指南中的模型和内存比例只是功能示例，不是所有多模态模型的支持矩阵，也不是吞吐调优结论。

### 4.4 1E1P1D：P 同时是 EC consumer 和 KV producer

完整三阶段分离时，实例职责如下：

| 实例 | EC 配置 | KV 配置 |
|---|---|---|
| E | `ec_producer` | 无 |
| P | `ec_consumer`，接收 E 的 Embedding | `kv_producer`，向 D 提供 KV Cache |
| D | 无 | `kv_consumer` |

请求路径是 E→P→D，不能只给三个实例配上 Connector 就结束。Proxy 还必须知道 P 的 EC 控制地址。当前上游方案要求使用**动态注册 API**，把 `ec_zmq_addrs` 注册到 `prefill` 记录；静态 `--ec-consumer-zmq-addrs` 不支持这条拓扑。

Ascend 的旧示例采用 `ECExampleConnector + MooncakeLayerwiseConnector + Ascend EPD Proxy`；新 ECMooncake 指南则要求复用上游动态注册，同时另行配置 Ascend P→D KV 教程。文档明确提醒这两条 Proxy 路径的参数和路由契约不能混用。

### 4.5 示例里的“负载均衡”还不是 llm-d-router

Ascend 旧 EPD Proxy 的代码中，E 和 D 按 `active_tokens` 选择最小堆顶实例；P 和 PD 的优先级还加入 `0.3 × active_kv_cache`。它提供了一个可运行的负载感知示例。

但这不等于已经获得 llm-d-router 的能力。后续研究需要继续回答：是否按多模态内容选择 E、是否按前缀命中决定是否拆 P/D、如何传递所选实例和 DP rank、如何做健康摘除、故障归因和背压。那些才是路由层与执行层完整协同的内容。

## 5. 一个容易误列的形态：PD 合设、多实例共享 KV

[PD-Colocated with Mooncake Multi-Instance][ascend-pd-colocated] 启动的是多个完整 vLLM 实例，每个实例都执行 Prefill 和 Decode，通过 `MooncakeConnectorStoreV1`、`kv_role=kv_both` 复用跨实例 KV Cache。

它属于**多实例合设 + 共享缓存**，不是 xPyD：

- 没有独立 P 实例和 D 实例。
- 不存在一次请求必须经历 P→D 的角色切换。
- 主要价值是跨实例 KV 复用；路由若利用它，应关注前缀/缓存亲和性。

因此，“使用 Mooncake”也不能直接推出“采用 P/D 分离”。要看实例角色和请求路径，而不是只看 Connector 名称。

## 6. 部署与编排方式怎样对应

| 编排方式 | 当前官方材料覆盖的形态 | 我需要记住的边界 |
|---|---|---|
| 手工进程 / Shell | 单机、多节点 MP、P/D、E/PD、E/P/D | 最透明，适合读源码和做功能基线；健康检查、重启、扩缩容要自己补 |
| Docker | 上述形态的运行环境载体 | Docker 只解决环境一致性，不会自动完成分布式组网或阶段路由 |
| Ray | 多节点单引擎、多节点 DP/EP 等 | 是执行资源编排；不会自动把普通服务变成 EPD 路由系统 |
| MindIE Motor | vLLM Ascend PD 合设与 P/D 分离 | 官方称其提供一键部署、调度和 RAS；入口见 [部署指南][ascend-motor] |
| Volcano Kthena | Kubernetes 上的 vLLM Ascend P/D 分离 | 用 `ModelServing` 管角色、`ModelServer` 管 PD 分组和内部路由、`ModelRoute` 暴露稳定入口；见 [指南][ascend-kthena] |
| llm-d-router | EPD 合设、P/D、E/PD、E/P/D 的路由与阶段编排 | Encode 分离在当前文档中仍标为 PoC / active development |

目前我查到的 vLLM Ascend EPD 指南仍以**手工启动 E/P(D) + 示例 Proxy**为主，不能从“MindIE Motor 支持 P/D”进一步推出“它已经支持一键 E/P/D”。

## 7. 我的选型顺序

先建立简单基线，再增加一个维度：

1. **单实例合设**：确认模型、量化、输入输出和性能基线。
2. **TP/PP 或 DP/EP**：只解决模型容量、单副本性能或副本数量问题。
3. **P/D 分离**：确有 TTFT/ITL 独立调优或尾延迟需求时，引入 KV Connector 和 Proxy。
4. **E/PD**：多模态 Encoder 需要独立扩缩容或跨实例复用 Embedding 时，引入 EC Connector。
5. **E/P/D**：只有 E 与 P 都需要独立伸缩时才拆三段，同时承担两套 Connector、更多端口和更复杂故障语义。
6. **生产路由**：最后用 llm-d-router、Kthena 或其他控制面替代示例 Proxy，并重新验证路由正确性，而不是默认行为等价。

下一次阅读代码时，我会沿着一条 E/P/D 请求追踪：**EPP 如何选择 D/E/P → Sidecar 如何串行或并发发起阶段请求 → EC/KV 元数据如何传递 → 失败、重试与指标归属到哪个阶段**。

## 参考资料

- [vLLM：Parallelism and Scaling][vllm-parallelism]
- [vLLM：Data Parallel Deployment][vllm-dp]
- [vLLM：Expert Parallel Deployment][vllm-ep]
- [vLLM：Disaggregated Prefilling][vllm-pd]
- [vLLM：Disaggregated Encoder][vllm-epd] 与 [示例目录][vllm-epd-example]
- [vLLM：ECMooncakeConnector Usage Guide][vllm-ec-mooncake]
- [vLLM Ascend：Supported Features][ascend-features] 与 [Feature Matrix][ascend-feature-matrix]
- [vLLM Ascend：单机 P/D][ascend-pd-single]、[多节点 P/D][ascend-pd-multi] 与 [P/D 设计][ascend-pd-design]
- [vLLM Ascend：EPD 示例][ascend-epd-example] 与 [ECMooncake EPD 指南][ascend-epd-mooncake]
- [llm-d-router：Disaggregated Inference Serving][router-disaggregation]

[vllm-parallelism]: https://github.com/vllm-project/vllm/blob/22a9260702e375f710f50821734934a5a1dcd3c0/docs/serving/parallelism_scaling.md
[vllm-dp]: https://github.com/vllm-project/vllm/blob/22a9260702e375f710f50821734934a5a1dcd3c0/docs/serving/data_parallel_deployment.md
[vllm-ep]: https://github.com/vllm-project/vllm/blob/22a9260702e375f710f50821734934a5a1dcd3c0/docs/serving/expert_parallel_deployment.md
[vllm-pd]: https://github.com/vllm-project/vllm/blob/22a9260702e375f710f50821734934a5a1dcd3c0/docs/features/disagg_prefill.md
[vllm-epd]: https://github.com/vllm-project/vllm/blob/22a9260702e375f710f50821734934a5a1dcd3c0/docs/features/disagg_encoder.md
[vllm-epd-example]: https://github.com/vllm-project/vllm/tree/22a9260702e375f710f50821734934a5a1dcd3c0/examples/disaggregated/disaggregated_encoder
[vllm-ec-mooncake]: https://github.com/vllm-project/vllm/blob/22a9260702e375f710f50821734934a5a1dcd3c0/docs/features/mooncake_ec_connector_usage.md
[ascend-quickstart]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/getting_started/quick_start.md
[ascend-a3-container]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/getting_started/quick_start/ascend_image/atlas-a3.inc.md
[ascend-device-selection]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/user_guide/configuration/device_selection.md
[ascend-pp]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/user_guide/feature_guide/pipeline_parallel.md
[ascend-ray]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/tutorials/features/ray.md
[ascend-large-ep]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/user_guide/feature_guide/large_scale_ep.md
[ascend-features]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/user_guide/support_matrix/supported_features.md
[ascend-feature-matrix]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/user_guide/support_matrix/feature_matrix.md
[ascend-pd-design]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/developer_guide/Design_Documents/disaggregated_prefill.md
[ascend-pd-single]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/tutorials/features/pd_disaggregation_mooncake_single_node.md
[ascend-pd-multi]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/tutorials/features/pd_disaggregation_mooncake_multi_node.md
[ascend-pd-colocated]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/tutorials/features/pd_colocated_mooncake_multi_instance.md
[ascend-epd-example]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/examples/epd_disaggregated/epd_disaggregated_guide.md
[ascend-epd-mooncake]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/user_guide/feature_guide/epd_disaggregation.md
[ascend-motor]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/user_guide/deployment_guide/using_mindie_motor.md
[ascend-kthena]: https://github.com/vllm-project/vllm-ascend/blob/227a21b45a32b4c4946bb0ec79702a68cc3b5883/docs/source/user_guide/deployment_guide/using_volcano_kthena.md
[router-disaggregation]: https://github.com/llm-d/llm-d-router/blob/30bddf59367ab64f5d7edd82a17d1253a218c2c9/docs/disaggregation.md
