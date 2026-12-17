# 小说转剧本：正式运行规则的独立副本

核对时间：2026-10-23。已只读核实正式服务器 `yutong-first`（`admin1@192.168.10.36`）的 `/home/admin1/services/jubao-hermes/current`，实际指向 `/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6`。

**本次使用正式运行目录内已经存在的小说改编、剧本评估和内容合规规则，不重新编写创作规则。** 本机旧项目不含小说改编模块，不能代替当前正式基线。此前整理的本机通用 Agent 文档仅保留作参考，不列入有效加载清单。

## 复制范围和真实性

正式规则原文保存在 `docs/workflow-rules/formal/`，保持原相对目录和文件字节：

- `jubao-agent-novel-adaptation`：71 文件，1,856,927 字节，包含原著分析、小说大纲、人物、美术、剧本、分镜六个模块和原脚本。
- `jubao-skill-script-review`：139 文件，540,291 字节，包含剧本/短剧/小说/大纲评估、人物分析、摘要、评分分析等29个模块。
- `jubao-skill-content-compliance`：1 文件，51,517 字节，完整17节内容审核规范。
- 正式版 `capabilities.json` 与共同 `script-format.md`：2 文件，7,873 字节。

总计213文件、2,456,608字节。逐文件源路径与 SHA-256 在 [source-manifest.json](workflow-rules/source-manifest.json)，另存同一份 [formal-source-manifest.json](workflow-rules/formal-source-manifest.json)。所有213项已同时与远端源文件和本地副本 SHA-256 复核一致，核对结束时 `current` 指针未变化。

只读取技能、能力目录和共同格式，未读取 provider、`.env`、密码、账号、会话或用户小说。没有在正式目录执行任何技能脚本，没有修改正式文件。复制树中没有环境文件、证书、私钥或数据库，常见密钥字面量扫描无命中。

小说改编及剧本评估入口原文仍写有“环境标注：测试版”，此次按字节保留。该文字不改变文件确实来自上述正式 `current` 的事实。当前 `capabilities.json` 未公开列出 `novel-adaptation` 项，不能据目录存在宣称它当前一定出现在正式前台菜单；本工作台独立副本可直接复用已存在的规则。

## 后端固定加载清单

[manifest.json](workflow-rules/manifest.json) 的结构为 `common` 与 `stages`，路径均相对 `docs/workflow-rules/`。每次完整加载 `common + 当前stage`，不截断原文，不混入其他 Agent 主方法。

- `synopsis`：8,028 字符、4 文件；原小说入口、共同格式、独立评估入口、原 `novel-summarizer`。
- `characters`：22,683 字符、7 文件；原 `novel-characters` 及扫描、人物卡、schema、风格参考。
- `outline`：15,472 字符、7 文件；原 `novel-outline` 及分卷、骨架、分集、schema。
- `script`：12,320 字符、5 文件；原 `novel-script`、写作执行说明、schema。
- `score`：12,699 字符、5 文件；原独立评估入口、原 `drama-evaluator` 及完整指南。
- `quality`：31,962 字符、6 文件；完整内容合规规范，加原剧本质量门与schema。

全部低于后端约定的120,000规则字符上限，数字不等于模型 token 数。原稿、已确认阶段产物和输出预算还需单独计算。具体大小记录于 [manifest-metadata.json](workflow-rules/manifest-metadata.json)。

原文拆章与可复用脚本清单另见 [preprocessing-manifest.json](workflow-rules/preprocessing-manifest.json)。原著深度分析原文也列在该清单中，不能用一个故事摘要冒称已经完成逐章全量分析。

## 五步页面与原有模块

### 1. 原文拆章：原 `short-drama-novel-analyze`

原规则原生管道为：S0章节索引 → S1改编价值抽样快评 → S2逐章功能提取 → S3剧情单元与节奏聚合 → S4人物与设定归并 → S5改编价值与分集候选。当前页面可把章节索引显示为第一步，后续分析按范围调用，不能把仅拆章称为全量分析完成。

