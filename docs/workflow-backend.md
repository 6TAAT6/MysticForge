# 独立真实生成后端

`scripts/workflow_backend.py` 使用 Python 3 标准库，为工作台提供隔离会话、模型调用与后台任务。默认使用独立访问码，也可以显式开启免访问码直入模式。它不导入正式巨豹智能体后端，不读取正式账号、会话、稿件、数据库或 worker，不修改或重启正式工具。模型凭据只从当前独立服务的环境读取，不返回给浏览器。

当前工作台发布版本为 `20261023-r8`。`workflow_stream.py` 增量解析上游模型响应，`workflow_longform.py` 组织长文及多集快照，浏览器通过普通 HTTP 任务查询读取预览；工作台与浏览器之间没有新增 SSE 长连接。

## 接入静态服务

与 `serve.py` 放在同一目录，导入后在 `do_GET` 和 `do_POST` 的开头调用：

```python
import workflow_backend

if workflow_backend.dispatch(self):
    return
```

也可使用 `WorkflowAPI` 混入类的 `handle_workflow_get()`、`handle_workflow_post()`。返回 `True` 表示已经完成响应。现有静态文件白名单和安全响应头继续由主处理器负责。

## 环境配置

必需变量：

- `WORKFLOW_API_KEY`：独立服务后端使用的 provider 凭据。
- `WORKFLOW_BASE_URL`：固定 API 根地址，例如以 `/v1` 结尾的 HTTPS 地址；禁止 userinfo、query、fragment。仅回环地址允许 HTTP，供本地代理和合成测试使用。
- `WORKFLOW_MODEL`：固定模型标识。
- `WORKFLOW_API_MODE`：`codex_responses` 或 `chat_completions`。
- `WORKFLOW_RULES_DIR`：部署后的 `docs/workflow-rules` 绝对路径。

访问方式：

- 默认 `WORKFLOW_DIRECT_ACCESS` 关闭，必须配置至少 12 字符的 `WORKFLOW_ACCESS_CODE`；访问码不写入客户端 bundle。
- 仅 `WORKFLOW_DIRECT_ACCESS=1` 开启免访问码直入模式，此时可以不配置 `WORKFLOW_ACCESS_CODE`。浏览器打开文字流程后自动建立独立会话；已有合法会话保持原身份。`true`、`yes` 等其他值不会开启该模式。

可选变量：`WORKFLOW_TIMEOUT_SECONDS` 默认 `180`，上限 `1800`；`WORKFLOW_DAILY_LIMIT` 默认 `30`，允许 `0..1000`，其中 `0` 表示不限制每日次数；`WORKFLOW_MAX_OUTPUT_TOKENS` 默认和上限均为 `12000`。免访问码且不限每日次数的部署配置为：

```env
WORKFLOW_DIRECT_ACCESS=1
WORKFLOW_DAILY_LIMIT=0
```

环境文件必须位于静态产物目录之外，权限使用 `0600`。只提取用户授权沿用的必要模型键，不复制正式 `.env`、账号状态或整个运行目录。不要在命令行参数、日志、浏览器设置或交付说明中展示密钥值。

`codex_responses` 使用 `POST <base>/responses`，请求包含 `model`、`stream:true`、`store:false`、固定 `instructions`、`input` 和 `max_output_tokens`。`chat_completions` 使用 `POST <base>/chat/completions`，包含固定系统消息与经过校验的用户资料、`stream:true`、`max_tokens`。仅请求固定配置的地址，不跟随重定向，HTTPS 使用系统证书验证。

## 接口与访问边界

