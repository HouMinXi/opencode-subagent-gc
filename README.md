# opencode-subagent-gc

本项目为 OpenCode 的子会话提供回收预览。主会话的去留由用户决定。

首版供开发者在断网沙箱中验证。它既不删除会话，也不向模型注册工具。
候选数量不能换算成可释放的内存。不要用预览结果批量调用普通删除接口。

## 查看候选

服务端入口是 `src/server.ts`。本版只支持 Linux 上的 OpenCode `2.6.6`。
宿主和插件共用进程。插件核对默认数据库及其日志文件，再由工作线程分批读取。
每次查看只列当前目录的子会话，不读取远程工作区的通知。

沙箱使用临时主目录。全局配置 `~/.config/opencode/opencode.json` 的 `plugins` 数组指向包目录。
不要填单个源文件，也不要把数据库路径写进插件参数。新目录首次调用前，先确认该目录的插件状态为 `active`。

远程过程调用（RPC，Remote Procedure Call）方法为 `opencode-subagent-gc/preview`。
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

在仓库根目录执行以下命令。需要 Python 3、`bwrap` 和可从 `PATH` 找到的 Bun `1.4.4`。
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

## 设计依据

- [子会话回收设计与验收条件](docs/superpowers/specs/2026-12-21-child-session-gc-design.md)
- [OpenCode 条件删除需求](https://github.com/anomalyco/opencode/issues/74362)
