# 模型选择与验收

服务提供三个独立模型，通过文件请求的 `model`、原实时协议的 `session.start.model`，或标准实时接口的 `session.audio.input.transcription.model` 选择。默认仍为 `zipformer-zh`。

| 模型 ID        | 语言 | 模型版本                   | 推理方式                 |
| -------------- | ---- | -------------------------- | ------------------------ |
| `zipformer-zh` | 中文 | 2023-02-23                 | 原有流式 transducer      |
| `moonshine-zh` | 中文 | 官方 2026-08-24 量化部署包 | 增量声学编码和自回归解码 |
| `moonshine-en` | 英语 | 官方 2026-11-02 量化部署包 | 增量声学编码和自回归解码 |

中文和英语 Moonshine 是独立的单语言模型。`language` / `languages[]` 必须符合所选模型，不提供自动语言检测。已鉴权的 `/v1/models` 列出各模型的实际能力。

```bash
curl --fail-with-body "$ASR_BASE_URL/v1/audio/transcriptions" \
  -H "Authorization: Bearer $ASR_API_KEY" \
  -F model=moonshine-zh -F language=zh \
  -F file=@audio.wav -F response_format=verbose_json
```

英语使用 `model=moonshine-en` 和 `language=en`。增加 `stream=true` 可使用原有 OpenAI SSE 增量事件；WebSocket 两套协议同样支持这两个模型。

## 能力与资源边界

Moonshine 复用现有音频格式、字幕、能量 VAD、DSP 降噪、取消、配额和忙时拒绝机制。提供真实的条件 token logprobs；时间戳标记为 `token_commit`，表示稳定 token 被提交的近似时间，不是强制对齐。

为限制交叉注意力缓存，每 10 秒结束一个内部段并重新开始。长文件和实时会话继续按原有总时长限制处理，结果按顺序拼接。强制边界可能影响跨段词语；需要应用自己的录音验证。文件请求在完整声学编码后解码每段，实时请求提交两次解码一致且保留尾部余量的前缀，因此两种模式的识别结果可能不同。

Moonshine 不支持 `keywords` 或 `hotwords` 的词汇偏置，这些非空设置返回 `unsupported_model_capability`。为兼容会自动携带上一句上下文的客户端，`prompt` 可以发送但会被忽略；原 Zipformer 的 `prompt`、`keywords` 和 `hotwords` 词汇偏置保持可用。翻译、说话人区分、语义 VAD 和语言检测仍未提供。

整个 isolate 只保留一个模型和一个活动任务。切换模型会先释放上一模型，重新加载所选资产；不会把多个模型同时常驻。切换有加载开销，适合连续使用同一模型。ORT WASM 上限仍为 96 MiB，平台总 isolate 上限需另外验收。

## 可复现验证

```bash
npm run prepare:models
npm run build
npm test
npm run prepare:benchmark
npm run test:models
ASR_MODEL_PYTHON=.venv/bin/python npm run benchmark:models
```

模型下载固定尺寸和 SHA256，来源见 `config/moonshine.json`。首先对照官方目录的 CRC32C 固定这些 SHA256；后续构建只接受该固定内容。运行时资产从官方 CDN 获取，Hugging Face revision 记录模型家族的 checkpoint 出处，实际部署包由文件 SHA256 标识。

`scripts/moonshine-reference.py` 使用原生 ORT 独立驱动同一套图、前端状态、声学窗口和内部段边界；不调用 Worker 代码。整段声学编码是另一种参考模式，量化图的激活缩放可能随窗口大小变化，不能要求它与增量窗口逐 token 相同。

质量评估使用每种语言各六条固定 FLEURS 测试音频及固定种子的 10 dB 白噪声。中文计算 CER，英语计算 WER；统一 NFKC、小写及去标点，中文另去空白，不归一化数字的拼写。小样本结果不是通用准确率保证。原生参考比较、协议检查、本机采样内存和 Cloudflare 总内存必须分别报告。

证据文件生成到忽略目录 `test/output/`；公开验收记录只包含脱敏后的结果，不包含私有地址、密钥、音频或完整转写。

## 本轮结果

固定样本的文件转写结果如下，完整记录见[验收证据](evidence/moonshine-models.json)。

| 模型           | 干净语音        | 10 dB 白噪声    | 本机文件 RTF |
| -------------- | --------------- | --------------- | ------------ |
| `zipformer-zh` | 中文 CER 25.45% | 中文 CER 30.80% | 0.134        |
| `moonshine-zh` | 中文 CER 12.05% | 中文 CER 42.41% | 0.334        |
| `moonshine-en` | 英语 WER 16.26% | 英语 WER 43.09% | 0.376        |

中文 Moonshine 在这组干净语音上更准确，但白噪声表现和速度均不如 Zipformer，因此继续保留原默认模型。不同语言的 CER 和 WER 不能直接比较。

本机和实际 Cloudflare 均通过模型切换、文件转写、SSE、两套实时协议、logprobs、取消恢复及能力拒绝检查。云端中英文各 60 秒文件均返回完整六段结果，20 秒 SSE 均收到唯一完成事件且增量拼接一致。最终测试部署的独立时间窗观测到总 isolate 峰值 109.15 MiB，CPU 和内存超限计数为零；该窗口只有一个 periodic 样本，不能覆盖未采样的瞬间。

原服务已部署同一份代码并确认模型发现接口。其当日预算在本轮验收前已经耗尽，临时验收额度也不足，因此原服务的新增推理请求仍返回配额错误；已恢复默认 100 次／6,000 秒并保留现有计数。同代码的独立 Cloudflare 部署完成了上述内容和协议验收。原服务的日期预算在下一 UTC 日重置。
