# 征文评审与入藏工作台

围绕一场征文活动登记来稿、办理匿名评阅、签发名额结果、核对馆藏授权并完成入藏交接。示例活动和材料均为合成数据。应用使用 Node.js 22 的 SQLite，TypeScript 与类型声明通过锁文件固定。运行时无需第三方服务。

```sh
npm ci
npm run build
npm test
npm run acceptance
PRIZE_DB=./prize.sqlite PORT=8080 npm start
```

建议 Node.js 22.16 或同一主要版本的较新发行版。省略 `PRIZE_DB` 时启动临时内存台账，省略 `PRIZE_POLICY` 时读取 `src/sample.ts` 中的示例活动。要替换规程，把同一结构写成 JSON 并用 `PRIZE_POLICY` 指向文件。已有台账仅能使用内容一致的规程。台账保存稿件及内部评审材料，活动操作人员需控制本机文件、备份和服务访问权限。

## HTTP

默认只在环回地址监听。本文所列角色由本地受信操作端填写 `X-Desk-Actor`，请求中的执行人必须与它一致。挂接多用户入口时，接入方需要自行验证用户身份并设置这一请求头。

`POST /commands` 统一接收 `{action, actor, key, at, data}`。`at` 是活动规程中的整数分钟，写入顺序不能使时间倒退。每个执行人的 `key` 唯一，完全相同的操作重试返回原回执。错误返回带机器可读 `code` 的 JSON。

| 环节 | 写入操作 | 查询入口 |
| --- | --- | --- |
| 投稿 | `submit`、`withdraw` | `GET /works/{id}` 查看版本、当前决定和授权缺口 |
| 排班和评阅 | `fillPanel`、`applyAllocation`、`cast`、`recuse` | `POST /editors/allocate` 预览，`GET /reviews` 和 `/reviews/{alias}` 查看个人任务 |
| 编辑核查 | `raiseConcern`、`concludeConcern` | `GET /works/{id}/concerns?version=1`、`/editors/concerns` |
| 定选和公开 | `freeze`、`announce` | `GET /decisions`、`/decisions/{id}/handoff`、`/announcements/{id}` |
| 授权和馆藏 | `registerGrant`、`revokeGrant`、`offer`、`accept`、`acknowledgeRecall` | `POST /usage`、`GET /deposits`、`/deposits/{id}/proof`、`/deposits/manifest` |
| 馆际移交 | `transferOut`、`transferReceive`、`transferReturn`、`transferReclaim`、`acknowledgeTransferStop` | `GET /transfers`、`/transfers/{id}`（`/handovers` 为同义资源） |
| 待办与核对 | `acknowledge`、`tick` | `GET /inbox`、`/editors/replay`、`/editors/compare` |

采用示例规程时，`Lark` 可以发起第一笔来稿，例如：

```sh
curl --fail-with-body -H 'Content-Type: application/json' -H 'X-Desk-Actor: Lark' \
  --data '{"action":"submit","actor":"Lark","key":"First","at":5,"data":{"id":"BlueStory","previous":0,"title":"海雾散去","text":"无署名正文","authors":["Lark"],"language":"zh","category":"novel"}}' \
  http://127.0.0.1:8080/commands
```

在收稿期结束后才能分配。供稿人负责移除拟匿名材料中的身份线索，评委端仅传稿件匿名材料和本人的代号。分配预览随时可能过期，确认时使用预览时的台账版本、时间和指纹。回避会撤销同一任务的旧评分，原评分仍可由编辑核查。每项取有效评分中位数后按权重合成。同分先看有效票数，再看投稿时点和稿件编号；只冻结一次正式结果，公开发布由编辑单独确认。

授权由每名作者登记给指定版本和语言、用途、地区，时间用半开区间。只有全体作者均满足计划范围，收件馆才可凭材料摘要签收。授权撤回后，有效覆盖尚存则继续使用，否则发待办并冻结后续使用，已签收馆随后确认。凭单可离线检查内容摘要、入选与签收的版本关系、所引用的授权和区间覆盖。来源真实性依赖用户从可信渠道取得凭单。撤回不会改写先前的签收材料。

## 馆际移交办理

分馆临时撤柜时，已入藏材料可通过移交单在两馆之间办理，不再需要编辑新发一条入藏邀约。移交单状态为 `in-transit`（已交出、在途）→ `received`（收件成功、配对完成），或 `in-transit` → `returned`（目标馆登记退回）→ `reclaimed`（原馆明确收回）。四个写入入口都走统一的 `/commands`，每个执行人的 `key` 唯一，相同操作重试返回原回执；同一办理的重复报告即使换用新 `key` 也只返回原回执，不重复落账。