- `GET /api/workflow/status`：只读，返回 `{enabled,model,authenticated,directAccess}`，不设置 Cookie。
- `POST /api/workflow/session`：请求 `{}`，仅直入模式可用；自动建立独立会话并返回完整状态。有效 Cookie 不重新签发，无效或过期 Cookie 会被替换；默认模式返回 `403`，模型配置未完成返回 `503`。
- `POST /api/workflow/auth`：请求 `{code}`；成功设置 `HttpOnly; SameSite=Strict` 的 8 小时会话 Cookie。
- `POST /api/workflow/logout`：退出当前独立会话。
- `POST /api/workflow/index`：请求 `{text,sourceKind}`，小说调用现成章节算法，剧本和大纲按集/幕/部分整理，返回 `{chapters,warnings,sourceSha256}`，不调用模型。
- `POST /api/workflow/import-file`：原始字节请求体，`Content-Type: application/octet-stream`，`X-File-Name` 为 UTF-8 URL 编码文件名，返回 `{name,text,format,warnings}`。
- `POST /api/workflow/jobs`：创建任务，成功返回 HTTP `202` 与 `{id,status}`。
- `GET /api/workflow/jobs/<id>`：只允许任务所属会话读取；成功结果为 `{id,status,text}`，失败为 `{id,status,error}`；`progress` 包含 `{current,total,label}`。四个创作阶段可带 `preview:{sequence,text,label,kind}`，`kind` 为 `preparation` 或 `result`。
- `GET /api/workflow/jobs/<id>?afterPreview=<sequence>`：序号与当前快照相同时省略 `preview`，任务状态和进度仍返回；序号不同则返回当前完整快照，不返回需要拼接的局部差分。首轮、刷新或手动恢复查询不传该参数。参数最多 16 位十进制数字且不超过 JavaScript 安全整数上界，重复或非法序号返回 `400`；任务所属会话限制保持不变。

所有 POST 必须携带与当前 `Host` 一致的 `Origin`，认证类请求使用 JSON，正文不超过 `2 MiB`；索引、生成与文件导入使用 `128 MiB` 物理请求保护，单次仅允许一个索引或文稿解析。文件导入为原始字节，其余请求为 JSON。不提供跨来源 CORS。错误正文只返回固定的中文提示和错误代码，不返回上游错误原文、密钥、路径、源码或提交资料。

前端在直入模式自动连接，不显示访问码弹窗；同时到达的状态查询会合并。业务接口收到明确 `401` 时，前端检查当前模式，直入模式自动连接并只重试原请求一次；网络错误、`5xx` 和模型失败不会自动重试提交。默认访问码模式仍要求原鉴权。会话失效后，新会话不会继承旧任务所有权，旧任务查询返回 `404`，已有浏览器本地稿件仍保留。

任务请求结构：

```json
{
  "stage": "synopsis",
  "mode": "novel",
  "sourceKind": "novel",
  "projectId": "项目标识",
  "title": "项目名称",
  "source": "用户确认的原始资料",
  "sourceConfirmed": true,
  "documents": {},
  "settings": {"episodeCount": 12, "episodeMinutes": 2, "genre": "都市"}
}
```

`documents` 只允许 `synopsis`、`characters`、`outline`、`script`、`score`、`quality` 六个键，每项为 `{text,status}`。原始资料通过单独的 `source` 字段发送，不放入 `documents`。不再设置 100000 字符业务上限。`sourceKind` 为 `novel/script/outline`，默认 `novel`；只有达到 128 MiB 资源保护时明确拒绝，不会静默截断。

工作台新建 `novel` 项目的界面顺序为原文确认 → 梗概 → 人物 → 大纲 → 剧本，止于正文确认，不强制评分和质检。后端保留旧六个生成阶段的请求兼容，开始一个阶段前，其更早前置阶段必须为非空的 `status:"confirmed"` 文档。新审核入口统一使用剧本医生：`review` 仅支持 `score` 或 `quality`，要求原文已确认和 `documents.script` 已确认，允许对已有剧本直接审稿，不伪造前面几阶段的成果。历史审核报告及在途结果继续保留。

确认状态用于避免无意越级，不是可信的业务授权或人工验收凭据；真正的接口权限由独立会话决定。

## 规则与输出

每次只加载 `manifest.json` 中的 `common` 和当前阶段文件。清单中拒绝绝对路径、`..`、越出规则目录的链接；仅读取 Markdown 文件。单阶段规则上限为 `120000` 字符，超限返回明确错误。运行清单指向核实过的正式小说改编与剧本审阅规则，不加载旧通用 Agent 整包。

梗概、人物、大纲、剧本返回可编辑 Markdown。当前复用了正式规则原文，但没有执行原技能的结构化 `validateOutline`、`validateCast`、`validateScript` 脚本，所以不把这一适配层宣称为完整原生管道或原质量门验收。

