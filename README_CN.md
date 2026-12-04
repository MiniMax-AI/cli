<img src="https://file.cdn.minimax.io/public/MMX-capabilities.png" alt="MiniMax" width="100%" />

<p align="center">
  <strong>MiniMax AI 开放平台官方命令行工具</strong><br>
  专为 AI Agent 打造。在任意 Agent 或终端中生成文字、图像、视频和语音。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/mmx-cli"><img src="https://img.shields.io/npm/v/mmx-cli.svg" alt="npm version" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg" alt="Node.js >= 18" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="https://platform.minimax.io">国际版平台</a> · <a href="https://platform.minimaxi.com">国内版平台</a> · <a href="https://platform.minimaxi.com/docs/token-plan/minimax-cli">例子</a>
</p>

## 功能特性

- **文本对话** — 多轮对话、流式输出、系统提示词、JSON 格式输出
- **图像生成** — 文生图，支持比例和批量控制
- **视频生成** — 异步生成，进度追踪
- **语音** — 语音合成（30+ 音色、语速调节、流式播放）与语音识别（音频转文字，支持 json、verbose_json、srt、vtt）
- **图像理解** — 图片描述与识别
- **网络搜索** — MiniMax 搜索引擎
- **双区域** — 国际版（`api.minimax.io`）和国内版（`api.minimaxi.com`）自动切换

<img src="https://file.cdn.minimax.io/public/MMX-CLI-help.png" alt="MiniMax" width="100%" />

## 安装

```bash
# AI Agent 使用（OpenClaw、Cursor、Claude Code 等）：添加 Skill 到你的 Agent
npx skills add MiniMax-AI/cli -y -g

# 或全局安装 CLI 在终端中使用
npm install -g mmx-cli
```

