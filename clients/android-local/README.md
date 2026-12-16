# happy-nav-local —— 完全手机端版 App（脱敏源码）

和鱼的开心导航的**纯本机版**：Node 服务整包塞进 APK，App 启动时在本机
`127.0.0.1:3000` 起一个 Node 进程，WebView 直接连它。断网也能用
（AI 对话除外，那部分要连自己的大模型接口）。

- 包名：`com.happynav.local`
- 运行时：nodejs-mobile **v18.20.4**（arm64-v8a / armeabi-v7a / x86_64 三 ABI 单包）
- 版本：**1.12**（versionCode 13；页面 / 万象牌 / 与鱼 / 心有灵犀 / 海龟汤 / 猜词 / 并肩割草 / 自建小游戏 HappyPlay / 四层记忆 / 语音消息 / 后台常驻 / 消息通知）
- 与 `clients/android/`（套壳指向线上服务器的版本）**完全独立**：这个是把服务端
  整套搬进手机跑。

> **为什么之前「没上传」**：本目录在 `0b29cbe` 上传过 **v1.1 记忆层版**（32 个文件），
> 但之后的 **v1.2 工具循环**、**v1.3 三款游戏（海龟汤 / 并肩割草 / 心有灵犀人机）
> 与多场景 AI 适配器**一直只存在于本机工程，从未同步到仓库。本次提交补齐了这段
> 增量、对齐到 1.3.0，并对整个目录做了彻底脱敏。

> **本仓库只含源码、构建脚本、文档与脱敏后的示例 workspace。**
> **不含任何真实记忆、真实聊天数据、密钥、APK、签名文件与大体积二进制资源。**
> 自用版需自行放入真实记忆文件与二进制资源（见下文两节）。

## 目录

```
app/
├─ AndroidManifest.xml            minSdk 24 / targetSdk 34 / usesCleartextTraffic
├─ res/values/strings.xml         app_name 等基础资源（aapt2 需要）
├─ src/com/happynav/local/
│   ├─ MainActivity.java          账号名弹窗 → 加载前端 → 起 Node → 轮询端口 → WebView
│   ├─ NodeRunner.java            assets 解压（保留用户数据）+ 保证 Node 只启动一次
│   └─ LocalServerService.java    常驻前台服务：重建时拉起 Node；轮询新消息并发系统通知
├─ jni/native-lib.cpp             导出 startNode()，调用 node::Start
├─ include/node/                  nodejs-mobile 头文件（★不入库，自行准备）
├─ jniLibs/arm64-v8a/             libnode.so 等运行时（★不入库，自行准备）
└─ assets/nodejs-project/         App 运行时解压到 filesDir 的 Node 工程
    ├─ main.js                    入口：起 server.js
    ├─ server.js                  零依赖 HTTP 服务（页面 + API）
    ├─ config.json                AI 配置（llmBase / llmKey / llmModel），key 出厂为空
    ├─ engine.js / content.js     万象牌规则与卡牌数据
    ├─ yu.js                      与鱼（本机版按单设备隔离数据）
    ├─ lx.js                      心有灵犀
    ├─ soup.js / soup-content.js  海龟汤
    ├─ survivor.js / survivor_coop.js  并肩割草（单人 / 联机）
    ├─ guess.js                   猜词（双人轮流提问 / 猜词，可加赛）
    ├─ happyplay.js               自建小游戏（游戏库 / 与鱼小卡片 / 联机房间 / 自动陪玩）
    ├─ happyplay/                 bridge.js + pilot.cjs（复用 happy-play 的房间协议）
    ├─ ai-hook.js                 自动回复 hook（接 LLM + 多场景适配器 + HappyPlay 工具）
    ├─ edge-tts.js                语音合成
    ├─ public/                    前端页面
    │   ├─ index.html / yu.html / chat.html / gomoku.html
    │   ├─ landscape.js           小游戏自动横屏（首页开关控制）
    │   ├─ game/index.html        万象牌
    │   ├─ lingxi/index.html      心有灵犀
    │   ├─ soup/index.html        海龟汤
    │   ├─ guess/index.html       猜词
    │   ├─ happyplay/index.html   自建小游戏（游戏库 / 自建按钮）
    │   ├─ happyplay/games/       内置三款示例（首次启动播种到 data/happyplay/games）
    │   ├─ survivor/             并肩割草（src/ 源码、data/ 配置、vendor/ 三方库；src/mobile.js 手机竖屏）
    │   └─ music/manifest.json    曲目清单（★mp3 不入库）
    └─ workspace/
        ├─ AGENTS.md              通用示例人设（模板，非真实人设）
        └─ memory/                记忆层：bridge/blocks/adapters/store/constants/llm
workspace.example/               ★空白示例：AGENTS.md / MEMORY.md / mood.json / config.json
build.sh                          手写构建流水线（aapt2 → javac → d8 → clang++ → 打包 → 签名）
tools/pack_apk.py                 python zipfile 打包（.so/.arsc/.dex/.mp3 不压缩）
.gitignore                        明确排除构建产物 / 二进制 / 运行态真实数据
```

