# 内存与启动优化验收

基线是远端 main 的 `3991277`，已包含 PR #4。保留同一中文 Zipformer 权重、16 kHz 特征、贪心解码、单活动会话及原有接口限制。

## 实现

模型准备阶段验证上游文件的固定 SHA256，再用固定版本 ONNX 1.20.1 / ORT 1.23.2 / NumPy 2.5.5 将批大小 `N` 固定为 1，执行 extended 图优化并保存 ORT 模型。仅特化批大小，不改变音频帧、缓存几何或权重精度。原始清单仍在 `config/model.json`；生成清单和模型位于忽略目录。

运行时让模型 initializer 引用加载进 WASM 的 ORT 模型缓冲区，避免再次复制权重。固定版本 JavaScript 适配器只对显式直接缓冲模式跳过上游的模型内存释放；会话释放完成后由包装器释放一次。普通 ONNX 研究探针继续使用原来的内存所有权规则。加载失败、取消、截断和并发释放分别测试。

没有热词时跳过词表排序、历史切片及每帧 Map 查询；有热词时仍走原有路径。模型缓存和单会话约束不变。

## 结果

固定输入为 5.6115 秒 WAV、`verbose_json`。本机各三次独立 workerd 冷启动，每轮随后四次热请求，依次运行基线与候选；测量期间没有并行推理任务。

| 指标                 |       基线 |     优化后 |
| -------------------- | ---------: | ---------: |
| 本机冷文件请求中位数 |   2.298 秒 |   1.627 秒 |
| 本机热文件请求中位数 |   0.800 秒 |   0.728 秒 |
| 实际 ORT WASM 高水位 | 72.375 MiB | 40.875 MiB |
| 本机采样内存核算峰值 | 108.65 MiB |  71.85 MiB |
| 云端首次观测文件请求 |   6.117 秒 |   5.014 秒 |
| 云端五次热请求中位数 |   0.940 秒 |   0.873 秒 |

云端对照分别使用刚部署的独立临时 Worker。首次请求包含网络、资产获取、模型加载和推理；不是通用冷启动分布，也不是 p95。两组短样本、不同放置位置和主机负载都限制了速度结论。ORT WASM 高水位是实际线性内存，但本机采样内存核算不是 Cloudflare 总 isolate 峰值。

本机和云端固定样本的完整文字、segment 时间戳、tokens 与平均分数哈希一致。59 项离线测试、实际 WASM 的八轮损坏模型加载失败后重载/推理/并发释放、文件格式/热词/SSE/标准实时/取消恢复回归通过。600 秒长音频仍产生 91 段、478 次 partial，排序及结束后恢复通过，WASM 稳定在 40.875 MiB。

Cloudflare GraphQL 对临时 Worker 的 invocation 和 periodic 数据集没有返回样本，包括按实际 namespace binding 查询的结果。因此本轮**没有认证新的云端总 isolate 内存峰值**，不能把上一版 125.87 MiB 观测或本轮 40.875 MiB WASM 数字当作该指标。完整证据与测量边界见 [性能证据](evidence/performance-optimization.json)。

## 构建与复现

```bash
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r scripts/requirements-models.txt
ASR_MODEL_PYTHON=.venv/bin/python npm run prepare:models
npm run build
npm test
npm run test:local
npm run test:features
npm run test:compatibility
npm run test:openai
npm run test:stability
npm run test:endurance
node scripts/build.mjs --model-probe
node scripts/check-model-lifecycle.mjs
node scripts/measure-performance.mjs current
```

构建检查源模型标识、转换脚本及依赖版本，并验证所有生成模型/分片的长度与 SHA256。ORT 序列化可能因运行次数/架构不同而字节不同；这不是重新训练，也不声称输出文件逐字节可复现。每次发布必须保存该次实际生成资产的清单及模块哈希，功能验收和部署使用同一组文件。转换配方未变化且缓存校验通过时复用该组文件。

`node scripts/measure-performance.mjs <label> <module-directory> <asset-directory>` 可验证已保留的基线模块/模型组合；`scripts/measure-cloud-performance.mjs` 从私有 `ASR_PERFORMANCE_TARGETS` JSON 读取独立部署的 HTTPS origins，输出不含 URL/密钥。生产转写额度未因本轮测试而重置或提高；临时 Worker 的预算与生产独立。

先加载小模型、降低运行时图优化级别、关闭预打包等实验没有显示一致收益，未纳入交付。保留 96 MiB ORT 上限，避免把压低上限本身当成降低实际内存占用。
