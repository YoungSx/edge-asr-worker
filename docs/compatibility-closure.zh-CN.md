# OpenAI 转写兼容性闭环

本轮在 Workers Free、SQLite DO 内单线程 WASM、现有中文 Zipformer 模型与单活动会话限制下交付。没有调用 Workers AI、外部 STT、GPU、R2，也没有把不具备的模型功能伪装成支持。

## 原计划逐项结果

| 计划项                          | 结果与边界                                                                                                                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 文件及实时 logprobs          | 已实现 JSON、SSE 和实时 delta/final 的 token、UTF-8 bytes、logprob；delta 数组合并等于 final。分数来自原始 joiner 分布，条件是贪心对齐；不是校准置信度或对齐边缘化序列概率。       |
| 2. 响应元数据                   | JSON/verbose 提供 duration usage；verbose segment 增加真实 tokens、10 ms seek、temperature=0、avg_logprob、UTF-8/zlib compression_ratio。模型不产生 no_speech_prob，省略而不伪造。 |
| 3. 说话人协议边界               | diarized_json、known_speaker_names/references 返回明确的 unsupported_model_capability；未实现说话人标签。                                                                          |
| 4. 请求兼容                     | 数组接受 SDK 重复括号字段和单字段 JSON 数组，拒绝混用；嵌套 VAD、stream=null、temperature=null/0/0.0 均验证。未知字段保持明确拒绝。                                                |
| 5. G.711                        | 实现 μ-law/A-law，标准实时 8 kHz 输入和 raw .mulaw/.ulaw/.alaw 文件；全部 256 个码字逐样本匹配 FFmpeg。                                                                            |
| 6. Opus OGG                     | 使用固定版本纯 Rust opus-rs，与 Symphonia demux 集成。处理 pre-skip、gain、EOS；CRC、page sequence 和截断校验。单/双声道 mapping family 0，拒绝串接及多路 OGG。                    |
| 7. WebM/Opus                    | 支持有限和未知 Segment/Cluster 大小，保留 demux/lacing，补上 Symphonia 丢弃的 signed DiscardPadding。文件上传接口支持，不接收实时容器片段。                                        |
| 8. PCM 与前端                   | 标准实时保留官方 24 kHz PCM16，并新增 G.711；统一队列、秒数和预算核算。没有加入非标准任意实时采样率。另补 FLAC 文件支持。                                                          |
| 9. 实时事件                     | 增加 conversation.item.done 的完整用户音频项与 transcript；已有 event_id、previous_item_id、错误关联继续回归。completed 提供 usage 和可选分数。                                    |
| 10. 配置更新                    | 支持分数、格式、DSP 参数更新，空缺字段继承；配置失败回滚。新编码须等 session.updated，旧队列不能按新格式误解码。                                                                   |
| 11. 降噪                        | near_field/far_field 实现常量状态高通/DC 去除与平滑噪声门；strength 0–1，0 精确旁路，默认 null。不是 OpenAI 学习式降噪，也没有声称能改善所有噪声条件。                             |
| 12. semantic_vad                | 完成模型筛选及明确错误；候选语义结束检测模型无法通过当前总内存门槛，未启用伪语义 VAD。                                                                                             |
| 13. 多语言评估                  | 英文 20M 实际 workerd 加载失败；双语/八语/Whisper 候选按固定 revision 的尺寸和运行时要求筛选，未通过上线门槛。                                                                     |
| 14. 模型发现/路由               | /v1/models 及模型对象公开真实 capabilities，实际只路由 zipformer-zh。候选模型不进入生产资产；不冒充官方模型 ID。                                                                   |
| 15. 语言检测                    | 完成模型加载、推理和容量准入评估；常驻 ORT 增量超过当前广覆盖云端峰值的剩余内存预算，未进入后续质量/云端功能验收。没有伪造 detected languages。                                    |
| 16. 说话人分离                  | 分段模型可运行，但缺少可用、通过资源门槛的 embedding 链路；完整 diarization 未通过门槛。                                                                                           |
| 17. 已知说话人                  | 与完整 diarization 共用模型门槛；提供明确能力错误，无伪造名称匹配。                                                                                                                |
| 翻译/完整 Realtime conversation | 翻译模型另需内存与语言质量验收；当前只提供明确拒绝。TTS、WebRTC、assistant response 和工具调用超出现有 ASR 模型范围，未混入服务。                                                  |

“已评估”只表示该阶段已执行并记录结论，不表示对应模型能力已经实现。没有通过门槛的功能仍明确列为不支持。

## 模型评估门槛

固定 revision、文件长度和 SHA256 位于 [模型实验](evidence/model-feasibility.json)。实验使用相同 ORT 1.23.2、96 MiB WASM 上限和实际 workerd；每个候选使用独立运行时，防止前一个 OOM 污染结果。