`app/assets/nodejs-project` **不是**在 PC 上跑的，它是 App 的资产：第一次启动时
`MainActivity` 把它整目录拷到 `/data/data/com.happynav.local/files/nodejs-project`，
然后 `node::Start` 从这个目录跑 `main.js`。改完 JS 必须重新打包 APK 才会生效。

## 依赖准备（不入库，需自己下）

构建机上的 SDK 根目录由 `build.sh` 顶部的 `SDKROOT` 指定，默认值是一个通用占位路径，
**换机器请改成自己的实际路径**：

| 依赖 | 版本 | 期望路径 |
|---|---|---|
| JDK | 17 | `$SDKROOT/jdk/jdk-17.0.21+9` |
| build-tools | 34.0.0 (android-14) | `$SDKROOT/bt/android-14`（要 aapt2 / d8 / zipalign / apksigner） |
| platform | android-34 | `$SDKROOT/plat/android-34`（要 android.jar） |
| NDK | r26d | `$SDKROOT/ndk/android-ndk-r26d` |

nodejs-mobile（v18.20.4 的 `nodejs-mobile-v18.20.4-android.zip`）解压后手动拷两样东西：

```bash
cp nodejs-mobile/bin/arm64-v8a/libnode.so  app/jniLibs/arm64-v8a/
cp -r nodejs-mobile/include/node            app/include/
```

`libc++_shared.so` 不用手动拷，`build.sh` 发现缺了会自己从 NDK 取。
`app/include/`、`app/jniLibs/` 及所有 `*.so` 都已在 `.gitignore` 里。

## 需自备的资源（★本仓库故意不收录）

以下都是体积大、或带版权、或可能含元数据的二进制文件，**全部排除**，
请从本机原始工程或官方渠道自行放入对应目录后再构建：

| 资源 | 位置 | 体积 | 说明 |
|---|---|---|---|
| Node 运行时 `libnode.so` 等 | `app/jniLibs/arm64-v8a/` | 约 51MB | nodejs-mobile 官方包 |
| node 头文件 | `app/include/node/` | 约 1.3MB | 同上 |
| 背景音乐 13 首 mp3 | `public/music/*.mp3` | 约 25MB | 免费素材，见 `public/survivor/src/music.js` 的出处 |
| Boss 贴图 3 张 png | `public/survivor/assets/` | 约 16MB | 单张 4.9~5.9MB |
| 战斗背景 jpg / favicon | `public/survivor/public/` | 约 0.3MB | |
| 表情库图片 | `workspace/memes/`、`workspace/pics/` | 约 20MB | 运行态资源，含私人备注，整体不入库 |
| APK / idsig / keystore | `build/` | 单包 74~115MB | 构建产物，绝不入库 |

