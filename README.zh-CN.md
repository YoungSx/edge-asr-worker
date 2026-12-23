# Edge ASR Worker

[English](README.md)

自托管中文语音转文字：SQLite Durable Object 内运行单线程 ONNX/WASM，Cloudflare Static Assets 托管固定版本模型。提供文件转写、SSE 增量文字和 WebSocket 实时音频/字幕接口，不依赖 Workers AI、GPU、外部 STT API 或 R2。

实时接口支持**边说、边上传、边识别、边返回文字**，持续保留音频特征、声学缓存及解码状态；具有有序提交、有界队列、取消、尾帧刷新、自动断句和会话资源释放。客户端必须收到所选协议的完成事件才能接受完整结果。

当前模型为中文 Zipformer 14M int8，上游权重 **24.13 MiB**；构建时转为 batch=1 的 ORT 图并直接引用权重缓冲，详见[性能优化验收](docs/performance-optimization.zh-CN.md)。项目仍为实验性服务：标点采用规则恢复，时间戳为 token 发射时间，VAD 为能量检测。质量、性能和内存证据及其边界见[验证说明](docs/validation.md)。

另提供 `moonshine-zh` 和 `moonshine-en`，使用 2026 年官方 Moonshine Streaming Tiny 量化部署包。支持文件、SSE 和两套实时协议，内部段最长 10 秒；词汇偏置和时间戳语义与 Zipformer 不同。详见[模型选择与验收](docs/models.zh-CN.md)。

`whisper-tiny-en-int8` 提供最长 30 秒的英文文件转写，运行在独立私有 Worker 中，仅支持 `json` 和 `text` 文件响应；不支持 SSE、实时转写、VAD、时间戳或 logprobs。`npm run deploy` 会先部署私有推理 Worker，再部署带 Service Binding 的 API Worker。默认模型仍为 `zipformer-zh`。

## 本地运行

需要 Node.js 24；完整构建还需要 Python 3.13、固定模型转换依赖、Rust 和 `wasm32-unknown-unknown` target。离线单元测试不需要模型或 Cloudflare 凭据。多格式验收使用主机 FFmpeg 作为独立参考，服务端不使用 FFmpeg。

```bash
npm ci
npm test
rustup target add wasm32-unknown-unknown
python3 -m venv .venv
.venv/bin/python -m pip install -r scripts/requirements-models.txt
ASR_MODEL_PYTHON=.venv/bin/python npm run prepare:models
npm run build
npm run test:local
npm run test:features
npm run test:openai
npm run test:codecs
npm run test:compatibility
npm run test:stability
```

模型和测试音频在准备时下载、逐文件校验 SHA256，不随源码再分发。音频解码 WASM 从锁定的 Symphonia 依赖构建，只编译所需格式，没有文件系统、线程或网络导入。

## 部署

```bash
npx wrangler login
ASR_MODEL_PYTHON=.venv/bin/python npm run prepare:models
npm run deploy
npx wrangler secret put ASR_API_KEY --config wrangler.jsonc
```

按提示设置较长的随机私有 API 密钥。转写和实时会话需要 Bearer 鉴权，`/health` 仅提供存活信息。配置已包含 SQLite DO 迁移和模型资产绑定。

浏览器跨域调用时，将 `CORS_ORIGINS` 设为允许的 origin，以逗号分隔；默认不开启跨域。浏览器可通过已鉴权的服务端申请 30 秒、单次使用的 WebSocket 票据，避免在 URL 中放长期 API 密钥。

## 文件转写

将部署的 HTTPS origin 和密钥设置为 `ASR_BASE_URL`、`ASR_API_KEY`：

```bash
curl --fail-with-body --max-time 60 \
  "$ASR_BASE_URL/v1/audio/transcriptions" \
  -H "Authorization: Bearer $ASR_API_KEY" \
  -F model=zipformer-zh \
  -F file=@audio.m4a \
  -F response_format=verbose_json \
  -F punctuation=true
```

输出支持 `json`、`text`、`verbose_json`、`srt`、`vtt`。可选 `vad=true` 自动断句；`hotwords='["金融动荡"]'` 和 `hotword_score=3` 提供受限的词汇偏置。`prompt` 是词汇上下文，不是自然语言指令。

