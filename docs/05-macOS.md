# macOS 版

## 一句话

同一套六层，同一套 CLI，同一套校验；macOS 上多两个 Windows 没有的硬约束——**包结构**和**代码签名**。这两条都在代码里处理好了，本文说清它们是什么、在哪一层被处理、出问题时怎么救。

## 与 Windows 的差别

| | Windows | macOS |
|---|---|---|
| 宿主形状 | 解包目录 `%LOCALAPPDATA%\Programs\antigravity` | 应用包 `/Applications/Antigravity.app` |
| 二进制 | `resources\bin\language_server.exe` | `Contents/Resources/bin/language_server_macos_arm`（Intel 版是 `_x64`） |
| asar | `resources\app.asar` | `Contents/Resources/app.asar` |
| 更新器配置 | `resources\app-update.yml` | `Contents/Resources/app-update.yml` |
| 启动 | WMI `Win32_Process.Create` | `open -n -a Antigravity.app --args …`（LaunchServices） |
| 关进程 | `taskkill /F` | `SIGTERM` → `SIGKILL` |
| 进程探测 | `tasklist` | `ps -Aww -o pid=,command=` |
| 端口探测 | `netstat -ano` | `lsof -nP -iTCP:50100 -sTCP:LISTEN` |
| 系统代理 | 注册表 `Internet Settings` | `scutil --proxy` |
| 只读位 | `attrib +R` | `chmod a-w` |
| hosts | `%WINDIR%\System32\drivers\etc\hosts` | `/etc/hosts` |
| 自启 | 「启动」文件夹快捷方式 | `~/Library/LaunchAgents/*.plist`（LaunchAgent） |
| 改完文件之后 | 无 | **必须 ad-hoc 重签**（下一节） |

平台差异全部关在 `src/util/platform.mjs` 一个文件里；层代码里没有 `if (isMac)` 去改行为，只有签名和路径这类真差异。

## 签名：为什么这是 mac 版的核心

两件事，Windows 都没有对应物：

**1. Apple Silicon 上任何可执行文件都必须有有效签名。**
改 `language_server_macos_arm` 一个字节，签名就失效，内核直接 `SIGKILL`（终端里看到 `Killed: 9`）。连"打完跑一下看看"都做不到。所以流程被改成：

```
生成补丁 → 写 .new → codesign --force --sign - .new → --stamp 自检 → 替换 → 整包重签 → verify
```

顺序不能反：**先签、再自检、再落盘**。签名失败就不替换，原件还在。

**2. 改 `Contents/Resources/app.asar` 会破坏包封印（bundle seal）。**
已装好的应用通常还能启动（内核只校验主可执行文件），但更新器、LaunchServices、首次启动校验可能炸。所以 asar 落盘后也整包重签一次，并把 `com.apple.quarantine` 摘掉。

重签是 **ad-hoc**（`codesign --force --sign -`）：

- 不需要开发者证书，也不需要 sudo（前提是当前用户对包有写权限）；
- 会尽量保留原件里的 entitlements（Electron 的 JIT 要靠它）；
- 代价是签名身份不再是 Google 的——对"签名身份"较真的地方（公证、部分 MDM）行为会变。

自己复核：

```bash
node bin/agarmor.mjs doctor          # 「app 签名自洽」这一项
codesign --verify --deep --strict /Applications/Antigravity.app
codesign -dv --verbose=2 /Applications/Antigravity.app   # Signature=adhoc 说明是重签过的
```

签名彻底乱了（比如误改文件后没重签）：

```bash
codesign --force --deep --sign - /Applications/Antigravity.app
```

## 装

前置：macOS 12+（Intel / Apple Silicon 都行）+ Node 20+ + **装好并启动过一次** Antigravity。

```bash
git clone https://github.com/Minglink/Antigravity-jailbreak.git
cd Antigravity-jailbreak
```

双击 **`安装.command`**（Finder 里双击即在终端里跑），或者：

```bash
./install.sh
```

装的流程：预检 → 关应用 → **演练** → 逐层安装 → 起代理 → 登记自启 → 启动自检。