源码、页面、配置、游戏 `src/` 脚本、`data/*.json`、三方 `vendor/*.js` 等**纯文本文件均已收录**。
本机工程里的 `build/`（APK / idsig / keystore / 中间产物）、`_stage/`（**旧暂存副本，
不是最终代码，整体不入库**）、`app/include/`、`app/jniLibs/` 也一律排除；
`app/assets/nodejs-project/data/` 只保留各子目录的 `.gitkeep` 占位以维持目录结构，
真实聊天记录 / 上传 / 房间存档不会进仓库。

## 隐私与示例 workspace（重要）

**本仓库不含任何真实数据。** 下列文件是运行态真实数据，全部在 `.gitignore` 里：

- `workspace/MEMORY.md`（真实记忆）
- `workspace/data/mood.json`（真实心情 / 亲密度）
- `workspace/memory/data/*.json`（长期记忆 / 摘要 / 适配数据）
- `workspace/chatlog.jsonl`（聊天流水）
- `app/assets/nodejs-project/data/`（聊天记录、上传、房间存档）

`workspace/AGENTS.md` 在仓库里是**通用示例人设模板**，不是任何人的真实人设。

自用版做法：从 `workspace.example/` 复制 `AGENTS.md`、`MEMORY.md`、`mood.json`、
`config.json` 到 `app/assets/nodejs-project/workspace/` 对应位置，按自己情况填写；
`config.json` 的 `llmKey` 保持为空，在 App 的「设置 → AI 设置」里填自己的 key，
key 只留在本机、不进仓库。

**脱敏说明**：上传前对全部文本做了两轮扫描，已把内网 IP 与实值端口、服务器绝对路径、
含用户名的本机路径、示例签名口令、私下称谓与人设、服务器指纹等替换为通用占位值；
真实记忆文件一律不入库。详见提交记录。

## 构建

```bash
cd clients/android-local
bash build.sh
```

产物：`build/happy-nav-local-1.12.apk`（三 ABI 的 libnode.so 一起打包，约 230MB）。

自签名说明：`build.sh` 顶部的 `KS_PASS` / `KS_ALIAS` 与 `build/happynav.keystore`
是**示例口令、别名与调试用 keystore，不是真实凭据，也不随仓库发布**（`build/`
已在 `.gitignore` 中）。**正式发布请替换成自己的口令，并用 `keytool` 自行生成
keystore**；这里的产物只适合自己装机，不要拿去上架。

```bash
adb install -r build/happy-nav-local-1.12.apk
adb shell am start -n com.happynav.local/.MainActivity
adb logcat -s NodeSpike NodeJS      # 看 Node 启动日志
```

## 第一次使用

1. 打开 App，第一次会弹窗让你**设置账号名**（本机唯一显示名，例如「小鱼」）。
   账号名存在 `filesDir/local-admin.txt`，之后启动不再询问；与鱼、聊天室、五子棋、
   万象牌、海龟汤、猜词等板块都直接读它，页面内不再单独输入名字。
2. 想改名字：首页「设置 → 通用 → 账号名」保存后，各板块下次进入就跟着变。
3. 等顶部状态从「Node 启动中…」变成「已连接 127.0.0.1:3000」。
4. 点右上角「设置」→ 切到「AI 设置」页签，填自己的大模型 key
   （接口默认 `https://api.deepseek.com/v1`，模型 `deepseek-chat`），
   点「保存并测试」：会自动发一条最小请求，页面直接提示 ✅ 成功或 ❌ 失败原因。
5. **不填 key 也能用**：页面、游戏、音乐都正常，只是不会自动回复。
   留空保存**不会**覆盖已经存好的 key；要抹掉用「清除 key」。
6. 第一次发语音 / 用麦克风时，系统会弹录音权限，允许后 WebView 才能录音；
   `RECORD_AUDIO` / `MODIFY_AUDIO_SETTINGS` 已写进 Manifest。

## 升级数据保留

`ASSET_VERSION` 变化时不再整目录删除 `nodejs-project`，只覆盖代码文件；
`data/`（聊天、房间存档、上传）与 `workspace/` 下的人设 / 记忆 / 心情 / 表情库
原样保留，升级安装不会清空用户数据。首次安装仍会写入示例 `AGENTS.md` / `MEMORY.md`。

