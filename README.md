# opencode-subagent-gc

OpenCode 2.6.6 和 2.6.7 的本地子会话清理插件。默认只预览。需要时，可选择自动小批回收，或在维护窗口手动执行一批。插件不把主会话列为删除目标，不直接改数据库，也不向模型注册删除工具。

## 启用前必读：删除不可撤销

**不要在仍需保留完整历史、后台任务或后续追问的目录启用删除。** 删除子会话后，父会话中的通知不能还原子会话。清理记录不保证立刻释放内存、缩小文件或加快模型响应。

插件会在每次删除前核对目标、父级活动和通知。但官方接口只能按编号删除，检查和删除不能合成一个动作。检查通过后仍有三个风险：

- 新追问刚到，宿主可能中断并删除刚恢复的子会话。
- 目标刚创建下级，宿主可能递归删除新下级及其后代。批量上限只限制插件发出的调用次数，**不限制递归删除总数**。
- 目标或祖先刚移动，宿主可能删除已移到其他目录的同一目标。移动会话前请先停用回收并等在途调用结束。

这些时序可在隔离环境复现，发生概率未知。若不能接受，请只使用预览。即使有足够多的通知，宿主也没有提供把每条回执唯一关联到一次执行的编号。回执不代表用户已读或验收。

## 安装与兼容范围

仅支持 Linux、OpenCode `2.6.6` 或 `2.6.7`、默认本地数据目录和用户全局配置中的绝对包目录。请使用本地文件系统，不支持远程工作区或自定义数据库。不要在同一数据库上同时运行多个执行实例。只在可信环境中使用；同账号程序可以更改用户配置，其他插件也可操作会话。

在 OpenCode `2.6.7` 上，升级到本版后，原有的有效自动回收许可会重新生效，包括符合条件的历史子会话。如果不希望恢复自动回收，请在升级前撤销许可。旧版 `beta.3` 在该宿主上即使显示 `active` 也不会扫描或回收。

**升级时请用新的版本目录，不要原地覆盖文件。** 从 beta.3 热切换到 beta.4 后，预览可能仍用旧规则。即使预览显示“通知不足”，新版执行器仍可能回收该目标。

从 beta.5 起，同一进程内各安装路径分别管理预览线程池。同一安装下的工作目录共用一个池。最后一个实例卸载且线程退出后，插件会释放该池。各版本仍共用执行锁和自动回收冷却时间。预览只反映扫描时的状态，执行前仍会独立复查。

在自己可控的全新目录中安装，固定版本并禁用安装脚本。以下命令仅在 `0.1.0-beta.7` 发布到公共 npm 后适用：

```sh
npm install --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ --prefix "$HOME/.local/share/opencode-subagent-gc/0.1.0-beta.7" opencode-subagent-gc@0.1.0-beta.7
realpath "$HOME/.local/share/opencode-subagent-gc/0.1.0-beta.7/node_modules/opencode-subagent-gc"
```

也可以从已核验的 npm 压缩包解包到自己的新目录。确认该目录有 `package.json` 和 `src/server.ts`。把目录的真实绝对路径作为字符串加入 `~/.config/opencode/opencode.json` 的 `plugins` 数组，保留原有配置。不要只写文件路径、项目配置、软链或包名。不要把本插件配置为自动更新。

在目标目录核对插件 `opencode-subagent-gc` 状态为 `active`，再查下面的 `status`。安装包不自带删除许可。宿主版本或数据文件身份不符时，不要用普通删除命令兜底。

## 回收规则

成功子会话在通知送达和会话更新时间中较晚的时刻起等一小时。失败、中断或取消不额外等一小时，但仍须终态与通知一致。追问会重新计时。只处理已核实的同目录叶子子会话。已有下级、派生引用、祖先忙、仍在重试、存在作业或收件箱待办时不删除。无法核实的记录保持暂缓。

**从 beta.3 升级前请先核对历史候选。** 回溯已送达通知时，插件现在能跳过格式完全匹配的宿主输出超限续写提示，以及正文总计不超过 256 KiB（含标题）的目录规则通知。规则路径、标题顺序、分块、时间和字段必须匹配。它们本身不能充当回执。未知消息仍会中止回溯。以前因此暂缓的子会话可能在升级后的自动批次中被删除。

## 开启一个目录

执行许可为 `~/.config/opencode-subagent-gc.json`，须由本人持有，权限 `0600`。主目录和 `.config` 不能允许组或其他用户写入。不要使用链接。用真实绝对目录替换示例目录，不包含子目录。**创建下列文件会授权删除，包括已存在的历史候选。**

