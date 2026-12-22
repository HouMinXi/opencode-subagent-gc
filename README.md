# opencode-subagent-gc

OpenCode 2.6.6 的本地子会话清理插件。默认只预览。需要时，可选择自动小批回收，或在维护窗口手动执行一批。插件不把主会话列为删除目标，不直接改数据库，也不向模型注册删除工具。

## 启用前必读：删除不可撤销

**不要在仍需保留完整历史、后台任务或后续追问的目录启用删除。** 删除子会话后，父会话中的通知不能还原子会话。清理记录不保证立刻释放内存、缩小文件或加快模型响应。

插件会在每次删除前核对目标、父级活动和通知。但官方接口只能按编号删除，检查和删除不能合成一个动作。检查通过后仍有三个风险：

- 新追问刚到，宿主可能中断并删除刚恢复的子会话。
- 目标刚创建下级，宿主可能递归删除新下级及其后代。批量上限只限制插件发出的调用次数，**不限制递归删除总数**。
- 目标或祖先刚移动，宿主可能删除已移到其他目录的同一目标。移动会话前请先停用回收并等在途调用结束。

这些时序可在隔离环境复现，发生概率未知。若不能接受，请只使用预览。即使有足够多的通知，宿主也没有提供把每条回执唯一关联到一次执行的编号。回执不代表用户已读或验收。

## 安装与兼容范围

仅支持 Linux、OpenCode `2.6.6`、默认本地数据目录和用户全局配置中的绝对包目录。请使用本地文件系统，不支持远程工作区或自定义数据库。不要在同一数据库上同时运行多个执行实例。只在可信环境中使用；同账号程序可以更改用户配置，其他插件也可操作会话。

在自己可控的全新目录中安装，固定版本并禁用安装脚本。发布到公共 npm 后可执行以下命令：

```sh
npm install --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ --prefix "$HOME/.local/share/opencode-subagent-gc/0.1.0-beta.1" opencode-subagent-gc@0.1.0-beta.1
realpath "$HOME/.local/share/opencode-subagent-gc/0.1.0-beta.1/node_modules/opencode-subagent-gc"
```

也可以从已核验的 npm 压缩包解包到自己的新目录。确认该目录有 `package.json` 和 `src/server.ts`。把目录的真实绝对路径作为字符串加入 `~/.config/opencode/opencode.json` 的 `plugins` 数组，保留原有配置。不要只写文件路径、项目配置、软链或包名。不要把本插件配置为自动更新。

在目标目录核对插件 `opencode-subagent-gc` 状态为 `active`，再查下面的 `status`。安装包不自带删除许可。宿主版本或数据文件身份不符时，不要用普通删除命令兜底。

## 回收规则

成功子会话在通知送达和会话更新时间中较晚的时刻起等一小时。失败、中断或取消不额外等一小时，但仍须终态与通知一致。追问会重新计时。只处理已核实的同目录叶子子会话。已有下级、派生引用、祖先忙、仍在重试、存在作业或收件箱待办时不删除。无法核实的记录保持暂缓。

## 开启一个目录

执行许可为 `~/.config/opencode-subagent-gc.json`，须由本人持有，权限 `0600`。主目录和 `.config` 不能允许组或其他用户写入。不要使用链接。用真实绝对目录替换示例目录，不包含子目录。**创建下列文件会授权删除，包括已存在的历史候选。**

```json
{
  "mode": "auto",
  "directory": "/work/project",
  "acceptRisk": "interrupt-and-recursive-delete"
}
```

`auto` 在目录加载五分钟后首次检查。每批结束五分钟后再检查，每批最多发出 5 次删除调用。插件随目录卸载而停止，不是常驻系统服务。未加载的目录不会定时清理。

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

检查 `output`。`mode` 是当前许可，`state` 为 `disabled`、`idle`、`running`、`stopped` 或 `blocked`。`reason` 给出原因。并发维护请求可能只返回 `busy`。

`examined` 为处理数，`skipped` 为跳过数，`sent` 为发出数，`confirmed` 为确认数，`unknown` 为未确认数。`confirmed` 只核实目标已消失，父会话和原回执仍在。它不统计或排除连带删除。

`more` 为真表示可能还有记录。每轮最多检查 1,000 条，下轮重新读取。统计按批次更新，不跨进程累计。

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

第一条运行判定、文件身份、查询和故障恢复测试。第二条在临时副本分别撤掉待送检查和三项订阅。
每次撤掉后，对应用例都应失败。检查脚本确认这四次失败后才返回零。

第三条检查只读约束和分页。脚本分别模拟删除调用、写库尝试和持久变更，要求三次都检出，再复测正常样本。
`peakKiB` 包含测试进程、样本和工作线程的峰值内存，单位为 1024 字节。耗时包括翻页和核对结果。

最后一条启动真实宿主和本地模拟模型。脚本默认查找 Rune 的 `2.6.6` 可执行文件。
其他安装位置可把 `opencode-cli` 的绝对路径作为第一个参数。检查末尾是否输出 `PASS` 并返回零。
这个测试在沙箱内停用插件后重启实验宿主，不修改日常配置。

以下命令检查安装包，复跑真实五分钟定时器和时序反例。请为 `out` 选择尚不存在的输出目录。反例只修改临时测试副本，不修改安装包。

```sh
python3 tests/package.py out
python3 tests/host.py --package out/package --auto
python3 tests/races.py
```

## 许可和设计依据

自有代码采用 [`MIT` 许可](LICENSE)。模板文字见 [第三方声明](THIRD_PARTY_NOTICES.md)。以下设计文档随源码提供。

- [子会话回收设计与验收条件](docs/superpowers/specs/2026-12-21-child-session-gc-design.md)
- [自动回收与维护窗口](docs/superpowers/specs/2026-12-22-recycle-design.md)
- [OpenCode 条件删除需求](https://github.com/anomalyco/opencode/issues/74362)
