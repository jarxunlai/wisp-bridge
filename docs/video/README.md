# Wisp Bridge 科普短视频

[![Wisp Bridge 科普视频](cover.jpg)](wisp-bridge-video.mp4)

- 成片：[wisp-bridge-video.mp4](wisp-bridge-video.mp4)（1:47 · 1920×1080 · 30fps · 中文配音 + 硬字幕）
- 字幕：[subtitles.srt](subtitles.srt)（上传视频平台时可作为外挂字幕）
- 分镜与旁白：[分镜稿.md](分镜稿.md)

## 内容结构

1. 痛点：内网文献的正文、补充表、审稿意见需要逐个另存再导入
2. 介绍：油猴脚本 + 本地小程序
3. 原理：已登录页面 → 脚本 → `127.0.0.1:19421` 本地接收端 → Wisp Study 官方扩展接口
4. 安装：把 README 中的一键安装提示词交给 AI 助手，最后在 Tampermonkey 点一下「安装」
5. 使用（实拍）：W 小圆标 → 候选文件面板 → 送入后 ✓已存
6. 结果（实拍）：Wisp Study 中的条目与附件、`/logs` 诊断页
7. 片尾：项目地址

实拍素材使用开放获取文章 Garrido-Trigo et al., *Nat Commun* 14, 4506 (2023)，写入的是专门新建的「测试」库。

## 重新生成

源文件在 [`src/`](src/)：

| 文件 | 作用 |
| --- | --- |
| `script.json` | 分镜画面说明与逐句旁白 |
| `tts.mjs` | 逐句调用 OpenAI 兼容 `/v1/audio/speech`（默认本机网关 `127.0.0.1:3425`，`zz-api/gpt-4o-mini-tts`，nova）生成 `audio/*.wav`，语速异常的句子会自动重试 |
| `build-audio.mjs` | 拼接旁白为 `narration-full.wav`，并生成 `timeline.json`、`../subtitles.srt`、`../分镜稿.md` |
| `video.html` | 全部动画场景，由 `seek(t)` 逐帧驱动，可直接用浏览器打开 `video.html?play` 预览 |
| `render.mjs` | 用 Playwright 驱动 Chromium 逐帧截图，经 ffmpeg 与旁白合成 `../wisp-bridge-video.mp4` |
| `shots/` | 实拍截图（已避开真实文献库名称） |
| `capture-wisp.ps1` | 只截取 Wisp Study 主窗口 |

```bash
cd docs/video/src
npm ci
node tts.mjs            # 可选：重新生成配音（结果每次略有不同）
node build-audio.mjs
node render.mjs stills  # 抽帧检查
node render.mjs video   # 输出 ../wisp-bridge-video.mp4
```

`render.mjs` 默认使用 Playwright 缓存的 `chromium-1228`，其他路径可通过环境变量 `CHROME_PATH` 指定。