> 需要 [Node.js](https://nodejs.org) 18+

> **需要 MiniMax Token 套餐** — [国际版](https://platform.minimax.io/subscribe/token-plan) · [国内版](https://platform.minimaxi.com/subscribe/token-plan)

## 快速开始

```bash
# 认证（交互式 — 选 MiniMax OAuth 或粘 API Key）
mmx auth login

# 或者非交互
mmx auth login --api-key sk-xxxxx

# 开始创作
mmx text chat --message "你好，MiniMax！"
mmx image "一只穿宇航服的猫"
mmx speech synthesize --text "你好！" --out hello.mp3
mmx speech transcribe --file meeting.mp3
mmx video generate --prompt "海浪拍打礁石"
mmx search "MiniMax AI 最新动态"
mmx vision photo.jpg
mmx quota
```

## 命令参考

### `mmx text`

`text chat` 和 `text repl` 默认使用 `MiniMax-M3.1-Flash`；显式指定的 `--model` 或已保存的 `default-text-model` 优先。Token Plan、MiniMax Code 和按量付费 Key 均可使用该模型。详见[模型调用文档](https://platform.minimax.cn/docs/guides/text-generation#agent)。

```bash
mmx text chat --message "写一首诗"
mmx text chat --model MiniMax-M3.1-Flash --message "你好" --stream
mmx text chat --system "你是编程助手" --message "用 Go 写 Fizzbuzz"
mmx text chat --message "user:你好" --message "assistant:嗨！" --message "你叫什么名字？"
cat messages.json | mmx text chat --messages-file - --output json
mmx text chat --image photo.jpg --message "这是什么品种的狗？"
mmx text chat --image before.png --image after.png --message "这两张图有什么不同？"
```

### `mmx image`

```bash
mmx image "一只穿宇航服的猫"
mmx image generate --prompt "科技感 Logo" --n 3 --aspect-ratio 16:9
mmx image generate --prompt "山水画" --out-dir ./output/

# MiniMax-H3-Image 文生图
mmx image generate --model MiniMax-H3-Image --prompt "一只橘猫趴在窗台上晒太阳，午后暖光，胶片质感" --aspect-ratio 16:9 --area 2K
mmx image generate --model MiniMax-H3-Image --prompt "极简海报" --size 2720x1536 --output-format png --n 2

# MiniMax-H3-Image 图像编辑（1~16 张参考图，按顺序对应图1、图2…）
mmx image generate --model MiniMax-H3-Image --prompt "把图1里的猫换成图2里的柴犬，保持背景不变" --image cat.jpg --image https://example.com/dog.png
```

MiniMax-H3-Image 不传 `--image` 时调用 `/v1/images/generations`（文生图），传 `--image` 时调用 `/v1/images/edits`（图像编辑）。输出尺寸二选一：`--size 宽x高`（面积 655,360~20,000,000 像素、宽高比 1:3~3:1），或 `--aspect-ratio` + `--area 1K|2K|4K`（默认 4K）。`--no-prompt-enhance` 可关闭文生图的 Prompt 增强，此时须指定 `--size` 或具体的 `--aspect-ratio`。单张失败（如未通过内容安全检查）不会中断其它图片，文件按原始张序命名，失败原因输出到 stderr（`--quiet` 时也会输出）。使用 `--response-format base64` 时，总输出面积（`n` × 宽 × 高）上限为 png 20,000,000 像素、jpg/webp 80,000,000 像素；`size` 为 auto 时每张按 `--area` 计（4K 按 4096 × 4096），超出会在本地直接报错。

H3-Image 接口不支持幂等，超时重试会重复生成并计费，因此 CLI 不会自动重试，并把该请求的超时下限设为 600 秒（与服务端一致）。`--seed`、`--prompt-optimizer`、`--subject-ref` 仅适用于 image-01。

### `mmx video`

```bash
# Hailuo-2.3（视频生成 V1）
mmx video generate --prompt "海浪拍打礁石" --download sunset.mp4
mmx video generate --prompt "机器人作画" --async

# MiniMax-H3（视频生成 V2）
mmx video generate --api-key "$MINIMAX_API_KEY" --model MiniMax-H3 --prompt "夕阳下的海浪"
mmx video generate --api-key "$MINIMAX_API_KEY" --model MiniMax-H3 --prompt "主体向前行走" --image start.jpg
mmx video generate --api-key "$MINIMAX_API_KEY" --model MiniMax-H3 --prompt "保持相同角色和动作" --reference-image character.png --reference-video motion.mp4

mmx video task get --task-id 123456
mmx video task get --task-id 424010985738629 --model MiniMax-H3
mmx video download --file-id 176844028768320 --out video.mp4
```

MiniMax-H3 会在发送前检查本地文件和 Base64 数据：图片不超过 30 MB、参考视频不超过 50 MB、参考音频不超过 15 MB、JSON 请求体总计不超过 64 MB。所有素材的尺寸、宽高比、时长、帧率和编码格式仍由 API 服务端校验。

`--region` 是 CLI 原有的全局选项，不是 H3 参数。正常生成视频无需填写，CLI 会使用已保存或自动识别的区域。H3 默认使用 2K、5 秒，文生视频默认比例为 16:9。如需 768P 输出，请使用 `--resolution 768P`。

### `mmx speech`

```bash
mmx speech synthesize --text "你好！" --out hello.mp3
mmx speech synthesize --text "流式输出" --stream | mpv -
mmx speech synthesize --text "Hi" --voice English_magnetic_voiced_man --speed 1.2
echo "头条新闻" | mmx speech synthesize --text-file - --out news.mp3
mmx speech voices
```

```bash
# 语音识别（asr-1.0）
mmx speech transcribe --file meeting.mp3
mmx speech transcribe --file call.mp3 --language zh
mmx speech transcribe --file talk.mp3 --response-format verbose_json --output json
mmx speech transcribe --file talk.mp3 --response-format srt --out talk.srt
mmx speech transcribe --file long.mp3 --stream
```

`mmx speech transcribe` 支持 wav、aiff、flac、m4a、mp3、aac、opus、ogg 格式，音频上限为
50 MB / 500 秒。**超过 50 MB 会在上传前直接报错**；500 秒时长上限由服务端校验。
不传 `--language` 时启用混合语言识别。`--response-format json`（默认）输出转写文本，
`verbose_json` 附带说话人标识与分段 时间戳，`srt` / `vtt` 直接返回字幕文档；
`n_speakers` 与 `segments` 属于响应字段，需加 `--output json` 才能看到。
`--stream` 逐段输出文本，仅支持 `json`；当 stdout 不是终端时会汇总为单个 JSON 结果，
除非显式传 `--output text`。`mmx speech recognize` 是 `mmx speech transcribe` 的别名。

### `mmx vision`

```bash
mmx vision photo.jpg
mmx vision describe --image https://example.com/img.jpg --prompt "这是什么品种的狗？"
mmx vision describe --file-id file-123
```

### `mmx search`

```bash
mmx search "MiniMax AI"
mmx search query --q "最新动态" --output json
```

> `/v1/coding_plan/search` 接口单次最多返回 10 条结果，目前不支持翻页参数（参见 #107）。如需不同结果，请调整查询关键词。

### `mmx auth`

```bash
mmx auth login                              # 交互式：选 OAuth (Global / 中国) 或粘 API Key
mmx auth login --api-key sk-xxxxx           # 直接保存 API Key
mmx auth login --recommend                  # 跳过 3 选 1 菜单，弹出 region 选择器
mmx auth login --recommend --region=global  # 直接 OAuth → api.minimax.io
mmx auth login --recommend --region=cn      # 直接 OAuth → api.minimaxi.com
mmx auth status
mmx auth refresh
mmx auth logout
```

请使用 `mmx auth status` 作为认证状态的权威检查方式。OAuth 与 API Key 凭据
都保存在 `~/.mmx/config.json` 里，**两者互斥** —— 用一种登录会清掉另一种。
也可以每次通过 `--api-key` 直接传入。使用 API Key 登录时，会自动同时探测
Global 与中国两个 region，选用能通过的那个。

### `mmx config` · `mmx quota`

```bash
mmx quota
mmx config show
mmx config set --key region --value cn
mmx config set --key default-text-model --value MiniMax-M3.1-Flash
mmx config export-schema | jq .
```

### `mmx agent setup`

一键为 Claude Code、Codex、Grok Build、OpenCode、Hermes、Pi、[Oh my Pi](https://github.com/can1357/oh-my-pi)、Zed 或 DeepSeek Harness 配置 MiniMax，并保留配置文件中的其他设置。不带选项时进入交互式向导；带选项时自动使用非交互模式，便于脚本调用。

```bash
mmx agent setup
mmx agent setup --agent codex --agent claude-code --api-key "$MINIMAX_API_KEY" --region global
mmx agent setup --all --api-key "$MINIMAX_API_KEY" --region cn --output json
mmx agent setup --agent oh-my-pi --api-key "$MINIMAX_API_KEY" --region cn
# --agent omp 是 --agent oh-my-pi 的别名
```

`agent setup` 对订阅 Key 和按量付费 Key（`sk-api-...`）都默认使用 `MiniMax-M3.1-Flash`。非交互模式下可用 `--model` 覆盖该选择。

写入前会验证 Key 和所选区域；修改已有文件时会创建备份。可用 `--dry-run` 预览且不会发起联网请求。在交互式向导中，兼容且未在 `PATH` 中检测到的 Agent 会出现在第二个安装多选列表，并通过官方软件包或安装脚本安装。Hermes 仅执行官方核心 CLI 安装阶段，跳过可选系统软件包、Node 工作区、浏览器、计算机控制、初始化和网关阶段。安装完成后，mmx 会保留安装器生成的其他设置并写入 MiniMax 配置。平台或依赖检查不通过的 Agent 会说明原因并保持仅配置。非交互调用仍只写配置，且该命令不会启动 Agent。

Oh my Pi 使用原生 `~/.omp/agent/models.yml` 和 `config.yml`（已有 `.yaml` 文件会原地更新），遵循 `OMP_PROFILE` / `PI_PROFILE`、`PI_CONFIG_DIR` 和默认 profile 的 `PI_CODING_AGENT_DIR` 配置。仅有旧版 JSON 配置时，请先运行一次 `omp` 完成迁移。交互式安装使用官方预编译二进制安装器，无需 Bun 或 npm。

### `mmx update`

```bash
mmx update
mmx update latest
```

## 贡献者

<a href="https://github.com/MiniMax-AI/cli/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=MiniMax-AI/cli" />
</a>

## 许可证

[MIT](LICENSE)