评分返回 JSON 字符串：`{overall,summary,dimensions}`。固定五维为 `hook`（核心爽点）、`genre`（故事类型）、`character`（人物设定）、`relationship`（人物关系）、`plot`（情节桥段），各项及综合分均为 `0..10`。综合分由模型依据原正式规则判断；原规则没有数值权重，后端不自行加权或求平均。后端校验维度完整且唯一、数值范围与证据/建议字段，再输出固定顺序。

质检返回 JSON 字符串：`{summary,scope,verdict,coverage,incomplete,issues}`。`scope` 写明审核材料与范围；`coverage` 为实际检查项目的字符串数组；`incomplete` 为布尔值；`verdict` 只能为 `pass/revise/insufficient`。问题每项包含 `id`、`severity`（`P0/P1/P2`）、`category`、`location`、`quote`、`problem`、`suggestion`。材料不完整时后端强制 `insufficient`；发现 `P0/P1` 时强制 `revise`。空问题列表也只代表 AI 审阅结果，不代表业务验收通过。

SSE 必须出现明确完成事件，普通 JSON 必须有完成状态；连接提前结束、输出截断、空正文、非法评分或质检结构均标记为 `failed`，不会把部分结果冒充完成。

## 流式预览

服务端按实际收到的上游字节增量解码 UTF-8 和 SSE 事件，支持跨块字符、CRLF 与多行 `data`。Responses 只发布 `response.output_text.delta`，聊天协议只发布首个候选的正文增量，不把 reasoning 字段或上游错误原文写入预览。终态仍交由原完整性校验判定；`[DONE]` 或已经出现部分正文不能单独把未完成请求提升为成功。

`synopsis`、`characters`、`outline`、`script` 的每份快照带严格递增 `sequence`。长文分析、合并和连续性整理使用 `kind:'preparation'`，开始新的整理片段时重置显示；生成正文使用 `kind:'result'`，多集写作将已完成正文作为前缀累加。`score`、`quality` 不发布预览，避免展示半截 JSON 诊断报告。原有两参数 provider 回调继续兼容。

前端在四阶段任务运行中约每 600 毫秒查询一次。重复、旧序号和不属于当前项目/任务/阶段的快照不覆盖页面；预览只进入组件状态，不写正式 stage 或 `doc.updatedAt`。完整完成后保存 `job.text` 并切换到结构化稿件；失败保留预览供下载，下载内容明确标记“未完成”，旧稿仍可读取。网络错误保留已显示内容和原 `pending`，连续五次失败后暂停，用户可点击“恢复查询”；该动作不重新调用 `createJob`。

返回或刷新后，仍有效的原任务可重新获取完整快照。任务失效、服务重启及会话过期的恢复边界不变；失败片段不是持久化稿件，离页前需下载保留。交互与验收详情见 [流式输出说明](streaming-output.md)。

## 长文和文稿解析

`workflow_longform.py` 对超过 60000 字符的上下文分段处理，每片最多 24000 字符，逐片完整读取，再按最多八路分层合并；摘要是有损整理，不能等同于将全文同时放进模型上下文。多集剧本逐集使用对应完整大纲原段，超长单集继续分批并传递连续性记录。缺集、重复集号、分片失败和供应商截断均明确失败，不交付假完整结果。长文评分保留 `segmentReports` 和 `sourceCoverage`，质检由程序合并全部分段问题，禁止汇总时删除或降低 P0/P1。

`workflow_files.py` 支持 TXT、Markdown、DOCX、PDF、DOC、RTF、ODT、EPUB、CSV、TSV、XLSX、XLSM、XLS。解析在清理模型凭据后的独立子进程内进行，受内存、时限及解压体积保护；不执行宏和外部链接。扫描 PDF 使用副本 OCR 工具，识别结果可能存在繁简混用、版面次序或错字，需要结合预览核对。图片内文字与文档正文不能混为同一类提取成功。锁定依赖在 `scripts/requirements-documents.txt`。

## 资源与保留期

每个会话最多 1 个活动任务，整个服务最多 2 个；没有无限排队。每日预算按 UTC+8 日期计算，默认 30 次已受理调用，失败调用也占用额度。设置 `WORKFLOW_DAILY_LIMIT=0` 后不限制每日次数，单会话与全服务并发限制仍保留。不会自动重试模型请求。