| 候选                       | 实测/筛选结论                                                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 英文 Zipformer 20M int8    | 三个权重合计约 41.6 MiB，但 session 创建已触发 ORT 分配失败；不能从权重体积推断可部署。尚未进入质量验收。                                                                                  |
| 中文+Silero 95 语言检测    | 可加载并识别固定中文样本；ORT 常驻增加 15,204,352 B，而广覆盖云端峰值仅余 2,235,360 B 的 128 MiB 预算。保守容量准入失败，因此不进入后续质量/云端功能验收；这不是声称所有替代实现都不可行。 |
| WeSpeaker int8             | ORT WASM 缺少 ConvInteger(10) 实现，加载失败。                                                                                                                                             |
| WeSpeaker float32          | 与中文缓存共存时 ORT 分配失败；本轮未更改 ORT 上限或牺牲原服务边界。                                                                                                                       |
| Pyannote segmentation int8 | 可加载并运行，但分段/重叠说话检测不能替代 speaker embedding、聚类和已知身份匹配，完整链路未通过。                                                                                          |
| 中文英语双语 Zipformer     | int8 encoder 181,895,032 字节，已超过现有 ORT 线性内存上限。                                                                                                                               |
| 八语 Zipformer             | int8 encoder 296,583,597 字节，超过现有运行时预算。                                                                                                                                        |
| Whisper tiny ONNX          | int8 encoder+decoder 102,793,173 字节，仅权重已超过 96 MiB，尚未包括状态和解析分配；不能进入当前模型替换。                                                                                 |
| LiveKit turn detector      | 量化 ONNX 165,035,487 字节；非本架构可接纳的 semantic VAD 后端。                                                                                                                           |
| OPUS-MT zh-en              | 所筛选主权重 312,087,009 字节，无通过当前 WASM 预算的模型方案；翻译保持关闭。                                                                                                              |

较大候选尺寸来自对应固定 revision 的 Hugging Face 元数据；尺寸筛选不是推理测试，也不证明所有可能模型不可行。本轮没有把 ASR 迁出 SQLite DO，也没有用多个 DO 的假定隔离来绕开 isolate 总内存。

## 验收与复现

本机包含离线协议/状态测试、Rust 元数据测试、独立 FFmpeg 解码比较、真实模型 SDK 文件/SSE/WebSocket 测试，以及 600 秒长音频恢复。Opus 比较使用 FFmpeg 的 libopus 后端；FFmpeg 原生 Opus 后端的输出不同，不能混作同一 oracle。

云端新增能力和原有格式、字幕、VAD、热词、取消、忙时拒绝及恢复分别保留有日期证据，CPU/内存超限计数通过 Cloudflare GraphQL 单独核对。早期版本虽无超限错误但平台峰值超过 128 MiB，因此未予验收；随后复用特征 FFT 工作区并在单次文件解码后释放 codec 堆，再做独立时间窗复测。资源观测只覆盖所选时间、对象和已部署模块，不证明所有未采样瞬间。部署私有地址、密钥、版本元数据不进入公开仓库。

```bash
npm ci
npm run prepare:models
npm run build
npm test
cargo test --locked --manifest-path codecs/Cargo.toml
npm run test:local
npm run test:features
npm run test:codecs
npm run test:openai
npm run test:compatibility
npm run test:stability
npm run test:endurance
```

`npm run assess:models` 是单独的主机研究实验：先运行 `test:codecs` 生成容量样本，再运行模型评估；候选文件下载到忽略目录，不修改生产模型清单。`npm run test:cloud:compatibility` 使用环境中的 ASR_BASE_URL 和私有凭据；不会在本机通过后自动推定云端通过。

功能证据见 [本轮验收](evidence/compatibility-closure.json)、[解码验证](evidence/codec-validation.json)、[云端资源](evidence/compatibility-cloud-resources.json)。

资源修复后的有界复测可用 `node scripts/run-compatibility.mjs --cloud --resource-check`；它省略已独立验证的 SSE 和能力错误案例，仍验证实际文件、分数及四种实时会话和恢复。正常模式覆盖完整协议矩阵。

本轮广覆盖云端资源验收观测峰值为 **125.87 MiB**；最后 G.711 修正的独立窗口为 **109.84 MiB**，两个窗口均无 CPU／内存超限。早期超过 128 MiB 的版本保留为失败证据，未作为验收通过依据。

生产预算已恢复为每日 100 次／6,000 预留秒，持久计数没有重置。2026-12-22 的有界验收最终使用到第 166 次预留，因此当日转写按设计返回带 Retry-After 的 429；下一 UTC 日自动恢复。健康检查及已鉴权模型发现不预留推理预算。
