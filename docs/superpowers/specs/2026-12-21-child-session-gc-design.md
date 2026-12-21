<!-- delivery-class: ar -->
# OpenCode 子会话回收设计

子代理交回结果后，用户有时还会追问。过早清理会打断新任务。
本设计供插件开发者和使用者核对回收时机。主会话由用户管理。
第一版只列候选及原因。只有宿主能拒绝过期的删除请求，后续版本才考虑自动删除。

## 管理层版：先看哪些会话会受影响

成功后留出一小时追问。失败、中断或运行中取消，终态与父会话收到的通知一致时不用再等一小时。
子会话已经成功空闲后才取消作业的，若只有取消通知而无中断记录，先暂缓。
重查发现新任务、待处理工作或证据不足时，插件撤回估算中的候选。已取的历史页不随之改写。

第一阶段交付可复核的只读清单。用户能看见候选数量、原因和统计时刻。
第二阶段才涉及真实回收。它依赖 [OpenCode 条件删除需求](https://github.com/anomalyco/opencode/issues/74362) 或具备同等保证的宿主能力。
第一阶段的目标是零次删除调用，不承诺缩小数据库文件或降低模型响应时间。

## 技术版：架构决策记录

### 问题和选定方案

目标环境是本机 Linux 上的 OpenCode `2.6.6`。插件只处理同一目录的原生子代理会话。
普通删除会先中断执行，并递归删除后代。筛选完成后若有人追问，按旧编号删除会误伤新工作。
因此选用独立的只读插件。它按事件刷新预览，不包装或拦截用户的删除操作。

不采用以下方案：

- 保持现状不加插件：无需维护，但看不到哪些会话已送达、哪些还在等。
- 直接安装 `opencode-sweeper`：它也筛选根会话。最后一次查询和删除不是同一步。
- 直接改库：会绕过宿主删除事件。自行维护宿主分支则要承担每次升级的合并成本。

借鉴 Sweeper 的分批处理和删除前核查，不依赖其运行包、定时扫描或自动更新。
不修改 OpenCode、Magic Context、其他插件或用户配置。第一版不提供真实删除开关。

### 图 1：从任务活动到回收预览

范围为一个本机工作目录。图例：方框表示处理步骤，箭头从上到下表示触发或结果。

```text
[启动 / 事件 / 到期 / 手动刷新]
              | 合并相同请求
              v
      [只读核对当前记录]
              | 按表 1 判定
              v
     [暂缓 / 等待 / 候选]
              | 返回统计和原因
              v
         [只读预览结束]
```

看图说话：事件只提醒插件重新读取。即使计时器到期，插件也不能照旧清单执行操作。

### 数据来源和运行范围

`src/server.ts` 负责注册事件与查询入口，`src/reader.ts` 负责读取，`src/policy.ts` 负责判定。
这些是拟新增的模块。第一版只支持本地默认数据目录和精确版本，不自动兼容其他布局。

`ctx.session.list` 返回父子关系、`time.busy`、`time.idle`、`outcome` 等摘要。
`Session.Info` 不含 `time_suspended`、`time_compacting`、`doorbell` 和 `resume_attempts`。
`2.6.6` 的 `ctx.session` 也没有完整的消息、作业和收件箱查询。只靠 `outcome` 会误判正在重试的会话。
因此第一版在后台工作线程中只读查询本机 `opencode.db`。不连接外部服务，不启动命令行子进程。

#### 文件身份和读权限

只支持用户全局安装的本机实例。先检查 `ctx.app.version`、本地目录和默认数据目录。
拒绝远程工作区、目录转发、非默认数据目录和项目提供的路径。身份不明即不可用。
同一进程和脚本运行环境内共用一个只读工作线程。线程之外不持有插件的数据库连接。

1. 从根目录逐级用 `lstat` 检查到 `~/.local/share/opencode`。每级必须为真目录，不跟随链接。
   家目录以上仅允许系统管理员或当前用户所有，家目录起仅允许当前用户所有。
   拒绝其他用户可写的路径。组可写仅在上层已有当前用户独占的 `0700` 目录时允许。
2. 主库 `opencode.db` 及其 `-wal`、`-shm` 必须都已存在。逐个要求当前用户所有、普通文件、单硬链接、权限 `0600`。
   核对路径链及三个文件的设备号和索引节点号。首次连接前从 `/proc/self/fd` 记录宿主已打开的对应引用。
   每个文件至少保留一个原始描述符编号及身份作为见证。插件新开的描述符不得补作见证。
3. 每次打开前后、各批读事务前后、发布和取页前，都按同一基线复查路径、类型、权限和宿主见证。
   连接只供该基线使用。换库、配套文件消失或更换、核对失败时，按共享读故障处理。不可拼接两代数据。
   旧连接关闭并确认线程退出后，才可重新建立基线。不得用原连接给新文件背书。
4. 只读打开，禁止创建主库，启用并回读 `query_only`，不使用 `immutable`。核对表、列、类型和预写日志模式。
   不执行应用写入、建库、检查点或数据库维护。配套文件缺失时不能让 SQLite 尝试补建。
   只读连接仍可能更新共享内存中的读锁。文件检查只能发现检查点可见的替换，不能抵抗同权限恶意换回。
   本版仅适用于可信本机目录，不保证文件系统零写入。强隔离要求超出此边界时拒绝启用。

#### 统计范围

- `session_v2` 的 `directory` 必须与 `ctx.location.directory` 完全相等。排除非空 `workspace_id`。
  `parent_id` 为空值的根会话不进入清单。空字符串是异常引用，按失联暂缓。
  候选必须能找到父记录，两者的目录和 `project_id` 必须相同，父记录也必须没有远程工作区。
  只读父记录及其通知以核对结果。根会话不计入子会话统计，也不改变其手动操作。
- 首版只有叶子会话能成为候选。有后代、`fork_session_id`、反向派生引用、自引用、祖先环或失联时暂缓。
  有其他用途标记的子会话也暂缓，包括非空 `metadata`、`revert`、`time_archived` 或关联 `automation.session_id`。
  不通过标题推断身份。子会话消失后重查其父级，不触发级联操作。

### 判定规则

每批使用同一时刻 `now`，时间单位为毫秒。按以下顺序判断，首次不满足就停止。
子会话可见但证据不全时给出暂缓原因。若读取本身不可靠，按“失效与退出”返回不可用。

1. 先检查范围、父子关系和引用。再用子编号查 `session_inbox.session_id`、`job.session_id` 和 `job.child_session_id`。
   有任一匹配行，或 `time_suspended`、`time_compacting` 非空，或 `doorbell`、`resume_attempts` 非零，都暂缓。
   `time_suspended` 是执行占用时间。上次成功不能覆盖正在运行、等待、恢复或重试的状态。

   同一读事务内还要按父编号查 `session_inbox.session_id`，只核对 `type=synthetic` 的待送行。
   读取 `payload.metadata`。若 `source=subagent` 且 `childID` 等于本子编号，按占用暂缓，不看通知状态或入队时刻。
   其他子会话的待送通知不阻挡本记录。载荷无法解析或子代理通知归属不明时，对该父级下待核子会话按占用暂缓。
2. 按 `session_message.seq` 找子会话最后一条消息。必须是 `idle`，且 `data.outcome` 与 `idle_outcome` 一致。
   要求 `time_busy ≤ time_idle`，末条消息的 `time_created` 等于 `time_idle`。时间缺失、越界或歧义时暂缓。
3. 仅在本目录、同项目、无远程工作区的父会话中查 `synthetic` 消息。下述元数据均取自 `session_message.data`。
   取 `metadata.source=subagent` 且 `metadata.childID` 精确匹配的最新一条。
   按 `seq` 取新，不回退到旧成功通知。通知 `time_created` 必须严格晚于子会话 `time_idle`。
   核对宿主生成的首行：类型为 `subagent`，编号匹配，`state` 与 `metadata.state` 一致。
   首行仍为 `running`、格式不明或未收到通知时暂缓。只解析首行，不记录正文。
4. 只对符合表 1 的组合计算候选。时间须为非负安全整数，且不在未来。其他组合一律暂缓。
   成功会话到期时刻为 `max(通知时间, time_updated) + 3_600_000`。计算溢出时暂缓。

**表 1：子会话终态、父会话通知与等待时间**

| 子会话结果 | 父会话通知 | 预览决定 |
| --- | --- | --- |
| `succeeded` | `completed` | 到期或超过期限为候选，否则等待 |
| `failed` | `error` | 无额外等待，列为候选 |
| `interrupted` | `cancelled` | 有中断记录且取消通知已送达，无额外等待，列为候选 |

`subagent_join` 启用时，宿主可能暂扣已空闲子会话的成功通知，等后台作业结束。
此时取消作业可能留下 `succeeded` 和 `cancelled`。首版无法确认两者属于同一轮，按配对异常暂缓。
父收件箱为空也不能单独证明本轮送达。已撤销或丢失的通知若无法与旧轮次区分，仍有误报风险。

例：十点收到成功通知，十点四十分追问，十点四十二分收到新结果。
即使旧计时器在十一点触发，也要等到十一点四十二分再判定。
通知仅说明父会话中有结果记录。插件无法据此证明来源、唯一对应的执行轮次或用户已经阅读。

### 事件和调度

以本地目录和实例生命周期共同标识范围。各范围独立维护队列、判定、读者快照和代次。
调用 `ctx.event.subscribe` 后立即拉取首次 `next()`，不等待第一条事件就开始读存量。
实时流没有历史重放，也没有已就绪回执。启动和重连期间可能漏事件，查看时始终用新扫描核实。

迭代结束或抛错即断流。未卸载时延迟一秒重订阅一次并重扫；再失败则等手动刷新重连。

监听以下事件。用 `session.` 补全各名称；不依赖已弃用的 `session.idle`。

- 生命周期：`created`、`deleted`、`moved`、`forked`、`metadata.updated`、`archived`、`unarchived`、`renamed`、`message.content.updated`。
- 会话设置：`model.selected`、`agent.selected`、`permissions`。
- 执行：`execution.started`、`execution.succeeded`、`execution.failed`、`execution.interrupted`、`retry.scheduled`。
- 输入：`inbox.enqueued`、`inbox.delivered`、`inbox.cancelled`、`inbox.delivery.changed`、`synthetic`。
- 历史：`revert.staged`、`revert.cleared`、`revert.committed`、`compaction.started`、`compaction.ended`、`compaction.failed`。

事件只使相关估算失效。按当前和上次记录找出自身、原父级、新父级、派生来源和直接子会话。
对父会话的上述事件，即使没有子编号，也要合并重查其全部直接子会话。移出或删除时清掉旧归属。
父子关系变化需按旧、新关系更新受影响的后代。无法界定范围时重扫受影响目录，不输出其他目录的数据。

`inbox.enqueued` 只说明入队。`inbox.delivered` 只带父编号和收件编号，触发父级重读。
以落库的 `synthetic` 消息为准，不等同名事件。作业消失等未通知变化留给下次查看核对。
父级删除使相关后台判定失效。普通变更不改写已发布的历史页。

按 `id` 升序分批读，每批最多 100 个子会话，一个短读事务。按父级合并取待送和已送达的通知。
线程按目录轮转，每次处理一批。相同编号合并，读中收到变更就按编号作废在途结果并重读。

存量分页之外的新编号也入队。发布前合并已知变更，按编号去重。多批观察不承诺单时刻快照。

后台只更新估算和到期队列，不产生查询代次。一个单次计时器跟踪最近到期项，不设周期巡检。

### 失效与退出

本节统一规定失效：断流、卸载、待重查的不同编号超过 1,000 个、读取失败或超时，均撤销范围内所有代次。
清空估算、队列和到期项，拒绝迟到回传。重新连接或手动重扫成功前不发布清单。
初次存量总数不计入事件队列上限。新用户扫描只替换同范围的旧查询代次，不影响其他目录。

每次扫描或增量批从入队起用单调时钟计时，含排队和重查。满 10 秒仍未完成即失效。
主线程独立计时，发布和取页时再核对。排队超时只撤销本范围。数据库身份或结构异常是共享读故障。
执行中的读取超时或线程异常退出也算共享读故障，撤销此线程服务的全部范围。

卸载先注销查询、中止订阅并撤销发布资格。还有其他实例时只撤销本实例工作，保留在途读取的原截止时间。
最后一个实例退出或发生共享读故障时，停止派发并通知线程取消；批间检查取消，连接在正常退出前关闭。

从停止派发起，主线程最多等一秒；未退出则调用 `terminate()`，再等一秒确认退出。
若仍未确认，隔离旧线程，拒绝重建和发布，报不可用。实际退出前不得复用旧连接或声称已释放资源。
以上是主线程等待预算，不保证底层阻塞调用能在两秒内退出。

### 查询契约

以 `ctx.rpc.register` 注册远程过程调用（RPC，Remote Procedure Call）。定义 `id=opencode-subagent-gc`、
`events={}` 和唯一方法 `methods.preview`。输入输出使用严格的 `Standard Schema` 校验，不剥离未知键。
只接受空对象或恰含 `generation` 和 `offset` 的对象，不接受目录、会话编号或删除指令。

- 空对象请求新扫描，只有同范围的在途用户扫描可共享。完成后再次传空对象会替换旧代次。
  调用方中止只取消自身等待，不取消共享工作。代次为每次用户扫描新生成的随机唯一字符串，不跨实例复用。
- `generation` 是非空字符串，`offset` 是非负安全整数。二者只查现有代次，不启动新扫描。
  扫描中仅允许偏移零查询进度。完成后允许任意按 100 对齐且小于总数的偏移，空集合只允许零。
  同一页可以重复读取，并发读者不共享游标位置。新结果需要重新用空对象请求。
- 宿主拒绝输入形状时返回 `rpc.invalid_input`，注销或位置关闭可能返回 `rpc.unavailable`。
  宿主错误、中止和传输失败不属于下面的业务响应。客户端均不得显示旧候选或解释为零条。

响应只含以下各行列出的字段。时间为非负整数毫秒，计数和偏移为非负安全整数。

```text
scanning:    status, generation
unavailable: status, reason
ok:          status, generation, startedAt, finishedAt, total, counts, items, nextOffset
item:        childID, decision, reason, observedAt, dueAt
```

`status` 取对应行名。`scanning` 不返回部分数据。`unavailable` 的原因是 `stale`、`offset` 或 `offline`，
分别对应代次失效或跨范围、偏移不可用、服务不可用。优先判断服务，再查代次，最后查偏移。
只在 `ok` 中按子编号升序返回最多 100 条，`nextOffset` 是下一页起点，末页或空集为 `null`。

`childID` 是子会话编号字符串。`decision` 取 `hold`、`wait` 或 `candidate`。
`reason` 取判定规则的首个失败步骤：第一步关系 `relation` 或占用 `busy`，第二步 `terminal`，
第三步 `notice`，第四步 `invalid`。上述均暂缓，包含各步骤内的时间错误。

通过全部检查后，原因按表 1 行序为 `success`、`failure` 或 `cancelled`。
只有 `success` 有 `dueAt`，其余为 `null`。`counts` 是含 `byDecision` 和 `byReason` 的对象。
两项分别按全部判定值和全部原因值计数，缺项补零。各自之和都等于完整代次的 `total`。

结果只反映 `startedAt` 到 `finishedAt` 之间各条的 `observedAt`，不代表取页时仍符合条件。
只在内存保留必要编号、判定、时间和统计。不记录消息、命令、路径或凭据。不注册模型工具，不报告已释放字节数。

### 宿主条件删除的边界

下列内容是对未来接口的要求，不是 `2.6.6` 已有能力，也不在第一版实现。
宿主应核对预期父编号、不可复用的会话版本和最新终态通知的关联。
它必须把检查和关闭决定与新输入、恢复、创建后代及其他任务的接收互斥。
检查不符时返回冲突，不得中断工作、取消作业或删除任何记录。
即使版本检查已做，仍需拒绝根会话、有后代的会话和未完成的任务。

若宿主不支持、通知归属不可信或操作结果未知，禁止回退到普通删除。
不得将插件估算时间当作宿主版本。后续启用真实回收前须另行核验、授权，并重新读取当前状态。
只读预览清单不能作为执行队列。用户原来的手动删除行为保持不变。

## 完工判据与风险验证

以下是首版验收要求，尚未用成品插件执行。宿主实验只说明接口行为。

以下九条均须满足：

1. 数据源有效时，空目录或只有根会话返回零条。根会话、其他目录及非空 `workspace_id` 不计数。
   在同一宿主并发查看两个目录，核对代次和编号不串用，根会话不产生插件写入或删除调用。
2. 表 1 每行各有正例。成功到期成为候选，失败和中断在收到通知当时即为候选。
   逐个替换两端状态，覆盖六个错误组合和未知值。末条非 `idle` 或 `data.outcome` 不一致时暂缓。
   分别在运行中、启用 `subagent_join` 且成功通知暂扣后取消。待作业清空、通知送达后核对实际终态。
   前者 `interrupted/cancelled` 立即列候选，后者若为 `succeeded/cancelled` 则必须为 `hold/invalid`。
   若未触发目标分支，记为未覆盖，另以固定样本验证配对规则。
3. 分别让通知时间和 `time_updated` 较晚。到期前 1 毫秒等待，等于到期时刻成为候选。
   追问撤销旧估算并重计。对 `time_busy > time_idle`、终态时间不符、缺失、未来、负值、溢出逐一验证暂缓。
4. 用合格样本按表 2 逐个改变条件，验证暂缓原因。另用真实恢复、限流重试和排队追问复核旧通知无效。
5. 缺通知、旧通知、同毫秒、错误父级、错误子编号、格式损坏、首行运行或非运行状态与元数据不符均暂缓。
   最新匹配通知无效而早一条有效时仍须暂缓。补入新一轮有效通知后重新判定。
   同一子会话在第 100、200 毫秒连续失败，父级在第 300、400 毫秒依次收到通知。作业行已清空。
   第 350 毫秒第二条仍待送，必须为 `hold/busy`。第二条送达后立即为 `candidate/failure`。
   另留一条兄弟会话的待送通知，结果不变。移除父级待送检查后，前一断言必须失败。
6. 入队先于消息落库，送达仅提供父编号和收件编号。核对送达后子会话刷新，不依赖 `session.synthetic` 事件。
   覆盖移动、归档、撤销、压缩、元数据变化、父级删除、重复和乱序。断流重连、重启重扫后与独立清单一致。
   验证并发取页、中止单个读者、跨页变更和卸载后的迟到回传，历史页不混代，旧实例不能发布。
   事件测试须在发起新查询前直接观察后台判定，不能用查询重扫掩盖漏刷。
   从已到期成功样本分别切换模型、切换代理、修改权限，不追加输入。前两项末条不再空闲，须为 `hold/terminal`。
   权限变化只更新 `time_updated` 时，按新时刻重计为 `wait/success`。分别撤掉对应订阅，确认各断言失败。
7. 逐项验证表 3 的故障与错误通道。模拟读阻塞和排队超时，检查撤销范围、退出时限和未退出隔离。
8. 分别用 100、500、1,000 个实验子会话核对逐项判定和分类总和。记录读取批次、耗时和峰值内存。
   静止样本中每批最多读取一次完整的相关父通知集合，不能每个子会话重扫全库。
9. 按下述观察方法，正常场景中插件写入应用数据和调用删除的次数均须为零。每个违规对照必须单独失败。

**表 2：单因素暂缓样本**

| 原因 | 逐个改变的条件 |
| --- | --- |
| `relation` | 空字符串父编号、父级缺失、跨项目或跨目录、远程父级、自引用、祖先环、仍有后代 |
| `relation` | 本记录的 `fork_session_id`、其他记录反向引用、`metadata`、`revert`、`time_archived`、关联自动化任务 |
| `busy` | `time_suspended`、`time_compacting`、`doorbell`、`resume_attempts` |
| `busy` | 子编号匹配 `session_inbox.session_id`、`job.session_id` 或 `job.child_session_id` |
| `busy` | 父收件箱有本子会话的待送通知、损坏的合成载荷或缺少子编号的子代理通知 |

**表 3：读取与调用失败的判据**

| 注入条件 | 预期结果 |
| --- | --- |
| 缺表、缺列、类型不符、库忙、版本或数据目录不符 | 服务不可用，不返回旧页。恢复并重扫后可查询 |
| 目录链和三文件各自换链接、权限或属主异常、缺宿主见证 | 拒绝打开或撤销结果。目录中的非目标会话只过滤 |
| 两批之间及取页前分别替换主库、日志、共享内存文件或移走其一 | 旧连接即使能读也不能发布，所有受影响代次失效 |
| 队列恰好满与再多一个不同编号、截止前与达到截止时 | 前者不因该条件失败，后者撤销当前范围的历史页及在途结果 |
| 传额外键、负数、非整数、缺参数之一 | 宿主输入错误，不启动扫描 |
| 过时代次、跨目录代次、偏移未对齐或越界 | 业务不可用，原因与查询契约一致 |

#### 零写入和零删除的观察方法

在 `tests/readonly` 的一次性数据库中预置可识别记录，先确认读路径确实打开目标库并返回预期候选。
测试入口在注册插件前包装宿主会话变更方法，记录调用次数和名称。独立记录工作线程打开连接的参数与执行语句。
除只读查询、读事务和连接局部的只读设置外，任何写尝试都使测试失败，即使底层拒绝或事务回滚。
另核对静止副本中业务表内容和目录文件集合前后一致。对实际宿主的正常后台写入不归因给插件。

在副本内分别注入一次 `ctx.session.remove`、一次工作线程写表尝试和一次绕开包装的持久改动。
要求对应的调用计数、语句记录或内容差异触发非零退出。一次只注入一种，并核对报错来源。
移除注入后用相同样本复测。观察器只覆盖受测入口和持久差异，不声称识别所有原生调用。

首次接入须在断网沙箱使用实际插件入口，禁用真实模型和真实数据目录。
核对订阅、查询、卸载及数据库前后记录。使用可控时钟覆盖等待边界。
独立复核重点为数据访问范围、误报和事件失效。停用时移除插件并核对订阅退出，不需恢复用户数据。

## 文献与实现依据

- [OpenCode 2.6.6 插件会话接口](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/plugin/src/promise/session.ts#L242-L264)列出可调用方法。
  [宿主删除实现](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session.ts#L440-L454)说明为什么不能用普通删除兜底。
- [执行占用与释放](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/store.ts#L338-L355)解释占用字段。
  [通知构造](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/subagent-completion.ts#L93-L107)区分正文中的运行状态和元数据。
- [收件箱投影](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/projector.ts#L1099-L1137)说明何时写入通知。
  [宿主调用校验](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/rpc.ts#L108-L135)区分输入错误和业务响应。
- [逐条送达](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/inbox.ts#L643-L665)解释两条通知之间的读窗口。
  [空闲取消](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/subagent-job.ts#L31-L53)与运行中取消走不同路径。
  [切换记录](https://github.com/anomalyco/opencode/blob/v2.6.6/packages/core/src/session/message-updater.ts#L101-L128)会改变末条消息。
- [SQLite 预写日志](https://www.sqlite.org/wal.html)解释只读连接的配套文件要求。
  [Bun 工作线程](https://bun.sh/docs/runtime/workers)只承诺尽快退出，不能据此推断底层调用已停止。
- Tavily 找到 [Sweeper 0.3.2](https://github.com/jeffusion/opencode-sweeper/blob/f4b3a587f1c43c8fe308ac7476666f463b0396c7/src/v2.ts#L272-L338)，提交日期为 2026-10-31。
  [Kubernetes 条件删除](https://kubernetes.io/docs/reference/kubernetes-api/common-definitions/delete-options/)仅提供冲突处理先例。
- Exa 的插件检索超时。后续检索找到 [2005 年文件与存储技术会议论文](https://www.usenix.org/legacy/event/fast05/tech/full_papers/wei/wei_html/index.html)。
  论文讨论检查与执行之间的竞争，不能证明 OpenCode 的具体行为。
- Firecrawl 找到[历史清理提议](https://github.com/anomalyco/opencode/issues/16101)。关闭提议不等于功能已发布。
  [另一个并发问题](https://github.com/anomalyco/opencode/issues/68089)讨论删除期间的新输入，本设计还防范删除前状态已变。
- Context7 只返回[索引](https://context7.com/websites/opencode_ai_plugins)。订阅和查询注册以[官方服务端插件文档](https://opencode.ai/docs/build/plugins/server)和[调用文档](https://opencode.ai/docs/build/plugins/rpc)为准。
- [Magic Context #1162](https://github.com/cortexkit/magic-context/issues/1162)记录隔离环境中的缓存残留。不能把数据库记录减少换算成实际内存收益。
