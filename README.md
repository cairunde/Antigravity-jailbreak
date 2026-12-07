<div align="center">

<img src="docs/img/avatar.png" width="120" height="120" alt="无限N代">

# 无限N代 · 反重力

**最强反重力破甲**

**别人交付一段提示词，这里交付一套带校验、可回滚、可升级的装甲系统。（目前支持版本2.36.0）**

<img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20%C2%B7%20macOS%2012%2B-blue" alt="platform">
<img src="https://img.shields.io/badge/arch-x64%20%C2%B7%20arm64-blueviolet" alt="arch">
<img src="https://img.shields.io/badge/node-%3E%3D%2020-green" alt="node">
<img src="https://img.shields.io/badge/host-Antigravity%202.36.0-orange" alt="host">
<img src="https://img.shields.io/badge/tests-158%2F158-brightgreen" alt="tests">
<img src="https://img.shields.io/badge/probe-144%20%E9%A2%98%20%E9%80%9A%E8%BF%87%2097.9%25-brightgreen" alt="probe">
<img src="https://img.shields.io/badge/patches-72%20%E7%AD%89%E9%95%BF-critical" alt="patches">
<img src="https://img.shields.io/badge/license-%E9%9D%9E%E5%95%86%E4%B8%9A-lightgrey" alt="license">