```json
{
  "mode": "auto",
  "directory": "/work/project",
  "acceptRisk": "interrupt-and-recursive-delete"
}
```

`auto` 在目录加载五分钟后首次检查。默认每批结束五分钟后再检查，每批最多发出 5 次删除调用。插件随目录卸载而停止，不是常驻系统服务。未加载的目录不会定时清理。

### 可选：积压时加速

只有支持调速的版本才接受许可中的额外字段 `"pace": "adaptive"`。请使用这两个字符串原文。仅支持 `auto`，不支持维护模式。旧三字段许可不会提速。旧版 `0.1.0-beta.1` 会拒绝带此字段的许可，回退前先移除此字段。

**表 1：自动回收的等待时间**（数据来源：`src/cadence.ts` 和 `src/execution.ts`，均为调度规则，不是实测耗时）

| 自动批次结束后的条件                                                | 下次等待            |
| ------------------------------------------------------------------- | ------------------- |
| 正常结束，发出并确认 5 个，归属及复查均无跳过，当前页还看见其他候选 | 2 分钟              |
| 批次耗时达到 1 秒、定时器迟到至少 50 毫秒、执行检查停批或结果不明   | 10 分钟，优先于加速 |
| 其他情况，包括整页繁忙、未满额或只知道 `more=true`                  | 5 分钟              |

这些是本地压力信号，不直接测量用户请求延迟。加速定时器迟到至少 50 毫秒时跳过该轮，等待 10 分钟。许可变更、移动或事件流断开会使已安排的加速失效。未确认凭据仍然阻止删除，等待结束不等于自动解锁。不会补发错过的批次。

同一进程中共享自动批次间的最短等待。理想持续加速时每小时最多发出 150 次，首轮仍等 5 分钟。这个上限不含维护调用或递归删除，不是实测回收速度。加速会增加单位时间内遇到上述三个时序风险的机会。

### 手动维护

`maintenance` 需把示例中的 `mode` 改为 `maintenance`。先暂停其他写入者、客户端、代理操作和定时任务，在外部终端主动提交一批。每次最多发出 50 次删除调用。全库有执行占用、待送消息、作业或自动化记录时停止。独立端口和密码都不能保证数据库独占。不能排除其他写入者时不要执行。

维护许可生效期间，能调用该宿主接口的其他客户端也可能提交批次。每次请求只执行一批，既非一次性令牌，也不自动重启服务。完成后立即移除许可。不要向不受信任的客户端开放宿主。

## 查看状态或提交维护请求

使用远程过程调用（RPC，Remote Procedure Call）。以下示例中的 `location%5Bdirectory%5D` 指定目录，示例值是编码后的 `/work/project`。请换成与许可一致的目录。第一条只读，第二条在维护许可生效时会**实际删除**。

```sh
opencode api post '/api/rpc/opencode-subagent-gc/status?location%5Bdirectory%5D=%2Fwork%2Fproject' --data '{"input":{}}'
```

只有在维护窗口确认后才运行：

```sh
opencode api post '/api/rpc/opencode-subagent-gc/maintenance?location%5Bdirectory%5D=%2Fwork%2Fproject' --data '{"input":{"confirm":"one-batch"}}'
```

`status` reports `state: "disabled"` with a specific `reason` (`config-missing`, `entry-missing`, `config-unsafe`, `config-unreadable`, `config-override`, `host-version`, `remote-workspace`, `plugin-options`, `directory`) when the plugin's global config or host eligibility gate is not met, instead of reporting `idle/none`. Global config lookup checks both `~/.config/opencode/opencode.json` and `~/.config/opencode/opencode.jsonc` (skipping only absent files and failing closed on symlinks, group/world-writable files, or unparsable files). RPC callers should pass `location[directory]` matching the target working directory. Global config parsing is memoized by `lstat` file and directory fingerprint (`ino`, `size`, `mtimeMs`, `ctimeMs`, `mode`, plus override env vars) so unchanged sweeps avoid repeated content reads and JSON parses while edits, `chmod`, renames or added/removed `.json`/`.jsonc` files invalidate immediately on the next check with no time grace window; permit files are never cached, so revoking a permit file blocks immediately.

检查 `output`。`mode` 是当前许可，`state` 为 `disabled`、`idle`、`running`、`stopped` 或 `blocked`。`reason` 给出原因。并发维护请求可能只返回 `busy`。

`examined` 为处理数，`skipped` 为跳过数，`sent` 为发出数，`confirmed` 为确认数，`unknown` 为未确认数。`confirmed` 只核实目标已消失，父会话和原回执仍在。它不统计或排除连带删除。