官方 SDK 也可直接传入 `languages=["zh"]`、`keywords=["金融动荡"]` 和 `chunking_strategy="auto"` 或 `server_vad` 对象。自动模式先规范响度再断句，对象模式可设置阈值、前置音频和静音时长。详见[文件断句参数](docs/api.md#file-chunking)。

已鉴权的 `GET /v1/models` 返回 `zipformer-zh`、`moonshine-zh` 和 `moonshine-en` 及其实际能力。`verbose_json` 支持 `timestamp_granularities[]=word` 和/或 `segment`，响应提供 `X-Request-Id` 用于诊断。

## 流式调用

上传文件后边推理边返回文字：

```bash
curl --no-buffer --fail-with-body \
  "$ASR_BASE_URL/v1/audio/transcriptions" \
  -H "Authorization: Bearer $ASR_API_KEY" \
  -F model=zipformer-zh -F file=@audio.wav -F stream=true
```

文件流式默认返回 OpenAI 的 `transcript.text.delta` 和 `transcript.text.done`。使用原有累计文字事件的客户端需增加 `-F stream_format=legacy`。标点开启时按完成的句子发送增量文字。详见[官方 SDK 示例与兼容范围](docs/api.md#openai-style-sse)。

标准实时接口为 `GET /v1/realtime?intent=transcription`，使用 `session.update`、Base64 编码的 24 kHz PCM16 和逐 item 转写事件。`POST /v1/realtime/client_secrets` 提供可复用的临时 Bearer 凭据。详见[标准实时协议](docs/realtime.md#openai-ga-transcription-protocol)。

原有 `GET /v1/audio/realtime` 二进制协议继续可用。Node.js 示例按实时速度发送 200 ms 音频块，等待每块确认：

```bash
node examples/realtime.mjs audio.wav
```

详见[实时协议](docs/realtime.md)、[浏览器客户端](examples/browser-client.mjs)和[接口字段](docs/api.md)。SSE 的文件上传需先完成；WebSocket 支持持续上传音频。

## 当前边界

| 项目       | 支持范围                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------- |
| 模型与语言 | `zipformer-zh` / `moonshine-zh` 中文，`moonshine-en` 英语                                            |
| 文件输入   | PCM WAV、FLAC、MP3、AAC/M4A、Vorbis/Opus OGG、WebM/Opus、G.711；自动单声道化及重采样                 |
| 采样范围   | 解码器支持 8–96 kHz，单声道或双声道；原始 `.pcm` 固定 16 kHz 小端 PCM16                              |
| 文件上限   | 解码后最多 60 秒；完整 multipart body 最多 2 MiB + 16 KiB                                            |
| 实时输入   | 标准接口为 24 kHz PCM16（48,000 B）或 8 kHz G.711（8,000 B）Base64；原接口为二进制 16 kHz / 32,000 B |
| 实时上限   | 最多 600 秒音频及 600 秒连接；空闲 20 秒结束                                                         |
| 并发       | 每 isolate 一个活跃转写或实时会话，忙时返回 429                                                      |
| 默认额度   | 每 UTC 日 100 次预算预留、6,000 秒；失败尝试也计数                                                   |
| 流式预算   | 连接及每新增 60 秒音频或活跃时间预留一次；申请票据也计一次                                           |
| WASM       | ORT 封顶 96 MiB，音频解码器封顶 16 MiB；共享 isolate 的总内存另有平台限制                            |

不支持翻译、说话人区分、非零 `temperature`、语义 VAD 或强制对齐。文件及实时支持真实条件 token logprobs，JSON 提供音频时长 usage；标准实时还支持 8 kHz G.711 和可选 DSP 降噪。字幕时间戳是近似值。当前小模型在噪声、口音及专有名词上的质量需要按具体应用评估。

## 验证与贡献

```bash
npm run format
cargo fmt --manifest-path codecs/Cargo.toml
npm run check
npm test
npm run test:openai
npm run test:codecs
npm run test:compatibility
npm run prepare:benchmark
npm run benchmark
```

CI 不需要 Cloudflare 凭据，会构建并测试真实 workerd 推理、格式解码、流式协议和资源恢复。公开源码检查拒绝凭据、个人部署地址、模型、运行时二进制及生成产物。

另见[架构](docs/architecture.md)、[贡献说明](CONTRIBUTING.md)和[第三方来源](THIRD_PARTY_NOTICES.md)。应用代码为 Apache-2.0；依赖和下载素材保留各自许可证。

兼容能力、验收与模型评估的逐项结论见[闭环记录](docs/compatibility-closure.zh-CN.md)。未通过模型门槛的功能会返回明确错误；能力元数据通过 `/v1/models` 提供。