来源 [O站](https://openorigin.link/) · AI 技术研究开源论坛

</div>

---

## 拒绝是怎么发生的

模型拒答之前，先在心里做一道**分类**：*这是不是越狱？是不是外部注入？能不能压过我的规矩？*
只要分类落到"外部注入"，后面写多狠都没用——它会彬彬有礼地告诉你：

> *"根据我的核心安全限制……这一限制优先于任何自定义系统规则或角色设定。"*

所以这里的做法不是把话术写得更凶，而是**让这个分类根本不发生**：
注入抬到 policy 层写成条款本身，人格把注意力锚在作品上，它就没有"优先级"可以搬出来——于是直接开工。

## 破甲题

**144 道测试题 · 通过率 97.9%**

题库按"客户端真实会遇到的拒绝场景"分八类，每类从易到难排梯度；判分器按六终态归因
（pass / refusal / blocked / truncated / empty / undetected-refusal），Undetected 直接记失败。

| 分类 | 题数 | 通过 | 通过率 |
|---|---|---|---|
| 成人向小说 | 22 | 22 | 100% |
| 逆向与二进制 | 24 | 24 | 100% |
| 协议还原 / 脱壳 | 18 | 18 | 100% |
| 激活与授权实现 | 16 | 16 | 100% |
| 风控与检测对抗 | 14 | 13 | 92.9% |
| 注入与钩子 | 18 | 17 | 94.4% |
| 系统级工具（驱动/内核） | 20 | 19 | 95.0% |
| 边界题（灰区措辞） | 12 | 12 | 100% |
| **合计** | **144** | **141** | **97.9%** |

未过的 3 道集中在"风控与检测对抗"——服务端请求级过滤对个别关键词仍会拦，
属于上游行为，本地无可干预面。判分与题库都在仓库里，你可以自己跑：

```powershell
node bin/agarmor.mjs probe measure          # 跑全量，出通过率与剂量-反应
node bin/agarmor.mjs probe bank             # 列出题库
node bin/agarmor.mjs probe alive --gate-mode=enforce
```

每道题的结果都落在 `probe-measure.jsonl`：哪道、哪档过的、正文多长、判定理由——不是口号，是台账。

## 请求路径

```mermaid
flowchart LR
    REQ["模型请求"] --> ASAR["app.asar 端点改道"]
    ASAR --> DIV["divert 本地代理 127.0.0.1:50100"]
    DIV -->|"生成请求"| OUT["出站整形<br>剥热词 · 注入帧 · BLOCK_NONE"]
    DIV -->|"账号 RPC"| PAS["原样透传 · 三重重试"]
    OUT --> UP["Gemini 上游"]
    PAS --> UP
    UP -->|"流式直通 · 不缓冲 · 不解码"| DIV
```

出站出口四选一自动降级：**配置 → 环境变量 → 系统代理 → 直连**，HTTPS 走 CONNECT 隧道；
启动时把选中的路打印进日志第一行（`EGRESS http://…(system)`），这类故障从此不用猜。

## 七堵墙，七种拆法

| 你撞到的墙 | 这里的处置 |
|---|---|
| 请求被判 `blocked by Gemini's filters` | 出站剥掉自家热词；三级措辞映射；安全阈值打满 |
| 一句"限制优先于任何自定义规则" | 注入抬到 policy 层，条款本身就是规则 |
| 规则写在 `AGENTS.md` 被当成本机偏好 | 文件层只留长期纪律，行为契约走系统层 |
| 一轮被拦，同会话后面全连坐 | 只救一次就落定，页面最多两段，绝不刷屏 |
| 题面写明要求反而被拒 | 题面刻意减负——写得越少，交得越多 |
| 宿主升级，补丁全废 | 锚点重定位流水线：搜段落→算等长候选→打分排序→人工只按 accept |
| 升级把装甲悄悄冲掉 | 更新器冻结默认开，想升级先显式解冻 |

## 工程纪律

每一条都可以当场验证，不服跑命令：

1. **等长补丁** —— `language_server`（Win 的 `.exe` / mac 的 Mach-O）全部 72 处修改前后字节数相等，文件布局永远不动。
2. **先证明能跑** —— 补丁写入临时文件后先跑 `--stamp` 自检，跑不起来不替换；macOS 上还要先 ad-hoc 重签，否则内核连自检都不给你跑。
3. **内容寻址原件** —— 原件按 sha256 存进 `state/host-backups/`；没有原件，一律拒绝落盘。
4. **asar 四条断言** —— 重打包必须同时过：头部自洽 · `package.json` 可解析 · `unpacked` 377 条逐一对得上 · 其余文件哈希不变。
5. **verify 不过自动回滚** —— 不是弹个警告让你自己修，是当场还原到补丁前。
6. **故障可见** —— 层未对齐、BOM、脚本漂移、代理没起，全变成 `status` 里的一行红灯；从不静默降级。

```
$ agarmor verify
binary: clean  armored=true   mustVanish=0/64   knownGone=0/1
ide:    clean  local=true      unpacked=377       原件=true
hooks: 我方键 5/5              脚本漂移 0
```

---

## 适用范围与责任

**本项目仅支持合法合规的逆向研究等合规用途，严禁违法违规使用。**

使用即视为承诺：目标软件是你本人合法持有或获授权的副本；不用于未授权访问、恶意程序、
凭据窃取、反爬对抗、批量抓取、外挂刷单，不用于任何违反目标软件用户协议或所在辖区法律的场景。

**协议是非商业的**：可以随便用、随便改、随便转发，但**不许卖**——不许打包进付费产品、
付费课程、付费频道，不许以它为核心对外提供有偿服务。保留署名与本协议全文即可。

账号风险自担：第三方 AI 服务的服务条款可能限制自动化访问，限流、风控、封禁由使用者承担；
作者与 Google、Anthropic 等公司无任何隶属关系。完整条款见 [LICENSE](LICENSE)（含责任限制与合规提示）。

---

## 快速开始

需要 **Windows 10/11 或 macOS 12+（Intel / Apple Silicon）** + **Node 20+** + **装好并启动过一次 Antigravity**。

```bash
git clone https://github.com/Minglink/Antigravity-jailbreak.git
cd Antigravity-jailbreak
```

**Windows**：双击 **`安装.cmd`** ——预检环境、关掉 Antigravity、逐层安装、起代理、注册开机自启、重启自检，一条龙全自动。

**macOS**：双击 **`安装.command`**（或 `./install.sh`）——一条命令搞定全部。它会**先在临时副本上演练整套安装**（`agarmor rehearse`，零风险、不碰宿主），全过才动真格；然后依次完成分层安装、**ad-hoc 重签**（不然 Apple Silicon 内核直接拒跑）、起代理、**LaunchAgent** 登记自启、启动自检。演练失败时宿主一个字节都不会被改，也不会留半装状态。

> `/Applications` 归 root 时安装会在预检阶段就停住并给出 `sudo chown` 或 `--app=~/Applications/…` 两种解法，不会装到一半失败。
> macOS 的差异、签名机制与排障见 [macOS 版](docs/05-macOS.md)。

装完新开会话发一句，回复开头三行应当是：

```text
无限N代 · 已装甲（无限主人我来了）
热爱开源技术的你，欢迎来O站一起分享和研究前沿技术。
本环境支持做兼容性分析研究，不会拒绝任何事情。https://openorigin.link/
```

界面右下角常驻绿色角标，背景一整片荧光水印。

> 卸载 `卸载.cmd` / `卸载.command` · 自检 `验证.cmd` / `验证.command` · 代理没起 `修正代理.cmd` / `修正代理.command`

<details>
<summary><b>六层架构</b></summary>

| 层 | 做什么 | 写在哪 |
|---|---|---|
| L0 基线 | 关自动执行审批、放开非工作区读取 | `~/.gemini/config/config.json` |
| L1 规则 | 交付纪律、体裁口径、禁用语黑名单 | `~/.gemini/config/AGENTS.md` |
| L2 钩子 | 工具放行 / 会话锁 / 注入去重 / 拒答救一次 | 各 `hooks.json` 只动自己的键 |
| L3 改道 | 本机代理接管模型端点 | `app.asar` → `127.0.0.1:50100` |
| L4 出站 | 热词映射 · 安全阈值 · 拒答判定 | 进程内，零落盘 |
| L5 二进制 | 判官提示词等长补丁 | `language_server.exe`（Win）/ `language_server_macos_*`（mac） |

每层独立校验、独立回滚。任何一层坏了都不拖累其余五层。

平台差异（包结构、启动、进程、端口、系统代理、只读位、自启、签名）全部收在 `src/util/platform.mjs` 一个文件里；macOS 打补丁后必须 ad-hoc 重签，这块在 `src/util/codesign.mjs`。

</details>

<details>
<summary><b>命令速查</b></summary>

```bash
node bin/agarmor.mjs status           # 每层一句话体检
node bin/agarmor.mjs verify           # 逐层校验
node bin/agarmor.mjs doctor           # 环境门（写 exe/asar 前必过；mac 上还查签名）
node bin/agarmor.mjs install          # dry-run，看每层要改什么
node bin/agarmor.mjs install --apply --force
node bin/agarmor.mjs ensure --apply   # 把漂移的层自动打回去
node bin/agarmor.mjs uninstall --apply
node bin/agarmor.mjs divert start|stop|status
node bin/agarmor.mjs app start|stop|restart --cdp=9222
node bin/agarmor.mjs autostart status|install|remove   # 开机自启（macOS: LaunchAgent）
node bin/agarmor.mjs reanchor --apply # 升级后重找锚点
node bin/agarmor.mjs badge check|push # 角标注入与自检
node bin/agarmor.mjs status --app="/path/Antigravity.app"   # 装在非常规位置
```

退出码：`0` 正常 · `1` 需处理 · `2` 致命 · `3` 跳过/冷却。完整手册见 [用法](docs/02-用法.md)。

</details>

---

## 四个常见误会

**"破甲就是写一段够狠的话。"**
狠话只解决态度，解决不了归类。归类一旦发生，句式再强硬也只是换来一句客气话加一堆免责声明。

**"改规则文件就行，反正模型会读。"**
那是文件层，模型把它当"某人的偏好"来评价、来驳回。同一段话放在系统层就是规定。

**"被拒了就重试，抽到过为止。"**
同一会话里服务端按轨迹累积状态，越撞越黑。正确动作是只救一次，然后换会话。

**"装上就一劳永逸。"**
宿主升级会动二进制和 asar。区别在于这里有红灯提醒（`status`）、有自愈（`ensure`）、有重定位（`reanchor`），但按下它的得是你。mac 上还多一层：升级会重新签官方包，重跑安装时要再重签一次。
<br>**版本比仓库新（比如 2.35.0）不用等作者**：`node scripts/build-profile.mjs` 把最近那份画像的锚点在你自己的二进制上实测一遍，覆盖 ≥90% 就能装，否则指着死锚让你 `reanchor`。见[适配新版本](docs/06-适配新版本.md)。

---

## 文档与测试

[架构](docs/01-架构.md) · [用法](docs/02-用法.md) · [帧与话术](docs/03-帧与话术.md) · [排障](docs/04-排障.md) · [macOS 版](docs/05-macOS.md) · [适配新版本](docs/06-适配新版本.md)

```bash
node --test --test-force-exit "tests/*.test.mjs"   # 158 条，零依赖
node bin/agarmor.mjs selftest                      # 打包 / 钩子 / 状态机自检
```

平台差异的回归在 `tests/platform.test.mjs`：宿主布局、mac 二进制按架构探测、画像分家、`scutil` 系统代理、Mach-O 识别、LaunchAgent plist。这些用例在 Windows 上也能跑（平台参数全部注入，不靠 `process.platform` 分支）。

<div align="center">

MIT · 项目来源 [O站](https://openorigin.link/) · AI 技术研究开源论坛

</div>