会话、任务与每日计数均只保存在进程内存：重启会清空会话、任务和预算计数。完成任务最多保留 24 小时、最多 256 项，不是持久化业务档案；前端应保存需要保留的结果。登录失败按客户端地址限制为 10 分钟内 8 次，会话总量最多 256 个。

当前监听为局域网 HTTP，Cookie 没有 `Secure` 标记；如以后加 HTTPS 网关，应同步配置安全 Cookie、可信代理边界和持久化预算，不能直接作为公网多租户服务使用。

## 验证记录

2026-10-23 r8 已部署，完整后端在 `.local/file-import-venv` 中执行工作流套件 82/82 项通过；r8 前端冻结时 100/100 项通过，构建成功，无新增依赖，生产依赖审计 0 项已知漏洞。新增覆盖 UTF-8/CRLF 增量、四阶段完成前真实快照、失败保留、任务所属会话隔离、相同序号省略、长文复位及多集累加。发布更新三个流式模块，保留静态服务、索引、文件解析、规则与环境配置；画布、智能体未随本次工作台发布重启。见 [r8 发布回执](deployment-r8-receipt.json)。

本机真实 HTTP 合成慢速流与浏览器完成四阶段预览到保存，剧本运行中刷新恢复及失败片段下载、旧稿保留；该验证未调用真实模型。线上项目 `mvksqww1-nopqwf29r3a` 真实生成梗概、人物、大纲各一次，共 3 次真实生成提交；捕获大纲 `running` 时 1260 字符预览，随后完成保存，刷新后保留并导出。本轮未在线上再次生成最终剧本，不将合成流验收写成四阶段真实模型验收，也不据此认定稿件质量全部通过。见 [本地合成流回执](stream-r8-local-receipt.json) 与 [线上实测回执](stream-r8-live-receipt.json)。

历史 r6 联合回归 73/73 通过，包含长文首尾完整覆盖、逐集大纲匹配、异常终态、三来源索引、多格式解析及上传接口。Linux 实际验证 DOC、XLS 和中文扫描 PDF，回执见 [文稿工具实测](document-native-tools-receipt.json)。这些是该历史版本的测试与文件解析证据，不替代 r8 验收。

历史记录：2026-10-23 初版通过 `python3 -m unittest discover -s tests -p 'test_workflow*.py' -v` 执行 27 项测试（后端 22 项、原章节索引适配 5 项），全部通过，没有调用真实模型。后端使用本机合成 HTTP/SSE 服务，覆盖双协议解析、提前结束、访问码、Origin、Cookie、退出、任务所有权、阶段前置、输入大小、并发与每日预算、超时、阻止重定向、错误脱敏、五维评分与质检结构，以及普通 HTTP 处理器的 `dispatch` 接入。新增回归覆盖 Responses 失败与输出上限的区分、顶层错误事件，以及安全终态记录中枚举和 token 计数的白名单。

2026-10-23 直入模式更新：上述命令执行 34 项测试（后端 29 项、章节索引 5 项），全部通过；`npm test` 37 项通过，`npm run build` 成功。新增行为覆盖显式开启开关、每日次数 `0`、只读状态、自动会话、合法 Cookie 不轮换、新浏览器任务隔离、实际携带过期 Cookie 的替换及旧任务隔离、默认模式拒绝自动会话、空访问码拒绝、Origin/配置/会话总量/并发边界。前端覆盖并行连接合并、已有会话不重建、`401` 恢复一次，以及网络错误和服务错误不重复提交。这些测试使用合成 HTTP/SSE 与合成 fetch，未调用真实模型，也不代替部署后的浏览器验证。

章节索引的真实 HTTP 接口验证确认了原算法调用、正文开头空白保留和源 SHA-256 一致，且不调用 provider、不消耗生成额度。包含“第X章”开头的行会被原算法视为潜在章节标题，用户仍应核对章节边界与警告。

六个实际阶段规则已逐项加载验证，r8 保持原规则清单。上述历史记录、本地合成测试与线上真实生成分别记录，不互相替代。