直接复用 `scripts/novel_index.py`，Python >=3.10、标准库。主要函数：`build_index(source)`、`verify_index(index_path, source)`、`sample_chapters(index_path, count)`、`coverage(index_path, analysis_dir)`。命令为 `index / verify / sample / coverage`。

原算法支持中文和阿拉伯章号（含千、两），选择章/回/节的主要编号单位，忽略长正文行伪标题，剔除前部目录，分卷检查编号，给章节绑定内容hash。关键字段为 `sequence`、`source_number`、`heading`、`line_start`、`line_end`、`content_sha256`；源文件另有 `sha256`。同卷重复、跳号、过短正文、无法解析章号等进入 `problems`，非空即停下处理。没有标题时不能假装解析成功，需要人工边界并经verify核对。

原文变更必须重建索引。后续都使用同一份索引切片，不重新用另一个正则切章。抽样必须注明覆盖率，未读章节不能算已审。分析产物中的来源span、功能摘要、未决项必须保留；人物归并只是候选，不能冒充已接受资产身份。

原规则存在套件事务发布要求，`suite-ref.json` 引用外部core；当前独立工作台尚未接入该core。可以复用独立索引函数，但不能宣称已完成原套件的publish/批准事务。`project_tool.py` 涉及项目状态写入，不宜作为本轮拆章快捷入口。

### 2. 故事梗概：原 `novel-summarizer`

正式剧本评估技能中已有专用小说摘要模块，要求深入读取材料，准确总结人物、关系、行动与事件，第三人称，500—800字，直接输出流畅正文、不带标题，严格按原文、不自行创作或改编。工作台页标题可以由界面承担，模型正文保持原模块要求。

这个阶段用于忠实梗概，不代替改编方向决定。小说入口要求分清原著事实、用户已同意的改编和本轮建议。仅给部分章节时，注明实际范围，不生成虚构的全书结局。

### 3. 人物小传：原 `novel-characters`

可独立从原文拆人物，也可以使用已确认 `outline.json` 进行seed。五步页面把人物放在分集大纲之前是原模块允许的独立入口；后续大纲可以反向使用已有 `cast.json`，避免重新拆一份不一致的人物表。

原步骤：分块 → 扫描roster → 精确归并及逐项复核mergeCandidates → 选角 → 人物卡 → assemble → validate。角色名包含关系只是候选，不能自动合并父子或同姓角色。没有原文就不能通过逐字引文核对。

`cast.json` 顶层包含 `source / lang / style / summary / characters`。人物卡包含姓名、别名、重要程度、oneLiner，persona中的身份、性格、说话方式、动机、弧光、关系和原文证据，以及形象与声音方向。`importance` 只允许 `protagonist / major / supporting / minor`。原文证据必须逐字匹配，不翻译；未知证据不可捏造。

本轮只做文字页面，不执行可选出图或TTS；原模块中形象/声音提示词是文字资产，生成这些文字不等于出图或配音成功。原上游声明需要原生校验，若后端尚未执行，只能标记待校验。

### 4. 分集大纲：原 `novel-outline`

必填参数是总集数、单集时长、题材；改编幅度为 `忠实 / 抽核 / 借壳`，原默认抽核要向用户说明，用户当前指定优先。已有偏好记录要保的角色和戏。

大纲五件套为改编说明、人物表、爽点表、分集梗概、资产清单；前四件由模型写，资产清单由脚本汇总。原schema包括：

- `adaptation`：一句话core，keep/cut/merge的what与why，risks的what与plan；关键保留项附原文证据。非忠实模式cut不得空。
- `characters`：唯一C编号、姓名、定位、tier、人物弧及from原著对应/合并记录。lead/support要arc。
- `scenes`：唯一S编号、场景名、primary；一次性场景有reusePlan。
- `beats`：唯一B编号、type、major/minor、落点episode、setup/payoff。
- `episodes`：ep连续且总数匹配；synopsis、hook、suspense非空，叙述体不写引号对白；登记场景和人物引用，必要时crowdPlan及warnings。