## 签名：必须始终沿用同一张证书

- 自用发版密钥：`build/spike.keystore`（alias `spike`），**不进仓库、不要重新生成**。
- 证书 SHA-256：`7fd17b8b480012e54407b1d689ae57fef330e24787e2b6b5211b4129e5d561ff`
  （1.4 / 1.5 / 1.6 / 1.7 已核对一致）。
- `build.sh` 现在有两道闸：keystore 缺失直接中止（不再自动生成）；签名后校验
  证书 SHA-256，与上面不一致也中止。这样换签名会当场失败，不会悄悄发出去。
- 换签名的唯一后果：老用户必须卸载重装，而本地聊天 / 记忆都在应用私有目录，
  卸载即清空。所以请把 `spike.keystore` 和密码离线备份两份；构建机迁移时先恢复再构建。

## AI 能力边界（现状）

- **只出文字**：当前所有场景（与鱼、海龟汤主持、心有灵犀、连麦等）都是纯文本
  请求 / 回复；没有图像生成，也不会把图片发给多模态模型。
- **没有工具循环**：一条用户消息 = 一次模型调用，不会自动多轮调用工具、
  不会联网检索、不会自己执行动作。
- **可改到的程度**：
  - 画图：在 Node 侧加一个 `images/generations` 调用并把图片落盘 / 内联，
    前端加展示即可；取决于你用的模型服务是否支持，改动量中等。
  - 工具循环：`ai-hook.js` 里按 OpenAI tools 协议加最多 N 轮循环 + 白名单工具，
    改动量中等，但要不卡顿需限制轮数和超时。
  - 联网检索：优先接搜索 API（需要额外 key）；直接抓网页在手机上还涉及网络权限、
    正文提取和来源可信度，建议只在明确场景开。
  - 这三项都需要额外 API / key，且会增加耗电与费用；当前 1.7 不包含。

## 消息通知（1.7）

- 触发：小鱼 / AI 在聊天室（`/chat`）或与鱼（`/yu`）发出新消息时在通知栏提醒；
  自己在页面发的消息不提醒。
- 点击：聊天室通知带 `?room=房间号`，进 App 后自动进对应房间；与鱼通知回到 `/yu`。
- 前台不打扰：Activity `onResume/onPause` 维护前台标记，前台时轮询只推进游标、不弹通知。
- 后台 / 进程回收：`LocalServerService` 常驻 + `START_STICKY`；进程重建后重新拉起 Node，
  轮询线程按 SharedPreferences 里的游标继续拉取，消息本身已落在文件里，不会漏。
- 实现选择：Node 只把事件追加到 `data/notifications.jsonl`（`data/` 受升级保护），
  Android 前台服务每 4 秒回环请求 `/api/notifications?since=...` 再发系统通知。
  没走 JNI / 原生 addon：libnode 是预编译的 nodejs-mobile，三个 ABI 各编一个 addon
  且要在 Node 线程里 Attach Java，失败面大；本地回环轮询开销可以忽略，进程重建后也能自动恢复。
- 通知权限：Android 13+ 首次启动请求 `POST_NOTIFICATIONS`；拒绝后通知不展示，但服务与消息不受影响。
- 渠道：「消息提醒」高优先级（可横幅 / 声音 / 震动）；常驻服务仍是低优先级「本地服务」。

## 已知限制

- 记忆是本地文件：四层记忆落在 `workspace/memory/data/*.json`，
  重装 / 清数据就没了，也不会同步到其它设备。
- 32 位 x86 模拟器仍不支持（本地只有 arm64-v8a / armeabi-v7a / x86_64 的 libnode）。
- 消息通知只覆盖小鱼 / AI 发来的消息（本机版没有远端真人）；轮询间隔 4 秒，
  不是毫秒级实时；国产 ROM 需允许自启动 / 后台，通知权限被拒时不会提醒。
- 没有登录系统：本机版打开即用，账号名只是本机显示名；不走服务器版的注册 / 登录 / 权限那一套。
