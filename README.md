# YouTube 解析下载 + 字幕

一个油猴脚本：在 YouTube 视频页「订阅」按钮右边注入「下载」入口，浮层面板里分「视频 / 音频」和「字幕」两个页签。

## 安装

1. 装 [Tampermonkey](https://www.tampermonkey.net/) 或 Violentmonkey
2. 点这里安装脚本：[youtube-iiilab-downloader.user.js](https://raw.githubusercontent.com/vuens/youtube-iiilab-downloader/main/youtube-iiilab-downloader.user.js)
3. 打开任意 YouTube 视频页，「订阅」按钮右侧会出现「下载」按钮；快捷键 `Alt+Shift+D` 也能开关面板

## 功能

**视频 / 音频**（默认页签）

- 按清晰度列出 144p～4K，每条标出格式 / 编码 / 帧率 / 体积
- 「视频」「音频」分轨直下，`⧉` 复制直链（可交给 IDM / aria2 / ffmpeg）
- 「合并下载」：在浏览器本地把分轨的视频和音轨合成一个带声音的完整文件，h264+AAC 出 `.mp4`，VP9+Opus 出 `.webm`，不转码、不上传，两路并行下载并按字节报进度

**字幕**

- 读 YouTube 原生字幕轨，按语言列出，导出 SRT / VTT
- 含作者上传字幕与自动生成（ASR）字幕；没有字幕时页签标题会标「（无）」

## 为什么需要「合并下载」

YouTube 的 4K / 2K 只提供 VP9 视频 + Opus 音频两条独立流，部分 mp4 清晰度也是分开的，单独下载只能拿到无声画面。脚本内置自写的 fMP4 / Matroska muxer，边下边拼，产出可直接播放的单个文件，画质无损。

## 实现要点

- 直链由 iiiLab（youtube.iiilab.com）解析，约 6 小时有效并绑定当前出口 IP，过期重开面板即可
- 签名密钥不写在脚本里：首次解析时抓站点前端 bundle，按 数组.map(atob).join('') 同一规则还原，缓存 24 小时
- 大文件走 Range 断点续传，服务器忽略 Range 时整段兜底
- mp4 合并按 `moof` 切分重组 `track_ID` 与 `trun` 时间轴；webm 合并重建 EBML `Tracks` 后按 Timecode 交错 Cluster，样本字节不动
- 字幕读播放器里的 `captionTracks`，`baseUrl&fmt=json3` 取数据，本地转 SRT / VTT
- 面板跟随 YouTube 明暗主题，注入到 `#subscribe-button` 右侧，注入失败时退回右下角悬浮球

## 限制

- 需要支持 `GM_xmlhttpRequest` 的脚本管理器
- 少数网络环境会触发 YouTube 风控，解析失败或字幕为空，此时面板会提示并给出跳转入口
- 仅供个人备份自己有权保存的内容，请遵守所在地法律与 YouTube 服务条款

## 许可

MIT

## 更新日志

- **1.4.5** 签名密钥改为运行时从站点前端 bundle 解析（脚本里不再硬编码），缓存 24 小时；接口回 422 自动清缓存重取
- **1.4.3** 面板分「视频 / 音频」「字幕」两个页签（默认视频）；无字幕时页签标「（无）」；面板加宽到 448px、行内按钮收窄，清晰度描述不再截断
- **1.4.2** 4K / 2K 的 VP9+Opus 支持合并下载（输出 webm）；原合并按钮改名「合并下载」，点击后视频与音轨并行下载
- **1.2.0** 新增字幕导出（原生 captionTracks，本地转 SRT / VTT）
- **1.1.0** 入口改为注入「订阅」按钮右侧