原文已有明确人工节点：骨架通过 `validate --stage beats` 后，由用户拍板“砍哪条线、合哪些人、大爆点落在哪集”，未点头不写完整分集。分集每批≤10集。规则保留角色分档上限、动态主场景上限、爽点间隔等确定性质量门，阈值可按原 `params.thresholds` 配置；不自行改写这些规则。

### 5. 最终剧本：原 `novel-script`

直接上游是确认的 `outline.json`。原 `seedFromOutline` 确定性搬运目标秒数、钩子、悬念、爽点与候选场景人物，模型只填戏，不重编已确认事实。默认每批≤3集；即使用户要全剧，也逐批生成与校验。

原交付是结构化 `script.json`，再渲染阅读稿。每集包含 `ep / targetSeconds / hook / cliff / beatsClaimed / hookBeat / scenes`；每场包含场景ID、人物、可选光照道具和flow。flow每项只能是动作，或说话人+台词+delivery，两者不可混合。数据存ID、界面显示真实名称。

原质量门包括时长容差±15%、单句台词默认≤35非空白字符、说话人属于当前场次或VO、hookBeat在全集前3拍内、每场至少一动作节拍、动作不能混入引号对白、爽点认领，以及角色/场景/光照/道具对账。语速4.5字/秒、动作2.5秒/拍是原可配置估算参数，不是实际视频秒表。

缺少outline或art时，原校验器会明确跳过相应上游检查；页面不得将“有些检查跳过”显示成全部对账通过。只有调用原校验函数并检查真实返回结果后，才显示其机械质量门通过。文学质量仍需实际审阅。

## 剧本评分：已有规则可以直接复用

正式 `jubao-skill-script-review` 已有10分制，不能再说“原工具完全没有评分”。当前manifest选用适合短剧的 `drama-evaluator`：核心爽点、故事类型、人物设定、人物关系、情节桥段五维，每维必须有具体依据、优劣及可执行建议。

原等级为：≥8.5优秀；8.0—8.4有潜力；7.5—7.9一般；≤7.4较差。原文没有明确五维权重公式，因此不能把自行加权结果称为原标准；综合结论应按原指南形成并说明判断依据。不要为了旧前端六格布局另造百分制。

另有 `script-evaluator`，以思想性、艺术性、观赏性三大类评估，艺术性6个子项、观赏性6个子项；与短剧五维属于不同方法，不在同次评分中混作一套。`score-analyzer` 对真实多轮分数统计S/A/B，不能为制造等级虚构多轮或重复计数；本轮没有因此发起额外模型调用。

## 剧本质检：机械检查与内容合规分开

机械检查复用原novel脚本和共同正文格式。自动检查可以判断schema、ID、集数、时长估算、单句长度、引用和原文hash，不能凭这些证明人物动机合理或文本有文学价值。共同阅读格式是“第N集”“N-M场 场景名 日/夜 内/外”“人物：…”“△动作”“人物名：对白”，真实换行、独立段落及段间空行。OS、画外音和有依据的括号神态允许。

内容审核复用完整 `jubao-skill-content-compliance/SKILL.md`，含17节、四类风险等级及A—J共54项自检。输出顺序是实际审核版本/范围和有限定总体结论、全部风险紧凑索引、A—J覆盖状态和待核验项、完成状态。每个问题给位置、最短必要原文证据、具体条款、语境判断及整改建议。

存在未处理红线、高风险或关键材料缺失时不能通过。无授权证据不等于已侵权；没有看到某个事实不等于不存在。条件性可保留和未经核验的平台参考不能被变成绝对禁词。此规范明确排除了画质、摄影、表演、封面等制作质量，也明确不保证平台过审。规则中有“仅依据当前实际全文、不能截断后声称全量审核”的要求，必须保留。

重新审稿必须读取同一稿件的新版本，不能混合不同批次或版本的通过结论。副本的AI审阅调用、人工确认、机械门通过、保存和导出应分别记录。

## 可复用函数与本次验证