`more` 为真表示可能还有记录。每轮最多检查 1,000 条，下轮重新读取。统计按批次更新，不跨进程累计。

### 区分忙碌、未到期和实际回收

同一目录下用空对象调用 `stats`，只读，不启动扫描。`batches`、`sent`、`confirmed` 分别累计本实例已结束的执行批次、发出数和确认数。包括自动和维护，不含未通过入口许可、已有未确认凭据、并发拒绝或正在执行的批次。实例卸载后这三个数清零。`status` 和 `preview` 返回格式不变。

从 beta.6 起，`stats.process` 单独累计共享同一全局对象的进程内、同一工作目录的已结束批次，包括不同安装路径的实例。该目录首次结束批次前或被淘汰后为 `null`，直到下一次批次结束。没有宿主会话接口的实例返回 `null`，包括初始化时未通过宿主版本、本地目录或全局配置检查的实例。热加载后的新实例可以读取此前保留的累计值。非空时返回 `epoch`、`batches`、`sent`、`confirmed`。热加载不会清空这些计数。交接时仍在执行的批次由原实例结束时计入一次。只保留最近结束过批次的 64 个目录，查询不会延长保留时间。进程重启或目录被淘汰后，下一次结束批次会生成新的 `epoch`。只在标记相同时计算差值。旧版本的批次不会补记。统计不写磁盘，不影响冷却和回收判定。

`last` 在第一批结束前为 `null`，之后含该批的 `summary` 及下列字段：

**表 2：最近一批的统计字段**（数据来源：`src/sweep.ts` 和 `src/execution.ts`）

| 字段                                           | 含义                                                                                                                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ancestorBusy`                                 | 分页时祖先忙，跳过的相关行。未读取这些行的通知，不能说它们都已到期。                                                                                                  |
| `noticeHolds`                                  | 已处理行中因回执证据不足暂缓的数量，包含在 `ineligible` 内，不重复计入跳过总数。                                                                                      |
| `historyRows`、`historyBytes`                  | 执行初筛和删除前复查从父级历史取回的行数和证据字段的 UTF-8 字节数。含重复读取和预读页尾，不含预览、收件箱或删除后单条确认。只累计工作线程已返回的读取，不是磁盘读量。 |
| `ineligible`                                   | 其他未通过初筛的行，例如等待一小时或缺少回执。                                                                                                                        |
| `ownership`、`changed`                         | 宿主归属不符、最终复查未通过的行。四类跳过数之和等于 `summary.skipped`。                                                                                              |
| `prepared`                                     | 成功创建的删除凭据数，可能因复查未通过而大于发出数。                                                                                                                  |
| `elapsedMs`、`pageMs`、`recheckMs`、`removeMs` | 批次总耗时、分页、最终复查和删除调用的累计毫秒数。总耗时还包括凭据、归属和结果核对。                                                                                  |
| `backlog`                                      | 自动批次用满额度时，本页还有初筛通过的目标。不是下一批的删除许可。                                                                                                    |

预览仍按子会话自身的状态、关系和通知判断。执行时按页检查完整祖先链，忙碌家族不必逐个查宿主、写凭据。这个检查只能让目标暂缓，不能让目标直接获准删除。每次删除前仍重新核实目标、回执和所有祖先。

## 停用和异常处理

先移除执行许可，检查 `status`，确认没有在途删除。需要卸载时再从全局配置移除插件目录。撤销许可只能阻止新的提交，不能撤回已送达宿主的请求。终端断开也不保证取消。

插件在调用删除前将目标编号、父编号、通知序号和准备时间写入 `~/.config/opencode-subagent-gc.pending`，不写消息正文。超时、异常或无法确认结果时保留记录，重启也不自动补删。不要把它当成可随意删除的缓存。

遇到 `blocked/pending` 时先撤销许可。让旧进程正常退出并排除其他写入者。在可信的本地环境核查该文件、目标、父会话和对应回执。只有确认影响后才手动移走该记录并重新授权。记录损坏、写入失败或结果无法核实时保持停用。不要直接写数据库。

## 查看候选

每次查看只列当前目录的子会话，不读取远程工作区的通知。
在实验宿主上，向 `/api/rpc/opencode-subagent-gc/preview` 发送 `POST` 请求。
请求体为 `{"input":{}}`。在响应的 `output` 中查看 `status` 和 `generation`。

- `scanning`：保留 `generation`，把它和 `offset: 0` 一起放入下次请求的 `input` 中。不要重复提交空对象。
- `ok`：`counts` 是整次扫描的计数。保持同一 `generation`，按 `nextOffset` 取下一页，直到值为 `null`。
- `unavailable`：丢弃旧页。`stale` 表示代次失效，`offset` 表示页码不合法。`offline` 时先核对环境及数据库状态。

每条记录给出判定时刻 `observedAt`。时间均为自纪元起的毫秒数。
`hold` 表示暂缓，`wait` 表示还未到期，`candidate` 表示当时满足预览条件。
已发布的页不会随追问改写。需要最新状态时，用空对象发起新扫描。

预览按页开启短读事务。同一只读连接连续读取同目录的下一页时，只有数据库版本未变且时钟未回退，才能复用已识别的通知头。最多保留 64 个父级、合计 4,096 条历史位置。遇到未知消息就停止，不跨过该位置。收件箱逐页重查；执行初筛、删除前复查和删除后确认均不使用预览缓存。

### 两种需要暂缓的情况

同一子会话连续失败两次，父会话却只收到一条迟到的失败通知。它可能来自第一轮，也可能来自第二轮。
此时预览返回 `hold/notice`。成功和中断也按同样的规则核对。缺失的历史或合并的通知可能使正常会话也暂缓。
即使通知数量足够，也无法凭数量证明每一轮都已送达。

启用 `subagent_join` 后，子会话已成功空闲，作业仍可能在等后台工作结束。
这时取消作业，父会话收到 `cancelled`，子会话仍是 `succeeded`。预览返回 `hold/invalid`。
这里的 `invalid` 表示证据不足以列为候选，不是宿主损坏了执行历史。

## 隔离测试

以下命令仅适用于源码仓库，安装包不含测试。需要 Python 3、`bwrap` 和可从 `PATH` 找到的 Bun `1.4.4`。
测试只挂载必要工具和只读源码，使用临时目录中的合成数据。不要直接在日常环境执行 `bun test`。

```sh
python3 tests/unit.py
python3 tests/withdraw.py
python3 tests/unit.py run tests/readonly/observe.ts
python3 tests/host.py
```

第一条运行判定、文件身份、查询和故障恢复测试。请核对 Bun 输出中的用例数和失败数。分页测试使用与宿主相同的工作区、项目和父级索引，检查按会话编号翻页和逐级查找祖先的路径。

历史通知测试还会通过另一个连接修改同一序号的回执，验证下一页不再使用旧证据。

热升级测试在同一进程加载两份插件，用一条旧版不识别的续写提示区分两套预览规则。它还检查同一路径重复加载时只启动一个预览线程，以及旧版持有执行锁时新版拒绝发起第二批回收。

执行命令：`python3 tests/unit.py`。以下为本版本在 Linux 上的一次运行记录：共 123 项，123 通过，0 失败，0 跳过，耗时 25.70 秒。

```text
 123 pass
 0 fail
 132975 expect() calls
