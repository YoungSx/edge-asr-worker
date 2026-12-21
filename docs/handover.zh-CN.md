# 中文语音转文字：Cloudflare DO + WASM 实验研究记录

> 本文保留原始 PoC 的历史实验记录。实时接口、多格式输入、字幕、热词和新验收结果见 [当前验证说明](validation.md)及 [实时协议](realtime.md)。原文中的“尚未实现”描述历史基线。

本记录保留原始实验构建的结果；当前项目使用方式和代码结构见 README 与 docs/architecture.md。核查日期：2026-12-21。本文及 `docs/evidence/` 区分官方限制、具体模型规格、本机实测和云端实测。

## 1. 结论与验收边界

中文 **Zipformer 14M int8** 已在独立 Cloudflare Worker 的 **SQLite Durable Object** 中完成真实转写。模型从 **Static Assets** 加载，不使用 Workers AI、GPU、外部 STT API、R2 或 FFmpeg WASM。接口实现 OpenAI 风格的 `POST /v1/audio/transcriptions` 子集。

已证明：具体小模型、预编译单线程 WASM 推理、分片加载和 15 秒输入能够组成可运行的纯服务端 PoC。两段完整中文音频的文本与独立原生 sherpa-onnx 一致；WASM 线性内存高水位为 **75,890,688 B / 72.375 MiB**。

尚未证明：明确 Workers Free 套餐账号上的端到端验收、整个 isolate 的总内存峰值、生产中文 CER 和口音覆盖。账号订阅套餐查询返回 HTTP 403；不能把这次云端成功写成已确认 Free 套餐验收。我们没有变更账户套餐，也没有使用付费专有推理功能或提高 CPU 限额。

本项目为独立调研 PoC，架构参考 `chibi-tts-worker`。

## 2. 平台限制：以本次官方文档为准

| 维度             | 本次核实的限制                                                              | 工程处理                                                           |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 内存             | 128 MB **每 isolate**，包括 JS 堆和 WASM 分配；多个 DO 可以共享一个 isolate | 一个模型缓存、isolate 内串行推理；WASM 内存封顶 96 MiB             |
| 普通 Worker CPU  | Free HTTP 请求 10 ms                                                        | 外层只做鉴权、路由与轻量长度检查；multipart、音频处理、推理均放 DO |
| DO CPU           | 默认每次调用 30 秒                                                          | 不设置扩大 CPU 的付费配置；限制输入并逐块推理                      |
| DO Free 可用性   | 只支持 SQLite 后端                                                          | `new_sqlite_classes` 迁移                                          |
| 模型资产         | 单文件 25 MiB                                                               | 使用 16 MiB 分片；逐片、逐 stream chunk 写入 WASM                  |
| Worker bundle    | 当前为 **64 MiB 未压缩体积**；官方文档明确已无压缩体积限制                  | 实际 bundle 约 11.43 MiB 未压缩；不沿用旧 3 MiB 判断               |
| DO Free 请求     | 100,000 / 日，账户级                                                        | PoC 本地额度远低于平台上限；不把单服务额度当作账户余额             |
| DO Free duration | 13,000 GB-s / 日                                                            | 按活跃 wall time、固定 128 MB 分配计费，不按实测 WASM 占用计费     |
| SQLite Free      | 读 500 万行 / 日，写 10 万行 / 日                                           | 单行 UTC 日计数，不为每次请求建立历史行                            |

官方 pricing 还明确：模型保留在内存但 DO 已符合休眠条件时不计 duration；仍有活动处理、计时器或无法休眠的连接时可能计费。PoC 没有长期 WebSocket、后台轮询或周期性保活。

平台来源 URL、下载内容 SHA256 和日期见 [platform-sources.json](evidence/platform-sources.json)。关键页面：

- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
- [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Workers WebAssembly](https://developers.cloudflare.com/workers/runtime-apis/webassembly/)

## 3. 模型选择：必须落实到具体文件

| 候选                                                 | 已核实的文件体积                                                                  | 本次状态                               |
| ---------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------- |
| 中文 Zipformer **14M / 2023-02-23**，int8 transducer | Encoder 21,621,684 B；decoder 1,888,682 B；joiner 1,795,562 B；合计 **24.13 MiB** | 唯一下载并完成 WASM/DO 推理的 ASR 模型 |
| Zipformer bilingual zh-en / 2023-02-20，int8         | Encoder 单独 181,895,032 B；三文件合计约 **189 MiB**                              | 仅查询元数据；不符合内存目标，未下载   |
| Whisper Tiny，多语言 GGML Q5_1                       | 32,152,673 B，约 **30.66 MiB**                                                    | 仅核实文件元数据；没有完成推理内存验证 |
| Whisper Tiny，多语言 GGML Q8_0                       | 43,537,433 B，约 **41.52 MiB**                                                    | 同上                                   |

`Zipformer-zh-int8` 不是可直接采用的统一规格。较大的同家族模型即使 int8 也会超限。本次选定的是 14M 中文模型，不是双语大模型，也不是 CTC 模型。

模型地址：[csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23)。固定 revision：`204ad334e2e683fd295359930cc16fc0432a23ac`。模型卡声明 Apache-2.0。三文件原始 SHA256、分片 SHA256 和测试 WAV 的摘要见 [model-manifest.json](evidence/model-manifest.json)。

Whisper 的权重体积也不能替代总内存估算。[whisper.cpp 官方 README](https://github.com/ggml-org/whisper.cpp#memory-usage) 列出的未量化 Tiny 常规内存约 273 MB，并说明量化可降低占用；因此不能从 31 MB 权重直接推导出可以在 128 MB 下运行。具体 Q5_1 运行时仍需另做峰值验证。

按交接要求，没有投入 SenseVoiceSmall、Paraformer 或 Whisper Base 的下载、构建和实测。没有做同一语料上的 Zipformer/Whisper CER 对比，因此本文不承诺哪一个识别率更高。

元数据证据见 [candidates.json](evidence/candidates.json)。

## 4. 运行时选择与实现

本次采用 **ONNX Runtime Web 1.23.2 的预编译 WASM + 自行实现的小型 Fbank / greedy transducer 前端**。这个选择可以直接使用官方 ONNX 模型，避免为 PoC 构建完整 sherpa-onnx/Emscripten 文件系统。

Rust / tract 仍是后续减小运行时的可选研究方向，尚未验证这些量化图的算子覆盖、动态缓存和性能。`wasm32-unknown-unknown` 也不代表 candle 或 whisper.cpp 可以直接无改造运行；实际 ABI、模型格式和内存规划仍要确认。

### 4.1 预编译、线程和内存

Workers 只允许实例化预编译 WASM。构建静态导入 `ort.wasm`，通过 `CompiledWasm` 规则和 `instantiateWasm` 回调实例化，运行时不调用 `WebAssembly.compile`、不下载可执行代码。

设置 `numThreads=1`、`proxy=false`，关闭 WebGL/WebGPU、线程、proxy、训练和其他加速后端。构建脚本对固定版本的 Node pthread bootstrap 做精确匹配替换；没有启动 pthread、Web Worker 或 GPU。

上游文件名包含 `simd-threaded`，其 WASM ABI 仍使用 shared linear memory。这不等于启用多线程：本次只有一个执行线程。若额外要求二进制完全不包含 shared-memory ABI，则需要另编译 non-pthread ORT；这一步没有完成。此处不把“禁用 JS 线程调用”说成“重新编译了无 pthread 的运行时”。

另一处精确替换将上游线性内存最大值改为 **1,536 个 64 KiB page，即 96 MiB**。指标读取真正的 imported memory，不读取一个未使用的另建 memory。该限制只约束 WASM；JS 和其他 isolate 开销仍须另算。

### 4.2 分片加载

即使该 encoder 本身没有超过 25 MiB，也拆成 16 MiB 和剩余部分，实际验证分片路径。Decoder、joiner 各为一个分片，部署共六个资产：四个权重分片、词表、manifest。

加载顺序为 encoder → decoder → joiner：

1. `_malloc` 预分配当前 ONNX 文件所需的 WASM 内存。
2. `env.ASSETS.fetch()` 取得分片，使用 `ReadableStream` reader 逐块读取。
3. 每块直接写入当前 `HEAPU8` 的目标地址，校验分片及总长度。
4. 向 ORT 传入其自身 heap 上的 Uint8Array view。固定 ORT 版本检测相同底层 buffer，避免再从 JS 拷贝完整模型，并在创建会话后释放输入分配。

没有 JS 全模型拼接，也没有 Emscripten Virtual FS 全模型文件。ORT 内部解析、权重存储和优化仍会分配内存；本次高水位包含这些实际分配，不能把上述机制称为整个推理过程“零拷贝”。

模型和分片 SHA256 在主机下载/准备阶段校验；DO 加载阶段检查长度，**没有额外在 JS 中整片缓冲做 SHA256**。本次部署的内容来自已校验资产目录。

### 4.3 音频和推理

WAV 只解析 RIFF/fmt/data，要求 PCM16、小端、16 kHz、单声道；额外 RIFF chunk 可以跳过。不加载 FFmpeg WASM、不重采样，不接受 MP3/M4A/OGG。原始 `.pcm` 采用相同的小端 PCM16 约定。

Int16 转为 `Float32` 范围 `[-1, 1)`。Fbank 使用 80 个 mel bin、25 ms Povey 窗、10 ms 帧移、dither=0、snip_edges=false、20–7600 Hz。其结果与独立 `kaldi-native-fbank` 在真实输入上比较。

模型每次接收 `[1,39,80]`，stride 为 32 个特征帧；缓存维度从会话元数据创建。Decoder context=2、joiner dim=320、vocab=5537。词表另有 `#0`/`#1` 两个消歧符，不作为可输出 token。尾部补 0.3 秒零样本，用于完成剩余解码。

每次请求新建声学缓存和 token history，模型会话复用，防止上一段音频影响下一段。结果为无标点文本，不加载标点模型或 Silero VAD。HTTP 接口等待整段结果；内部逐块推理不等同于实时音频上传/字幕流。

## 5. API 与额度

支持字段：`file`、`model=zipformer-zh`、可选 `language=zh`、`response_format=json|text`、`temperature=0`。重复参数、未知模型、未知参数和不支持的格式返回 OpenAI 风格 JSON 错误。

输入最长 15 秒；multipart 总体积最多 496,384 B。即使没有 Content-Length，也按实际收到的字节数限制。上传读取 deadline 为 10 秒，整个模型资产加载 deadline 为 15 秒。计时器会清理，避免完成后保活。

普通 Worker 在传给 DO 前鉴权；直接访问模型资产不会绕过鉴权。使用固定 DO 名称，不能通过用户参数创建新 DO 来重置日限额。isolate 内一次只能推理一个请求，忙时返回 429。

SQLite 在读取上传 **之前**计数，每个 UTC 日默认最多 100 次 DO 尝试；失败输入、加载失败和忙时尝试也消耗额度。计数不会因 DO 重建而丢失，UTC 日期改变时归零。每次预留 60 秒，默认日预留上限 6,000 秒，约对应 `6000 × 0.128 = 768 GB-s`，明显小于平台 13,000 GB-s。

预留是服务自身的保守预算，不是读取 Cloudflare 实际账单，也不能覆盖账户内其他服务、外层鉴权失败请求或所有平台开销。真实耗时仍以云端 trace/client wall time 为准。JavaScript 定时器不能抢占同步 WASM；CPU 限额由平台执行，输入上限与分块只能降低超限风险。长音频应由客户端切段；本次未实现 VAD、滑窗重叠拼接或长任务后台队列。

## 6. 实测证据

### 6.1 原生参考和本机 workerd

`scripts/reference.py` 用原生 `sherpa-onnx==2.0.4` 单线程解码同一组权重，并使用独立 Kaldi Fbank 导出特征。测试包括两段上游真实中文语音，以及由第一段重复后截成 15 秒的压力输入。

两段原始音频的时长分别为 5.6115 秒和 5.1530625 秒；WASM 文本均与 sherpa-onnx 一致。15 秒压力输入的两个完整句子一致，第三句被截断的部分存在后端文本差异；另用原生 ORT 1.23.2 运行同样的 greedy 流程，其末段也与 sherpa-onnx 不同。这说明不能要求不同量化后端在这个截断样本上逐字一致，也不能据此声称 CER=0。

本机测试保留这些差异，要求两个完整句子完整输出，并记录字符编辑距离。云端测试再要求与本机 **同一 WASM 构建**的完整结果一致。

Fbank 三组输入 RMS 误差均低于 0.000006，最大绝对误差低于 0.0004。六项 host 回归覆盖 WAV 校验、实际流式长度、慢上传取消、Fbank 数值、SQLite 持久化/UTC 重置及预留时长额度。

### 6.2 云端

首轮云端已经通过中文转写、15 秒静音、重复请求、raw PCM、text 响应以及鉴权/私有资产/超长/损坏音频/超大上传/错误模型检查。最终构建另包含 15 秒有声输入与加载 chunk 指标；最终数据见下面的生成结果。

<!-- RESULTS_START -->

| 输入                 | HTTP | 音频秒数 | 客户端 wall 秒 | DO trace CPU 秒 |
| -------------------- | ---- | -------- | -------------- | --------------- |
| 中文 0：首个加载请求 | 200  | 5.612    | 4.753          | 3.699           |
| 中文 1：热请求       | 200  | 5.153    | 1.804          | 1.480           |
| 15 秒有声压力输入    | 200  | 15.000   | 3.671          | 3.175           |
| 15 秒静音            | 200  | 15.000   | 2.736          | 2.388           |
| 重复中文 0 / text    | 200  | 5.612    | 1.006          | 0.907           |
| 中文 0 / raw PCM     | 200  | 5.612    | 1.047          | 0.940           |

最终 13 项 HTTP 检查全部得到预期状态码；三组有声输入的云端文本与本机同一 WASM 构建完全一致。两段原始中文与原生参考也一致；15 秒截断压力输入与原生参考的字符编辑距离为 2，该数字不是 CER。

所有成功转写的 WASM 高水位均为 75,890,688 B（72.375 MiB），模型 stream 的最大 JS 单块为 4,096 B。最终时间范围内捕获的 trace outcome 为 ok。

<!-- RESULTS_END -->

测量解释：`X-Wasm-Memory-Bytes` 是线性内存高水位，**不是整个 isolate 总内存**。`X-Model-Load-Max-Chunk-Bytes` 是实际 reader 返回的最大单块，不是模型大小。Client wall time 包含网络、排队和冷加载；DO CPU 来自 Wrangler tail，不能用 DO 内 `Date.now()` 的同步推理差值代替。

DO trace 的 `eventTimestamp` 也可能早于对应客户端请求时间。汇总脚本先定位外层 Worker 请求，再通过脱敏后的 CF-Ray 摘要关联 DO trace；不直接按 DO 时间戳配对，以免把相邻输入的 CPU 时间误记到一起。

证据文件：

- [native-results.json](evidence/native-results.json)：原生参考、15 秒末段后端差异。
- [model-io.json](evidence/model-io.json)：模型元数据、输入输出、缓存维度。
- [local-results.json](evidence/local-results.json)：workerd 文本、内存、加载 chunk、参考差异。
- [cloud-results.json](evidence/cloud-results.json)：最终 HTTP 结果与客户端耗时。
- [cloud-traces.json](evidence/cloud-traces.json)：脱敏后的 CPU/wall/outcome，不包含请求鉴权头。
- [build.json](evidence/build.json) / [provenance.json](evidence/provenance.json)：实际 bundle 和源码摘要。
- 账号套餐及个人部署元数据不随公开源码发布。

### 6.3 识别质量的限制

原生与 WASM 文本一致只能证明实现一致性，不能证明人工转写正确。第二段各后端都输出“金融动量”；不能把这种一致性当作准确率合格。此次没有人工听写真值和足够的标准语料，未计算 CER，没有验证方言、口音、专有名词、噪声或音乐。

15 秒静音得到空文本是一个通过样本，不是无幻觉保证。PoC 不应作为已完成质量验收的生产 ASR 服务。

## 7. 后续接手顺序

1. 在可明确核实的 Workers Free 账户中复现相同构建、SQLite DO 和资产部署，不变更现有账户套餐；观察 Worker CPU、DO CPU、内存错误及日额度。
2. 建立带人工真值的中文语料子集，覆盖短句、15 秒有声、静音、噪声、专有名词和口音；报告 CER、RTF、冷/热延迟，不把原生输出当作真值。
3. 对整个 isolate 做内存采样并测试反复调用/并发拒绝；保留 WASM 封顶及单模型缓存，不盲目增加 DO 分片。
4. 若质量或吞吐需要，分别研究更好的小模型、真正 non-pthread 的缩减 ORT 或 tract；每条路线都先通过算子/内存/时间门槛，再替换运行时。

复现与调用命令见 [README](../README.md)。模型、依赖和凭据位于 `.gitignore` 排除目录；保留轻量脚本、文档和脱敏 JSON 即可交接。模型与样例文件的授权来源见 [THIRD_PARTY_NOTICES](../THIRD_PARTY_NOTICES.md)。