**演练（`agarmor rehearse`）是 mac 这条链的核心**：把 `app.asar` / `language_server` / `app-update.yml` 复制到 `state/rehearsal/` 下（APFS 上是 `cp -c` 写时克隆，秒级），在副本上真跑一遍 binary / ide / update 三层 —— 含 ad-hoc 重签、`--stamp` 自检、替换前预演 verify、asar 四条自检、冻结回读。全过才动真宿主；不过就停在那儿，**宿主一个字节都没改**。

```bash
node bin/agarmor.mjs rehearse            # 只演练，不动宿主
node bin/agarmor.mjs rehearse --json     # 机器可读
```

只在真机上才发生的两件事，演练用等价手段覆盖：整包重签（`codesign --deep`）跳过，但二进制本身照样单签；`app.asar.unpacked` 直接指向宿主那份（只读），不复制几百 MB。

装在非默认位置：

```bash
./install.sh --app="/Users/me/Applications/Antigravity.app"
# 等价：AGARMOR_APP=… 或 node bin/agarmor.mjs --app=… <命令>
```

### `/Applications` 写不进去

写不进去有两种，症状都是失败，但**解法完全相反**，先分清：

| 错误码 | 含义 | 解法 |
|---|---|---|
| `EPERM`（Operation not permitted）+ 目标在 `*.app` 里 | macOS 14+ 的**「App 管理」**TCC 保护：改别的 app 的包要先授权 | 给终端授「App 管理」；`sudo` 也绕不过 |
| `EACCES`（Permission denied） | 文件属主不是你 | `sudo chown -R "$USER" <app>` |

App 管理的授权路径：

```
系统设置 → 隐私与安全性 → App 管理 → 打开你正在用的终端（Terminal / iTerm / VS Code …）
```

授权后回终端**原样重跑**，不用重启、不用 `tccutil reset`。自查：

```bash
touch "/Applications/Antigravity.app/.agarmor-probe" && rm "/Applications/Antigravity.app/.agarmor-probe"
# 成功 = 有权限；EPERM = 还在拦
```

不想授权也行——把包搬到自己完全控制的目录再改：

```bash
cp -R /Applications/Antigravity.app ~/Applications/
node bin/agarmor.mjs install --layer=binary --apply --app="$HOME/Applications/Antigravity.app"
```

两种情况的判断都在 `src/util/macperm.mjs` 里：**`EPERM` + 路径在 `*.app` 内 ⇒ 按 App 管理处理**，否则才按属主/权限位处理。判错方向会让人拿 `sudo chown` 折腾一下午还是 `EPERM`。

`doctor` 与 `install --apply` 都会在动手前先往目标目录打一个探针文件，所以**不会出现"规划完 70 处补丁、写临时文件时才炸"**那种白等一轮的情况。

## 自启

登录后自动确保代理在跑，用 LaunchAgent（不是 crontab，也不是登录项 UI 里的那种）：

```
~/Library/LaunchAgents/link.openorigin.agarmor.proxy.plist
```

```bash
node bin/agarmor.mjs autostart status    # 是否登记、是否已加载
node bin/agarmor.mjs autostart install
node bin/agarmor.mjs autostart remove
```

`KeepAlive=false`：只在登录时拉一次。代理中途崩了要能被 `status` 看见，而不是被 launchd 无脑重启盖住。

launchd 给进程的 `PATH` 只有 `/usr/bin:/bin:/usr/sbin:/sbin`，Homebrew / nvm 装的 `node` 不在里面。所以 plist 里会把**登记时那个 node 所在目录**写进 `PATH`（排在最前）。换了 Node 版本（nvm 切版本、卸载重装）后自启可能找不到 node，重跑一次即可：

```bash
node bin/agarmor.mjs autostart install
```

自启失败的痕迹在 `logs/autostart.log`（plist 的 stdout/stderr 都指到那里）。

## 画像按平台分家

同一版本号在两种平台上的二进制完全不同（大小、sha256、架构后缀），拿 Windows 的画像去裁 mac 的衣服一定错位。所以：