Ran 123 tests across 21 files. [25.70s]
```

第二条在临时副本逐项撤掉通知、订阅、祖先检查、调速许可、计时与统计等保护。
每个选定的用例必须先在原版通过，撤掉对应保护后再按预期失败。脚本会拒绝未选中用例、替换位置不唯一或测试异常退出的结果。

第三条检查只读约束和分页。脚本分别模拟删除调用、写库尝试和持久变更，要求三次都检出，再复测正常样本。
`peakKiB` 包含测试进程、样本和工作线程的峰值内存，单位为 1024 字节。耗时包括翻页和核对结果。

最后一条启动真实宿主和本地模拟模型。脚本优先查找 Rune 的 `2.6.7` 可执行文件，其次查找 `2.6.6`。
其他安装位置可把 `opencode-cli` 的绝对路径作为第一个参数。检查末尾是否输出 `PASS` 并返回零。
这个测试在沙箱内停用插件后重启实验宿主，不修改日常配置。

以下命令检查安装包，复跑真实五分钟首批、两分钟加速和时序反例。请为 `out` 选择尚不存在的输出目录。反例只修改临时测试副本，不修改安装包。

```sh
python3 tests/package.py out
python3 tests/host.py --package out/package --auto
python3 tests/races.py
```

## 许可和设计依据

自有代码采用 [`MIT` 许可](LICENSE)。模板文字见 [第三方声明](THIRD_PARTY_NOTICES.md)。以下设计文档随源码提供。

- [子会话回收设计与验收条件](docs/superpowers/specs/2026-12-21-child-session-gc-design.md)
- [自动回收与维护窗口](docs/superpowers/specs/2026-12-22-recycle-design.md)
- [提前过滤和可选调速](docs/superpowers/specs/2026-12-23-throughput.md)
- [OpenCode 条件删除需求](https://github.com/anomalyco/opencode/issues/74362)
