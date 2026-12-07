# Claude on DSH

一个 DSH 侧栏插件：让**本机 Claude Code CLI** 或 **Claude 桌面版**负责新项目的首个提问与规划，然后把完整任务交接给 **DSH** 执行。

界面采用 Claude Desktop 的暖白纸面、橙色强调与衬线标题；会话、预算和验收详情都收在现有面板/记录弹窗里，不额外占主页空间。

仓库：<https://github.com/huajikano/claude-on-dsh>

## 在 DSH 里直接安装（GitHub）

无需克隆、无需构建。DSH 的 **Plugins** 页面支持从 Git 安装 bundle：

1. 打开 DSH 侧栏 → **Plugins**。
2. 点 **Add plugin / 安装插件**，在来源/地址栏填入：

   ```text
   github:huajikano/claude-on-dsh
   ```

   固定版本（推荐）：

   ```text
   github:huajikano/claude-on-dsh#v2.9.0
   ```

   等价写法：

   ```text
   git+https://github.com/huajikano/claude-on-dsh.git
   ```

3. 安装完成后启用 **Claude on DSH** bundle；若提示重启，重启 DSH。
4. 刷新 Web 页面，左侧栏出现橙色星形图标。

要求：Windows；本机已安装 Claude Code CLI（或安装后在插件配置里填 `claudeCliPath`）；DSH 安装插件需要 Full access 或批准。仓库公开，无需登录。插件是纯 JavaScript bundle，没有构建步骤。

> 已实测：`pnpm add github:huajikano/claude-on-dsh` 可安装到 2.9.0。若安装停在 `spec-host`，检查本机 Git 能否访问 GitHub（代理/证书）。

## 更新已安装的版本（重要）

DSH 插件管理器在 HMR profile 下**不允许用同名包覆盖已安装的 bundle**；直接再次 Add 会提示 `already-installed`，这不是插件版本号没改，而是管理器没有原地升级路径。

更新到 2.9.0：

1. 打开 DSH → **Plugins**；
2. 找到 **Claude on DSH**，点 **Remove**（只点禁用不够，必须移除依赖）；
3. 重新 **Add plugin**，填入：
   ```text
   github:huajikano/claude-on-dsh#v2.9.0
   ```
4. 安装后启用，重启/刷新 DSH；
5. 如果 profile 里的配置被清除，按下面「配置」一节重新填 `claudeCliPath` 等值。