1. **交出 `transferOut`**：由原馆（材料当前签收记录的保管馆）发起，`data` 为 `{id, deposit, target, note?, scope?}`。`deposit` 必须是本馆名下状态 `accepted` 且带签收回执的当前有效签收记录；`target` 是另一个馆方账号。`scope` 可选，为 `{language,use,region,starts,ends}`，表示目标馆实际接手的用途与地区；缺省时按活动规程的全部需求范围复核。同一签收记录存在在途或待收回移交时不能重复交出；已办结（接收或收回）后可再次发起。
2. **收件成功 `transferReceive`**：由目标馆发起，`data` 为 `{id, checksum, note?}`。摘要必须与原签收摘要（即原入藏记录的 `checksum`）一致；随后按 `scope` 或规程需求复核全体作者授权，覆盖不完整（例如运输途中作者撤权）时以 `insufficient-rights` 拒绝，移交停留在在途。通过后在目标馆生成新的 `accepted` 保管记录（编号为移交编号加 `-H`）并签发与既有入藏同构的回执，原馆记录转为 `transferred` 并指向新记录；目标馆成为唯一当前保管方，旧馆停止同一范围开放。原馆与目标馆仍可分别经 `/deposits/{id}/proof` 核对自己先前的凭证。
3. **退回 `transferReturn`**：材料缺失或摘要对不上时由目标馆登记，`data` 为 `{id, reason, issue?: 'missing'|'mismatch'|'other', checksum?}`。退回不改变任何保管记录；台账把追查与责任保留在原馆，`openableBy` 为空，不能凭退回请求重新开放。退回后再报接收以 `wrong-state` 拒绝。
4. **收回 `transferReclaim`**：由原馆对 `returned` 移交办理，`data` 为 `{id, note?}`。收回回执记录 `canOpen`：仅当原签收记录仍为 `accepted` 且当前授权覆盖完整时，原馆才重新成为可开放馆；若期间授权撤回、原记录已 `recalled`，收回只完成责任回归，不恢复开放。
5. **停用确认 `acknowledgeTransferStop`**：接手后再撤权时，授权撤回流程只停用当时实际有义务停止的馆所持有的保管记录（配对后是目标馆的新记录），待办与 `acknowledgeRecall` 都指向该馆；原馆能在 `/transfers/{id}` 看到交接结果，但对新记录确认会得到 `missing-deposit`，不能代确认。`acknowledgeTransferStop` 接受 `{id, checksum?, note?}` 并自动路由到本次移交当前 obligor 的保管记录；`checksum` 省略时按记录摘要核对。

编辑与馆方查询台账：`GET /transfers` 返回带指纹的台账（编辑看全量，馆方只看本馆涉及的移交），每行给出 `trackingBy`（谁承担追查）、`custodian`（当前保管责任馆）、`openableBy`/`openableReason`（哪家馆当前可实际开放及原因）、`pending` 与 `pendingParties`（仍需哪一方确认以及对应入口）、双方保管记录状态和时间线；`GET /transfers/{id}` 返回单笔详情、原始签收摘要 `originalReceipt` 与完整事件。`/handovers` 是同义资源。公告只绑定评选决议与入选结果，移交不触碰公告，`/announcements/{id}` 内容不随馆藏地点改变。

```sh
curl --fail-with-body -H 'Content-Type: application/json' -H 'X-Desk-Actor: Library' \
  --data '{"action":"transferOut","actor":"Library","key":"Move-Out-1","at":130,
    "data":{"id":"MoveOne","deposit":"DepositOne","target":"Branch"}}' \
  http://127.0.0.1:8080/commands
curl --fail-with-body -H 'Content-Type: application/json' -H 'X-Desk-Actor: Branch' \
  --data '{"action":"transferReceive","actor":"Branch","key":"Move-In-1","at":131,
    "data":{"id":"MoveOne","checksum":"<原签收摘要 64 位十六进制>"}}' \
  http://127.0.0.1:8080/commands
curl -s -H 'X-Desk-Actor: Editor' http://127.0.0.1:8080/transfers
```

## 本机台账

`npm run desk -- help` 列出命令。设置 `PRIZE_DB` 后，`apply commands.jsonl` 先检查全部记录的结构和操作号，再逐笔登记；遇业务错误停在具体行，前面已经登记的行保留。修正错误行后可以用原编号再运行，成功登记过的行返回原回执。 `replay Editor 3` 从操作日志复原第三笔后状态并核对原回执。 `compare Editor 1 3` 对比窗口两端稿件版本、签收状态及事件数量。 `verify FILE` 可直接核对离线凭单，完整性不符时返回退出码 2。 `transfers Editor` 输出馆际移交台账（换成馆方账号则只返回本馆涉及的移交）。移交的四个写入入口同样可以写进 `commands.jsonl` 逐笔办理。
