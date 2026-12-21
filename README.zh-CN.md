# Edge ASR Worker

[English](README.md)

纯自托管中文语音转文字：SQLite Durable Object 内运行单线程 WASM 推理，Cloudflare Static Assets 托管模型，对外提供 OpenAI 风格的 `POST /v1/audio/transcriptions` 接口。

不依赖 Workers AI、GPU 服务器、外部 STT API 或 R2。当前使用中文 Zipformer 14M int8 transducer，模型文件合计 **24.13 MiB**。

项目仍处于实验阶段。原始云端验证通过了 13 项 HTTP 检查，包含 15 秒语音和静音；WASM 内存高水位为 **72.375 MiB**。明确 Free 套餐账号验收、整个 isolate 总内存峰值和中文 CER 基准仍未完成，详见[验证说明](docs/validation.md)。

## 本地运行

需要 Node.js 24。普通单元测试可以离线执行，不需要 Python、模型文件或 Cloudflare 凭据。

```bash
npm ci
npm test
npm run prepare:models
npm run build
npm run test:local
```

模型准备脚本下载固定的上游版本，逐个校验文件及分片 SHA256，生成不入 Git 的 `models/` 目录。真实中文测试音频在测试时下载，不随源码再分发。

模型推理测试使用 Miniflare/workerd。Python/Kaldi 原生参考重建是可选的维护流程，见[贡献说明](CONTRIBUTING.md)。

## 部署

```bash
npx wrangler login
npm run prepare:models
npm run deploy
npx wrangler secret put ASR_API_KEY --config wrangler.jsonc
```

配置已包含 SQLite DO 迁移及 Static Assets 绑定，构建不会重写部署配置。按提示设置较长的随机私有 API 密钥。转写请求必须 Bearer 鉴权；`/health` 仅提供公开的存活信息。

本地使用 Wrangler 时，将 `.dev.vars.example` 复制为 `.dev.vars` 并替换示例值。私有配置、密钥、模型及测试输出均已排除出 Git。

## 调用

将 Wrangler 输出的 HTTPS origin 设置为 `ASR_BASE_URL`，将配置的密钥设置为 `ASR_API_KEY`：

```bash
curl --fail-with-body --max-time 45 \
  "$ASR_BASE_URL/v1/audio/transcriptions" \
  -H "Authorization: Bearer $ASR_API_KEY" \
  -F model=zipformer-zh \
  -F language=zh \
  -F response_format=json \
  -F file=@audio.wav
```

返回 `{"text":"识别出的中文"}`。`response_format=text` 可获取纯文本。完整字段和错误格式见[接口说明](docs/api.md)。

## 当前限制

| 项目       | 支持范围                                                  |
| ---------- | --------------------------------------------------------- |
| 语言与模型 | 中文；`zipformer-zh`                                      |
| 输入音频   | 16 kHz、单声道、PCM16 WAV，或文件名为 `.pcm` 的小端 PCM16 |
| 时长       | 单次最多 15 秒                                            |
| 输出       | JSON 或纯文本；不恢复标点，不提供时间戳                   |
| 并发       | 每个 isolate 同时处理一次推理；忙时返回 429               |
| 默认额度   | 每个 UTC 日最多 100 次 DO 尝试，失败也计数                |
| 运行时     | WASM SIMD、单执行线程；WASM 分配封顶 96 MiB               |

尚未实现 MP3/M4A/OGG、自动重采样、`prompt`、SRT/VTT、时间戳和实时流式转写。预编译 ORT 的 ABI 仍使用 shared linear memory，但不会创建 pthread 或 Web Worker。WASM 封顶不代表总内存封顶，平台的 128 MB 还包含 JS 及其他 isolate 开销。

## 开发

```bash
npm run format
npm run check
npm test
```

公开仓库检查会拒绝私有路径、凭据、个人部署 URL、生成模型/运行时文件及过大的源码文件。CI 不需要 Cloudflare 凭据，会运行格式检查、公开内容检查、离线测试、模型准备和真实 workerd 推理测试。

另见[架构](docs/architecture.md)、[实验研究记录](docs/handover.zh-CN.md)及[第三方来源](THIRD_PARTY_NOTICES.md)。应用源码使用 [Apache-2.0](LICENSE)，下载的模型和依赖保留各自上游许可证。