```
profiles/hosts/2.36.0/profile.json               # Windows（老路径，不变）
profiles/hosts/2.36.0-macos-arm64/profile.json   # macOS Apple Silicon
profiles/hosts/2.36.0-macos-x64/profile.json     # macOS Intel
```

查找顺序是**平台专属 → 裸版本号兜底**。没有 mac 专属画像时会退回 Windows 那份，此时：

- `binary.size/sha256` 对不上 → 形状判 `near`（不是 `exact`），可以装、会做全量自检；
- 锚点覆盖低于 90% → 判 `foreign`，**拒绝打补丁**，只允许 `reanchor`（这是设计如此，别用 `--force` 硬来）。

在自己的 mac 上生成专属画像（只读宿主，不写它）：

```bash
node scripts/build-profile.mjs
# -> profiles/hosts/<版本>-macos-<arch>/profile.json
node bin/agarmor.mjs host probe      # 复核覆盖率与形状
```

## 排障

| 症状 | 原因 | 处置 |
|---|---|---|
| 双击 `安装.command` 报 `bad interpreter` | 文件被转成 CRLF | 仓库有 `.gitattributes` 强制 LF；本地改坏了就 `git checkout -- 安装.command` |
| 双击 `.command` 没反应 / 提示不受信任 | 没有执行位 | `chmod +x install.sh *.sh *.command` |
| `install --apply` 报 `EPERM ... .tmp` | macOS 14+「App 管理」拦了对包内文件的写 | 给终端授「App 管理」，`sudo chown` 无效 → 见〈/Applications 写不进去〉 |
| 应用起不来、一闪就没 | 签名不完整 | `node bin/agarmor.mjs doctor` 看签名项；`codesign --force --deep --sign - <app>` |
| 「已损坏，无法打开」 | `com.apple.quarantine` 还在 | `xattr -dr com.apple.quarantine /Applications/Antigravity.app` |
| 界面报账号错 / 登录无网络 | asar 指向本机但代理没起 | `./修正代理.command` 或 `node bin/agarmor.mjs divert start` |
| `lsof` 没有输出、端口被判没起 | 系统缺 `lsof`（极少见） | `doctor` 会报「lsof 可用」红灯，人工确认代理进程 |
| 装完 `verify` 说 asar 不对 | 应用占着 asar 写入 | 完全退出 Antigravity 后 `node bin/agarmor.mjs ensure --apply` |
| 改完没效果 | LS 还跑着旧内存映像 | `node bin/agarmor.mjs app restart` |
| `--stamp 自检失败` | 要么补丁打坏了，要么该版本没这个开关 | 二进制层会拿**未打补丁的原件**跑同一条自检来区分：原件也失败 → 判"不支持"，只告警；原件能过 → 拒绝替换 |
| 自启没生效 | 换过 Node，plist 里的 PATH 过期了 | `node bin/agarmor.mjs autostart install` 重登记，看 `logs/autostart.log` |

签名相关的判断只在 `doctor` 里做，所以**凡是"应用起不来"，先跑 `doctor`**。
`doctor` 的「宿主可写（动手前必过）」这一项会真的往目标目录打探针，红灯时直接把 App 管理/属主两种解法列出来。

## 卸

```bash
./uninstall.sh            # 会问一次；-y 不问
```

逆放顺序和 Windows 一致：`binary → asar → rules → hooks → baseline → 停代理 → 撤 LaunchAgent → 清戳`。
还原二进制后同样会整包重签（原件是 Google 签的字节，写回去不重签内核照样拒跑）。

## 已知限制（实话）

- **没有公证**：重签是 ad-hoc。想恢复 Google 的签名身份，只能重装官方包。
- **`/Applications` 权限**：需要用户自己 `chown` 或改放 `~/Applications`；本项目不要求也不会用 sudo。
- **mac 专属画像要自己生成**：仓库里只有 Windows 的 2.36.0 画像。锚点覆盖率不够时会被形状门拦下，这是保护而不是残缺。
- **Linux 没做**：`hostLayout()` 留了形状，但启动/签名/自启都没验证过，别当它能用。