- `short-drama-novel-analyze/scripts/novel_index.py`：`build_index / verify_index / sample_chapters / coverage`。
- `novel-outline/scripts/novel-outline.mjs`：`detectChapters / chunkVolumes / gateReport / validateOutline / computeAssets / renderMarkdown / renderHtml`。
- `novel-characters/scripts/novel-characters.mjs`：`chunkText / mergeRoster / mergeCandidates / applyMerges / seedFromOutline / assembleCast / validateCast`。
- `novel-script/scripts/novel-script.mjs`：`seedFromOutline / sceneSeconds / computeStats / gateReport / validateScript / renderMarkdown / renderHtml`。

这几个独立脚本只使用标准库，不需要API key；真实文字生成仍由独立后端调用已经授权的provider，规则副本本身不会调用模型。原正式技能入口明确注明过去只接入文字方法，上游脚本不代表此前已经执行；本工作台是复用脚本并独立接线。

本次仅在本地副本使用合成数据做了两组验证：章节索引识别3章、原文hash核验通过及原文变更后拒绝；剧本原校验器接受可用最小样本并拒绝未知说话人、超长台词。记录见 `verification/chapter-index-smoke.json` 与 `verification/script-gates-smoke.json`。没有执行真实模型或正式业务。

上游selftest文件仍引用未随正式技能分发的examples目录，因此不能将其历史宣称的154/355等测试数写成本次通过数。本次未声称跑过整套上游selftest。

## 关键来源路径与 SHA-256

以下仅列后端主入口和可复用算法；全部213项完整清单见source-manifest.json。原文保持不变，新增清单与本说明是本工作台的接线资料。

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-agent-novel-adaptation/SKILL.md`
  SHA-256：`e8e15e979ee56301bda148bae72d68a0687a7f589fcb6da02a46a2941cb0048c`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-agent-novel-adaptation/references/modules/novel-script/scripts/novel-script.mjs`
  SHA-256：`833511f3dcc01373687f12065cb8c843e505958fb344d015535ffb4c928bc7bc`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-agent-novel-adaptation/references/modules/novel-script/source-SKILL.md`
  SHA-256：`5e653561304e51593a6bd0c36d134fe7076b6352883752912085d312e1e12b7c`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-agent-novel-adaptation/references/modules/short-drama-novel-analyze/scripts/novel_index.py`
  SHA-256：`2ac9d845a5a48f4dabf7a9652587ccbdee6cb420131e0b3832ff9db163ce26c1`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-agent-novel-adaptation/references/modules/novel-outline/source-SKILL.md`
  SHA-256：`e611c46f54513ae200eff525fc83ef16e7b0531a84ab6a456923d7c534988dde`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-agent-novel-adaptation/references/modules/novel-characters/source-SKILL.md`
  SHA-256：`4ea2fbbdfa31cde78da6f038c27e6ec4758efe4bcf322a5099b72dae3d0e4da0`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-skill-script-review/references/modules/novel-summarizer/source-SKILL.md`
  SHA-256：`44a64f678580ce35cbb95d533bf4df4ebedccfede8bae0830e37f9c6a25283ad`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-skill-script-review/references/modules/drama-evaluator/references/guide.md`
  SHA-256：`1fdebf3be77a9e0f71bcdae6aff1ffd4247adfd59c8399267e0618d61a0eea9f`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-skill-script-review/references/modules/drama-evaluator/source-SKILL.md`
  SHA-256：`d754ae96eb3af077417690cf7a52fb6920b874c6533f16a8b7c1f38f4e7e0d4c`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/extensions/jubao-drama/skills/jubao-skill-content-compliance/SKILL.md`
  SHA-256：`f5cb8b9c1475c1877f4acb4db1da811713621ac33b2adf608ac9da9f9af5faec`

- 来源：`/home/admin1/services/jubao-hermes/releases/20261021-v2.1.0-r6/apps/drama-studio/shared/script-format.md`
  SHA-256：`6603a92b33bbd6ada51fc466a71170348d1ca3b69a40eca1fa793254f8bc6430`