> 如果看到 `already-installed`、`更新前的构建未能验证恢复`，或提示“桌面端认为这个包已经装在 profile 里”，这是桌面端在运行 `pnpm` 前拒绝了同名 bundle 覆盖，通常不会改动 profile。不要反复点击 Update/Add，也不要改包名绕过。请按下面顺序处理：
>
> 1. 在 **Plugins** 中对 **Claude on DSH** 点 **Remove**，确认移除完成；只禁用不够。
> 2. 完全退出并重新启动 DSH Desktop。
> 3. 检查对应 profile 的 `package.json` / `cordis.patch.yml` 已不再登记 `claude-on-dsh`；不要删除 `$DSH_HOME/claude-on-dsh/` 下的设置、记录或监工状态。
> 4. 重新 Add plugin，并使用上面的固定 tag。
>
> 这是 DSH/dshmarket 的宿主侧更新流程问题，不是 `claude-on-dsh` 运行代码的问题：`installBundle()` 在已存在同名依赖时会在 `pnpm` 前返回 `already-installed`，正确的更新流程是先移除再安装。请先把 DSH Desktop / `dshmarket` 更新到包含 remove-then-install 修复的版本；如果市场本身也无法更新，直接按上面的 Remove → 完全退出并重启 DSH → Add 流程处理。相关背景见 [dsh-market issue #922](https://github.com/dsh-market/dsh-market/issues/922)。
>
> 这个错误发生在插件代码加载之前，插件本身无法通过运行时逻辑修复；若 Remove 后仍报告同名已安装，应先备份 profile，再让 DSH Desktop 清理残留的 bundle 登记后重启。
>
> 不要用不带 `#v2.9.0` 的 `github:huajikano/claude-on-dsh` 做更新；固定 tag 才能明确安装的版本。

## 主界面

面板顶部提供四个工作入口：

- **新建规划 / 一键全自动 Autopilot**：支持「先提问再执行」或「一键全自动 Autopilot」（由 Claude 自主做工程决策、拆分多阶段里程碑并直接派发）。
- **继续会话**：搜索并选择一个已有 DSH 对话，进入首问流程；不要求该对话由本插件派发。
- **开发文档**：在主工作区编辑/导入文档、Claude 预审、确认后交付；预审结果会明确标为 AI 意见，必须勾选「我已审阅预审结果」才能交给 DSH。
- **Claude 全局监工 & 工作流**：工具栏显示累计执行数；点开查看监工概览、上下文健康与干净轮换状态、多阶段里程碑与零 Token 模块化工作流画布、**Claude Desktop / Antigravity（反重力）可切换 MCP 一键连接**及全自动决策设置。

运行中、失败或 Host 重启后中断的长任务会显示在顶部任务条，可查看或重试。

### 面板自己的视觉

面板不跟着宿主的默认外观走，也不需要装主题插件：它自带一套 Claude Code Desktop 的语言，只用宿主的暗色标记决定明暗。

- **纸**：画布是暖奶油 `#f5f2ec`，卡片是 `#fffdf8`，边界是墨色 10% 的发丝线——没有灰底方块，也没有重阴影。
- **字**：标题走衬线（拉丁先行，中文落到思源宋/宋体一类），界面走无衬线，代码走等宽。
- **色**：只有一个强调色 `#d97757`，只出现在闪光标、主按钮和「正在进行」的那一步。
- **形**：圆角阶梯 16 / 12 / 8 / 5；卡片 12、输入 8、胶囊 999。
- **暗**：`light-dark()` 按元素自己的 `color-scheme` 取暗色，两条规则从宿主的 `data-ds-dark-theme` 标出来。

装了 dsh-claude-style 时，面板会并入那套配色（`body[data-dsh-claude-style]` 作用域内改用主题的画布、卡片、发丝线与衬线体）；没装则完全自持。样式表源文件是 `tools/panel.css`，用 `node tools/apply-panel-css.mjs` 注入 `client.js` 的模板——脚本会拒绝含反引号或 `${` 的 CSS（那会截断 JS 模板），并用 postcss 先解析一遍。

`node tools/check-panel-coverage.mjs` 核对标记里用到的每个 `cc-*` 类都有样式，并报告未使用的样式规则；`npm test` 会先运行它，再检查 `panel.css` 与 `client.js` 的内联内容保持同步。


## 查看与修改提示词

各步骤旁提供折叠的 **提示词** 入口，可查看当前指令、选择同一步骤的其他提示词、修改后保存，或逐项恢复默认：

- **新建规划**：新项目首问、共用规划角色指令；选择桌面版时可编辑桌面版开局指令。
- **生成交接书 / 交接书正文**：定稿提示词、交接执行指令与共用规划角色指令。
- **继续会话 / 首问弹窗**：结合历史的新首问，以及回答后发给 DSH 的默认交接内容。
- **开发文档**：整理与预审提示词、模板第五部分的固定指令、文档交付指令。固定指令同时用于新导出的模板和后续预审，不自动改写已导入的文档。
- **验收弹窗**：按所选方式编辑正式验收判定或验收任务书提示词；回合后意见及终端验收指令放在「验收设置 → 预算与高级设置 → 提示词」中。

编辑器显示可用占位符及说明，例如 {{goal}} 会在调用时替换成用户目标。必需占位符不可删除；未知占位符、空内容或超长内容会提示错误。保存后用于后续生成，所有项目共用；已生成的首问、任务书和文档需要重新生成才会应用新指令。输出 JSON 格式、证据校验与文档审批条件仍由程序执行。

## 工作流注入（默认关闭）

DSH 已经在 `<available_skills>` 后面要求「动手前先调 `skill`」，但没说选哪个；模型于是按 description 各挑各的（真实会话里出现过 `frontend-design`、`dsh-doc`、`ui-ux-pro-max`）。打开「工作流注入」后，纪律作为系统提示词段落进入**所有** DSH 会话——包括不是本插件派发的对话——把 superpowers 定为开发类请求的默认工作流。

纪律只有 302 字，刻意不写方法论：7 个阶段由 skill 正文提供，这里重复只会和它打架。它只负责指路，说明专用 skill 仍可追加、skills 列表里没有 superpowers 时怎么退化、问答类请求不加载。

段落通过 Host 的 `systemPrompt.section()` 注册，随开关注册和销毁。Host 没有该服务、没有 `section()` 或实现抛错时降级为「不注入」并记录原因，不会让插件加载失败；面板据此显示五种实际状态。

提示词只能要求，不能强制。所以监工另有一条不依赖模型配合的检查：它从工具调用记录推导 skill、计划、验证命令和改动文件数，改过源码却没有任何测试/构建/lint 命令的「已完成」会被降级为「本轮不干预」。只认调用记录，模型自称跑过测试不算数。

自定义值保存在 DSH_HOME 下 claude-on-dsh/prompts.json，只保存覆盖值，重启后保留；「恢复默认」移除对应覆盖值。独立验收命令也读取这份配置。

## 工作流

1. **项目设定**：填写项目目录、项目名称和项目目标，选择指挥引擎。
2. **Claude 首问**：Claude Code CLI 以只读的 `plan` 模式分析目标，给出理解、一个决定方案走向的首问、候选答案和初步计划。
3. **交给 DSH**：你回答首问后，Claude 定稿执行计划、验收标准与一份自包含的任务书；点击「派发给 DSH 执行」后，插件会：
   - 为项目目录创建/复用 DSH 工作区；
   - 通过 DSH API Session Controller 新建会话；
   - 把任务书作为会话的第一条任务提交；
   - 自动把新会话权限切到 `danger-full-access`（完全权限：沙箱 danger-full-access + 审批 never）；
   - 在面板里给出「打开会话」入口。

之后的所有实现工作都在 DSH 会话中进行。任务书会附带「直接开始执行，只有阻塞项才追问」的指令；派发记录会显示会话的运行状态、相对时间与「当前会话」标记。

## 在已有对话中继续（首问）

「继续会话」按 DSH 的 fork 父子关系合并同项目的会话链，每条链只列出最新的非空末端会话；存在多个分支时，选择最近活跃的末端。标题或目录相同的独立会话仍分别显示，子智能体不参与合并。从旧节点打开首问时会定位到该链的最新会话。

历史记录里每条会话都有「**首问**」按钮：

1. 选择一个已经存在的 DSH 对话；
2. 填写这次的新要求；
3. Claude 读取该对话的历史、任务、改动文件和 git 状态；
4. Claude 生成一条带上下文的首问和候选答案，**显示在弹窗里，不会写入会话**；
5. 你回答后点「发送给 DSH」，才会把首问 + 你的回答 + 交接背景发回这个已有对话，不会新建会话；
6. 发送前可以在「**发送给 DSH 的内容（可编辑）**」里直接修改完整消息；修改回答会自动更新，手动改过后不再覆盖。

只有点「发送给 DSH」才会写入会话并消耗 DSH 额度；Claude 生成失败会直接报错，不会静默发送旧内容。

## 内容记录

面板右上角的「记录」会列出每次：

- Claude 生成的首问；
- 实际发送给 DSH 的首问内容；
- 派发任务书；
- 交给 DSH 的验收内容。

记录保存在 `$DSH_HOME/claude-on-dsh/records/`，列表只在弹窗里查看，不占主页空间。记录弹窗里还有验收记录列表；派发记录可以折叠；每日预算放在「预算与高级设置」里。

同一项目下，首问、验收任务书、验收判定和后续提问会复用同一个 Claude Code CLI/SDK session（通过 `--resume`）。主页的「Claude 状态」会显示当前引擎、任务是否正在运行、当前 session 短 id 和最近用途；完整 session id 仍可在「记录」里查看。

当前项目的 Claude session 可以点「Fork」。它不会为了创建空分支额外调用 Claude，而是把下一次调用标记为基于当前 session 创建新分支；原 session 保持不变。适合从当前上下文开始一个独立方向。

「规划 / 执行 / 审查」个人任务模式保存在 `$DSH_HOME/claude-on-dsh/settings.json`：规划关闭自动监工，执行启用有边界的全局监工，审查停止自动续跑但保留手动验收。它只调整本机策略，不启用远程协作。

每个 Claude 会话都可以在「记录」里单独删除：会同时删除插件的映射和对应的 Claude Code 会话文件。首问发送内容的顺序为：新要求 → 背景 → 首问 → 用户回答 → 执行指令。

## 会话状态与预算

顶部状态行显示当前项目的 Claude 会话：项目名 · 短 id · 最近用途，并可只清除映射（下次新建会话）。旁边显示今日 Claude CLI 费用/预算。预算默认 $5/天，0 表示不限；达到预算后停止自动监工与自动验收，手动验收仍可显式发起。

助手消息旁会出现 `PASS / FAIL / UNCERTAIN` 小 chip，点击查看完整意见与关键证据。回合后 Claude 意见和「Claude 直接验收」报告都会生成 chip。

## Claude 全局监工

新增的默认工作流是全局被动监工：主会话每轮结束或意外中断后，Claude 根据原始目标、后续要求和项目证据判断继续、等待或达标。目标已达成时发一次「验收合格」通知，然后停止该会话的后续监工。监工不要求插件面板一直打开，也不会启用其他 DSH 插件。

- CLI / SDK：自动检查、自动续跑；有原生计划目标时优先恢复原生目标，避免重复启动。
- **睡眠托管（无人值守）**：在「监工设置」打开后，强制使用本机 CLI，由监工接手主会话的完成、续跑和中断处理，不等待用户确认，也不依赖面板保持打开。开启前必须设置大于 0 的每日 Claude 预算；达到预算、连续无进展上限或续跑上限后自动暂停，避免无限消耗或循环。
- **达标后继续监工（默认关闭）**：不勾选时，判定达标、发出一条「验收合格」后本会话监工结束。勾选后仍只发一条通知，但继续盯这个会话，只有手动暂停或停止才结束。AI 对监工通知的回应不会被再次判定，所以不会形成「通知 → 收到 → 再通知」的循环。
- 主页仅保留带累计执行次数的监工入口。独立工作区有概览、可筛选记录和设置，恢复会话监工不会清除累计计数。
- 桌面版：在「监工设置」配置本地 MCP 连接，Claude Desktop 重载后确认握手。在桌面对话中请 Claude 处理待审任务，可直接回传判断，也保留手动回填。**打开应用不等于已连接，连接后也不会自动发起桌面对话。**
- 可在面板全局关闭，或逐个会话暂停/恢复。限流、连续无进展、检查失败和预算耗尽会退避或暂停，不会死循环。
- 旧版自动验收、回合后验收询问和手动验收入口迁移为默认关闭，保留显式开启方式。

完整行为、配置、去重与重启恢复说明见 [全局监工](docs/supervision.md)。

## 可选验收（默认关闭）

「交给 DSH 验收」也分成两步：Claude 先生成验收任务书，弹窗里可以编辑完整发送内容；确认后才发回原 DSH 会话。

「记录」弹窗里的 **最近验收** 会列出已落盘报告；点开可查看总结论、逐项检查、报告路径和任务书里的验收标准编号（`A1`、`A2`……）。无法从报告证据稳定对应的标准显示“未验证”，不会凭猜测标通过；失败/未验证项可生成返工草稿，编辑后经「交给 DSH 验收」确认再发回原会话。

插件面板的「可选验收」设置默认关闭。启用全局监工时不同时运行旧的回合后验收；如需沿用旧流程，先关闭监工再显式开启：

- **自动出现验收选项**：开关；关闭后 DSH 每轮结束不会出现验收卡片。
- **默认项**：
  - `不设默认`：在 **DSH 原会话**里弹出三选一：`Claude 验收意见 / 自定义内容 / 跳过`；
  - `自动交给 Claude 验收`：不询问，直接让 Claude 阅读项目与测试记录，生成意见发回 DSH。

选择「自定义内容」时，你输入的验收要求会交给 Claude，Claude 结合项目、改动、测试命令与输出生成意见，再把「结论 + 意见 + 关键证据」发回原 DSH 会话。选择「跳过」不调用 Claude。

> 首次在某个项目目录调用 Claude 前，插件会检查 `~/.claude.json`，缺少 `hasTrustDialogAccepted` 时自动补上，避免非交互 CLI 卡在信任对话框；已有项目和大小写并存的模型键会保留。

## 开发文档（软件角色审批）

面板顶部的 **开发文档** 工作区会打开同一套文档编辑与预审流程：

1. **导出模板**：生成 Markdown 开发文档，带入项目目录、名称和已有目标。模板内容来自 `docs/development-template.md`。
2. **填写/导入**：在第一部分直接写文字；目标、功能、已有技术与资源必填，其余可留空。资源没有可写“无”，技术未定可写“请 Claude 推荐”。旧模板和填在 `{{ }}` 内的回答仍可导入。
3. **Claude 预审**：保留用户需求原文，补全范围、技术与实施方案；功能用 `F1…`，验收标准用 `A1…`，逐项说明通过条件、验证方式和证据。美术方案需明确页面流程、视觉规范、屏幕适配、必要状态；先确认关键页面，再扩展其他页面。
   - 必审：产品、技术、美术/交互、开发、测试；无界面项目由美术说明依据后放行。
   - 按需：安全、交付。必须明确说明适用性；未返回评审结果不会自动当作“不适用”。
4. **交给 DSH**：适用角色全部通过，且没有阻塞项或待确认问题后，你勾选确认当前版本，才可交付到新建或同项目的已有 DSH 会话。改文档、切换项目后需重新确认；修改内容后须重新预审。

方案预审不代表成品验收。DSH 仍需逐项验证 `A` 编号标准，界面需实际视觉与操作检查；没有验证证据的项标“未验证”。实质变更须先经用户确认。

## 本机集成

| 组件 | 位置 | 说明 |
|---|---|---|
| Claude Code CLI | `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`（自动探测） | 以 `-p --output-format json --json-schema` 运行，提示词走 stdin，避免命令行长度与转义问题 |
| Agent SDK | `@anthropic-ai/claude-agent-sdk`（profile 内自动探测） | 第二套引擎：`query()` + `outputFormat: {type:'json_schema'}`，结构化结果走 `structured_output`，提示词与 schema 都不再经过命令行。见「两套引擎」 |
| Claude 桌面版 | `C:\Program Files\WindowsApps\Claude_3.6556.2.0_x64__pzs8sxrjxfjjc\app\claude.exe`（自动探测） | 桌面版没有可编程接口，因此作为「人工接管」通道：生成简报、复制到剪贴板、拉起桌面版，再把 Claude 的回复粘回面板 |
| CC Switch | `D:\CC Switch\cc-switch.exe`（自动探测） | CLI 与桌面版的认证由 CC Switch 的本地代理提供；面板会显示代理是否可达，并可一键拉起 CC Switch |

> 桌面版通过 CC Switch 使用其配置的本地代理；插件自身不读取、不保存任何凭据，只把 `~/.claude/settings.json` 里的 `ANTHROPIC_BASE_URL` 当作代理健康检查目标。

## 两套引擎（CLI / Agent SDK）

首问、定稿、开发文档预审、验收任务书、验收判定与验收意见这六处调用共用同一个入口 `runClaudeFor`，入口之下可以换引擎：

| `engine` | 行为 |
|---|---|
| `auto`（默认） | 先试 Agent SDK；`@anthropic-ai/claude-agent-sdk` 解析不到就退回 CLI，并在日志里留一行 warn。哪种都不缺就不影响使用 |
| `sdk` | 只用 SDK；解析失败直接报错并列出尝试过的目录 |
| `cli` | 只用原来的 `claude -p` 子进程，行为与 2.1.x 完全一致 |

两条路的差别：

- **CLI 路**：`-p --output-format json --json-schema`，schema 作为命令行参数，stdout 一个 JSON blob，`extractResult` 解析。
- **SDK 路**：`query({ prompt, options })`，schema 走 `outputFormat`，结果从 `result` 消息的 `structured_output` 取；`settingSources: ['user','project','local']` 让 Claude Code 自己的设置与认证照常生效；超时与取消都打到 `AbortController`，SDK 会把它拉起的 CLI 一起收掉。

权限模式照旧：面板只会请求 `plan` / `dontAsk` / `acceptEdits`，`auto` 在 SDK 侧映射成它自己的 `default`，`bypassPermissions` 需要 `allowDangerouslySkipPermissions`（只有配置里显式写才会发生）。`executable` 在 SDK 路下是可选的：有原生 CLI 就传给它当 `pathToClaudeCodeExecutable`，没有就用 SDK 自带的那份。

engine 走 SDK 时还有第二道锁：`planningDenyTools`。本插件的每一次 Claude 调用都是「读」——读项目、读历史、读改动，从不写文件也从不执行命令，所以 SDK 路的工具禁用表默认就是 `Write`、`Edit`、`MultiEdit`、`NotebookEdit`、`Bash`、`BashOutput`、`KillShell`。plan 模式本来就只读，这一层是防「模式被改宽」的保险；要放开就把这个配置写成 `[]` 之外的数组（写空数组等于用回默认表）。

面板右上角的状态 chip 会显示当前实际在跑哪条路：`Agent SDK` 亮着就是 SDK，显示 `CLI 引擎` 就是子进程；悬停能看到 SDK 的实际路径与规划期禁用表。数据来自 `/detect` 的 `agentEngine` 字段（`requested` 配置值 / `active` 实际值 / `sdk.available` 与 `from`）。

## 让派发出去的会话直接由 Claude 跑

「Claude 负责首问、DSH 负责执行」是默认分工，不是唯一分工：派发时那个新会话跑在哪个 DSH Agent 预设上，是可以选的。

- 面板「项目设定」里的 **DSH 新会话模式** 下拉就是它；可选项来自宿主的预设注册表。
- 配置项 `dispatchAgentPreset` 决定不选的时候用哪个，默认 `claude` —— 也就是 [@norman-else/dsh-claude](https://github.com/Norman-else/dsh-claude) 声明的那套预设。选中它，派发出去的对话里坐着的就是 **Claude Code 本体**：它的 agent loop、工具、CLAUDE.md、Skills、Hooks、MCP 全部照旧，DSH 只提供对话框、审批面与工作区。
- 于是有三种分工：`Claude 规划 → DSH 执行`（默认）、`Claude 规划 → Claude 执行`（本节）、`全是 Claude`（直接在 DSH 里新开一个 Claude 会话，不走本插件）。

预设清单读不到时不会静默变回 DSH 默认：`/presets` 会回退成配置里那一个 id，面板照样能选、`/dispatch` 照样按它建会话；宿主真的没有这个预设时，由 Session Controller 报错，而不是悄悄换个引擎。

### 首问也可以在会话里问（默认关）

「让 Claude 提出首问」默认是一次性调用：结果回到弹窗，不留下任何会话。想让首问也发生在 Claude 会话里、看得见它思考，就打开面板上的 **首问进会话** 开关（或配 `firstQuestionInSession: true`）。

打开后：建一个 Claude 会话 → 把首问指令作为消息发进去 → 等这一轮结束 → 从会话读出回复 → 按固定四段（理解 / 首问 / 候选答案 / 交接书）解析。会话里没有 `outputFormat` 兜底，所以模型没按格式答时只取"第一个带问号的句子"，并如实标记为不完整——不会编一个问题出来。

代价是每次首问都会留一个真实会话；只想快速拿结果就关掉它。

```yaml
- id: claude-on-dsh
  config:
    dispatchAgentPreset: claude   # 空 = 用 DSH 自己的默认预设
    dispatchPermissionPreset: auto
    firstQuestionInSession: false
```

SDK 的解析顺序：配置里的 `sdkPath` → `$DSH_HOME/profiles/*/node_modules/@anthropic-ai/claude-agent-sdk` → 裸包名。第二条是给「从源码 link 进来」的安装准备的——那种安装按真实路径解析，看不到 profile 里的依赖。

## 与 dsh-claude-style 主题配合

面板的样式全部经 `--dsw-alias-*` 桥到宿主调色板上（`--cc-accent` 等自带原值兜底），所以换主题预设时面板跟着换，不再是一块暖白孤岛。装了 [dsh-claude-style](https://github.com/Nwflower/dsh-claude-style) 的话，外观里多出一套 **纸面（Paper）** 预设，取值就是本插件原来的配色（`#fffdf8` 画布、`#d97757` 强调、`#2f2a25` 墨色、`#fffaf2` 侧栏）——选中它，页面与面板是同一张纸。标题会借用主题的衬线体（`--dsh-claude-font-serif`），没装主题时回落到 Georgia。

亮色下面板保留自己那张纸（这是它的脸，宿主不该用白色把它抹平），跟主题互通的只有两类：**强调色** 跟随 `--dsw-alias-brand-primary`，**暗色** 跟随宿主的表层阶梯。所以换到 DeepSeek / 森林 / 暮色 / 蔷薇时，面板的徽章、进度点、会话 chip 会跟着变色；选「纸面」时页面底色正好等于面板的纸，两者无缝。

**装了主题时面板整体并入皮肤**：只要 body 上有 `data-dsh-claude-style`（主题自己打的标记），面板的画布、卡片、墨色、发丝线与衬线标题全部改用当前预设的值——换哪套配色，面板就是那套配色的一部分；没装主题时它照旧用自己那张暖纸。想看到最明显的差别：外观里选「纸面」，`#fffdf8` 的暖纸会同时铺满页面与面板。

要让「纸面」出现在外观里，主题必须是本地构建版：把源码克隆的 `lib/`、`locale/`、`skin.json`、`cordis.patch.yml` 同步到 profile 的 `node_modules/dsh-claude-style/`，或者直接 `dsh plugin --profile desktop add "link:<源码目录>"`，然后重启 DSH Desktop。

## 本地开发 / 离线安装

作为本地 bundle 链接到 DSH profile（改代码即时生效，适合开发）：

1. 克隆本仓库到任意目录；
2. 在 DSH 的 Plugins 页面从本地目录安装，或用插件管理器的 `install_bundle` 指向仓库根目录；
3. 刷新一次 Web 页面，左侧栏出现橙色星形图标。

## 配置

在 `cordis.patch.yml` 的本插件行里覆盖任意字段（全部有默认值）：

```yaml
- id: claude-on-dsh
  config:
    claudeCliPath: ''          # 原生 claude.exe；空则自动探测
    desktopAppPath: ''         # 桌面版 claude.exe；空则自动探测 WindowsApps
    ccSwitchPath: 'D:\CC Switch\cc-switch.exe'
    permissionMode: plan       # plan | dontAsk | acceptEdits | bypassPermissions | auto
    permissionPreset: danger-full-access  # 新会话权限预设；完全权限
    model: ''                  # 传给 CLI 的 --model；空则沿用 Claude 原生设置
    timeoutMs: 240000          # 单次 Claude 调用超时
    engine: auto               # auto | cli | sdk；auto 优先 SDK，解析不到退回 CLI
    sdkPath: ''                # Agent SDK 目录；空则搜 $DSH_HOME/profiles/*/node_modules
    acceptance:
      reviewTimeoutMs: 1200000 # 验收/评审类调用的预算（默认 20 分钟）
```

## 安全边界

- 规划阶段默认使用 `plan`（只读）权限模式；插件不会让 Claude 修改项目文件。
- 派发使用 DSH 的 API Session Controller，任务书进入正常会话日志，可审计、可中断。
- `bypassPermissions` 仅在你自己显式配置时生效，面板不提供该选项；浏览器请求的权限模式被限制在 `plan` / `dontAsk` / `acceptEdits`。
- 插件不读取、不写入任何凭据；认证由 Claude Code / CC Switch 的原生配置负责。

## 两种使用方式

1. **派发给 DSH**：Claude 提问 → 你回答 → DSH 执行整案。这个入口**不会**打开 Claude 终端。
2. **Claude 直接验收**：在派发记录或派发成功卡片里点「交给 DSH 验收」，在对话框选择「Claude 直接验收」，插件会按该会话的原始事实生成报告；也可以运行 `node bin/acceptance.mjs run <sessionId>` 在终端查看完整过程。

自动验收默认 **off**；只有同时设置 `acceptance.legacyGate: true` 与 `gatePolicy: ask|auto`，才会在 DSH turn 结束后跑隐藏验收。手动入口 `/acceptance run <sessionId>` 与 `node bin/acceptance.mjs` 在 lean 模式下始终可用。

## 自动验收（Acceptance Gate，1.0.1+）

派发的会话结束后，插件会自动按会话原始事实生成验收报告，而不是采信 DSH 的自我汇报。

### 触发（`legacyGate: true` 时）

- 插件在 dispatch 时 `arm` 会话；
- 监听 `agent/status` 的 `running → idle`（延迟 150ms 落盘）触发一次；
- 若会话在 idle 前被 dispose，用 `agent/disposed` 兜底；
- DSH 没有 `session/ended` 事件，探测结论见 [acceptance-probe.md](docs/acceptance-probe.md)。

### 策略

| `gatePolicy` | 行为（仅在 `legacyGate: true` 时生效） |
|---|---|
| `off` | 不调用 Claude，不落盘 |
| `ask` | 在会话内向用户询问「验收 / 跳过」；拒绝或超时无报告，不影响会话结束 |
| `auto` | 直接验收 |

### 报告

写入 `<workspace>/.dsh/acceptance/<sessionId>.json` 与同名的 `.md`。JSON 契约见
[report-schema.json](lib/acceptance/report-schema.json)，
真实样本见 [acceptance-sample.md](docs/acceptance-sample.md) 与
[acceptance-sample.json](docs/acceptance-sample.json)。

验收通过派发记录或派发成功卡片里的「交给 DSH 验收」对话框发起：可以选「Claude 直接验收」生成报告，或把验收任务发回原 DSH 会话。
报告包含总结论、三项检查、可定位证据、缺失判据、返工建议与报告路径。

每条 `pass`/`fail` 检查项必须绑定至少一条可定位证据（`path` + 行号区间或 `locator` + 原文片段）；
证据为空只能是 `uncertain`，校验器会拒绝「pass/fail 但证据为空」的报告。只要存在缺失判据或任一 `uncertain`
检查项，总结论会被强制降级为 **uncertain**，不会因为三项机器检查通过就判 pass。报告状态为
`completed` / `timeout` / `error`，判定器状态为 `completed` / `degraded` / `timeout` / `error` / `skipped`。

### 手动入口

- DSH 会话内：`/acceptance run <sessionId>`
- 终端：`node bin/acceptance.mjs run <sessionId> [--no-judge] [--allow <glob>] [--dir <dir>]`

两个入口与自动钩子共用 `lib/acceptance/kernel.js`，检查器与判定器完全一致。

### 配置

```yaml
- id: claude-on-dsh
  config:
    acceptance:
      legacyGate: false        # true 才启用 turn 结束后的自动验收
      gatePolicy: off          # off | ask | auto（仅 legacyGate: true 时生效）
      timeoutMs: 180000        # 单次验收总预算
      askTimeoutMs: 120000     # ask 等待用户回答的上限
      judgeTimeoutMs: 180000   # Claude 判定上限
      judgeRetries: 2          # schema 校验失败重试次数
      reportDir: .dsh/acceptance
      allowedPaths: []         # 空 = 工作区内全部允许；写 workspace 外交付物时加白名单
```

### 临时关闭与排障

- 关闭：`acceptance.gatePolicy: off`。
- 没有报告：off / ask 被拒绝 / 会话 header 没有 `cwd` / 没有观察到 running→idle。
- `judge=degraded`：Claude CLI 或模型不可用；报告整体降级为 `uncertain`，不伪造 pass。
- `scope: fail`：改动落在工作区外；把交付目录加入 `allowedPaths`，或把交付物迁入工作区。
- 报告目录建议加入项目 `.gitignore`：`.dsh/acceptance/`。

## 开发与验证

- Host 半：Node ESM，无第三方依赖；`/api/claude-on-dsh/*` 路由负责探测、运行 CLI、派发、历史与桌面启动。
- 任务管理：首问、定稿、验收任务书、直接验收和开发文档预审统一走 `/jobs`；任务状态与结果保存在 `$DSH_HOME/claude-on-dsh/jobs.json`，Host 重启时把未完成任务标记为 `interrupted`，可重试。
- Client 半：`window.__ModuleLoader__` 工厂，注册 `sidebar.panellist` 图标与 `main` 面板；长任务按 id 轮询，不经同步 HTTP 等待。
- 验收内核：`lib/acceptance/`；`npm test` 当前运行 10 个 node:test 用例，覆盖 DSH 消息格式兼容、原始任务语义、验收标准编号、分类验证、零测试、任务取消/重试与持久化恢复。
- 已实测：Claude CLI 探测（2.1.295）、真实首问与定稿两次结构化调用、DSH 侧栏与主面板注册；使用指定样本会话 `session-192c299b-c3f0-4564-80f5-339e78f291d6` 的持久化日志验证了助手回复能进入最近对话上下文。
- 未实测：浏览器内的面板视觉渲染与「点击派发」全链路（开发会话没有浏览器控制能力）；首次使用请刷新一次页面。

## 全自动托管、会话轮换、多阶段工作流与 MCP 控制桥（v2.8.0+）

- **P1 全自动决策与账本**：开启 `autonomousDecisions`（睡眠模式自动强制开启）后，Claude 对普通技术选型、实现细节与未验证的完成汇报会自主拍板并推进，只有真正不可逆的风险/缺失外部凭证才暂停交给人；所有自主决策按时间写入 `<projectDir>/.dsh/autopilot/decisions.md`。
- **零 Token 寒暄过滤与精简监工**：问候、致谢等无代码改动的闲聊轮次自动跳过监工判定（0 Token、0 多余回复）；监工推送语收紧为 1–2 句。
- **P2 上下文健康监测与干净会话轮换（`rotate`）**：从会话日志解析 token 占用率、压缩次数与请求上限；当上下文超过 `rotateContextPercent`、反复无进展或手动点击「换新会话接力」时，自动整理结构化交接单并在干净的新会话继续执行，支持 `maxRotations` 上限与自动归档旧会话。
- **P3 多阶段里程碑与零 Token 模块化工作流**：支持把大目标拆成多阶段里程碑（`GET/POST /runs`），前一段达标后自动衔接下一阶段，中途可追加、跳过、暂停或恢复；面板「工作流」页完全按需只读解析（不额外消耗任何 Token），以纵向模块步骤卡展示多阶段任务与历史单会话的压缩分段历程。
- **Claude Desktop 一键配置并连接 + DSH 全能控制 MCP 桥（`bin/dsh-control-mcp.mjs`）**：
  - 点击面板「配置并连接 MCP」会同时写入 `claude-on-dsh-supervisor`（监工桥）和 `dsh-control`（15 个工具的全能 DSH 控制桥），并在 Claude Desktop 未运行时自动拉起，或通过「重启并连接」一键完成握手。
  - 任何支持 stdio MCP 的客户端（如 Claude Desktop、Antigravity 等）接入 `bin/dsh-control-mcp.mjs` 后，均可经由本地 HMAC-SHA256 签名文件桥（`$DSH_HOME/claude-on-dsh/control-bridge/`，零监听端口）直接控制 DSH：状态查询、自动拉起、会话列表/只读检查/派发/追问/取消/归档、监工与轮换、多阶段编排及零 Token 工作流视图。

## 卸载

在 DSH 的 Plugins 页面关闭并移除本 bundle，或从 profile 的 `package.json` / `cordis.patch.yml` 中删除对应项。
