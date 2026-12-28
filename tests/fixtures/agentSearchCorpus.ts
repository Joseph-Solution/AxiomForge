// Made-up corpus for evaluating agent search_graph ranking:
// 300 notes (50 each: projects, decisions, meetings, bugs, recipes, books; half EN, half ZH),
// 40 explicit relations (20 EN, 20 ZH), and 50 agent-style questions (25 dev, 25 holdout;
// 25 English, 25 Chinese or mixed).

import { blockNode as block, chipNode, docOf, type JSONNode } from '../../src/core/tiptap';
import type { IGraphStore } from '../../src/store/interface';

export interface CorpusNote {
  id: string;
  title?: string;
  blocks: JSONNode[];
  /** Optional chip target ids added to the last paragraph. */
  links?: string[];
}

export interface CorpusRelation {
  id: string;
  title?: string;
  roles: Array<{ targetId: string; roleName: string }>;
  blocks?: JSONNode[];
}

export interface CorpusQuestion {
  query: string;
  target: string;
  lang: 'en' | 'zh' | 'mixed';
}

const p = (id: string, ...content: Array<string | JSONNode>) => block('paragraph', id, content);
const h = (id: string, text: string, level = 2) => block('heading', id, [text], { level });
const ul = (id: string, ...items: Array<[string, string]>) =>
  block('bulletList', id, items.map(([itemId, text]) => block('listItem', itemId, [p(`${itemId}p`, text)])));
const code = (id: string, text: string, language = '') => block('codeBlock', id, [text], { language });

// ---- 1. Featured notes (handcrafted targets + close distractors in each domain) ----

const FEATURED_NOTES: CorpusNote[] = [
  // Projects (EN)
  {
    id: 'p-en-01',
    title: 'Harbor API v2 project plan',
    blocks: [
      h('p01h', 'Scope and milestones'),
      p('p01a', 'Project goal: replace legacy XML endpoints with versioned JSON routes and cursor pagination before Q3.'),
      p('p01b', 'Rate limiting moves from per-IP counters to tenant token buckets stored in memory with burst size 120.'),
    ],
  },
  {
    id: 'p-en-02',
    title: 'Harbor API client SDK rollout',
    blocks: [
      p('p02a', 'Project rollout for the TypeScript and Python SDK packages calling Harbor API endpoints.'),
      p('p02b', 'Retries use exponential backoff with jitter on HTTP 429 and 503 responses only.'),
    ],
  },
  {
    id: 'p-en-03',
    title: 'Cedar mobile offline sync project',
    blocks: [
      h('p03h', 'Offline queue design'),
      p('p03a', 'Project notes for Cedar mobile sync: edits queue locally in an append-only journal while the phone has no signal.'),
      p('p03b', 'When connectivity returns, the sync worker compacts consecutive keystrokes and uploads deltas in 64 KB chunks.'),
    ],
  },
  {
    id: 'p-en-04',
    title: 'Atlas read-through cache project',
    blocks: [
      p('p04a', 'Project plan for introducing a shared Redis cache layer in front of the catalog database.'),
      p('p04b', 'Hot keys use probabilistic early refresh thirty seconds before TTL expiry to avoid thundering herds.'),
    ],
  },
  {
    id: 'p-en-05',
    title: 'Northstar metered billing project',
    blocks: [
      p('p05a', 'Project tracking usage aggregation for seat licenses and storage overages across enterprise accounts.'),
      p('p05b', 'Daily invoices roll up from idempotent event keys so replayed webhooks never double charge a customer.'),
    ],
  },
  {
    id: 'p-en-06',
    title: 'Lantern full-text index rebuild',
    blocks: [
      p('p06a', 'Project task to reindex two million archived support tickets without pausing live queries.'),
      p('p06b', 'Shadow index builds in a background shard and swaps atomically after checksum verification.'),
    ],
  },
  {
    id: 'p-en-07',
    title: 'Beacon webhook delivery project',
    blocks: [
      p('p07a', 'Project specification for signed outbound webhooks using HMAC-SHA256 headers and replay windows.'),
      p('p07b', 'Endpoints failing for 48 consecutive hours are paused automatically and notify the workspace owner.'),
    ],
  },
  {
    id: 'p-en-08',
    title: 'Quartz desktop updater project',
    blocks: [
      p('p08a', 'Project plan for staged delta updates on Windows and macOS with signed manifests.'),
      p('p08b', 'Rollout rings start at five percent canary users and halt if crash-free sessions dip below 99.5 percent.'),
    ],
  },
  {
    id: 'p-en-09',
    title: 'Harbor API deprecation checklist',
    blocks: [
      p('p09a', 'Project checklist for sunsetting v1 endpoints: add Sunset headers ninety days ahead and email active token holders.'),
      p('p09b', 'Keep read-only audit logs for one year after final traffic cutover.'),
    ],
  },
  {
    id: 'p-en-10',
    blocks: [
      p('p10a', 'Pebble telemetry collector project: sample slow database queries above 250 ms and strip user emails before shipping.'),
      p('p10b', 'Ring buffer caps local disk usage at 200 MB when the collector cannot reach the ingest server.'),
    ],
  },

  // Projects (ZH)
  {
    id: 'p-zh-01',
    title: '云雀前端重构项目计划',
    blocks: [
      h('pz01h', '阶段目标'),
      p('pz01a', '项目计划将老旧的多页模板拆分为按路由懒加载的单页应用，首屏脚本体积控制在 180 KB 以内。'),
      p('pz01b', '公共组件库统一使用设计令牌，避免暗色主题切换时出现样式闪烁。'),
    ],
  },
  {
    id: 'p-zh-02',
    title: '青松日志归档项目方案',
    blocks: [
      p('pz02a', '项目目标是将超过三十天的访问日志压缩为 Parquet 列式文件并转存到冷存储桶。'),
      p('pz02b', '按租户和日期分区后，审计查询成本下降约七成，保留周期为三年。'),
    ],
  },
  {
    id: 'p-zh-03',
    title: '远航订单库分表项目',
    blocks: [
      p('pz03a', '项目采用按商户编号哈希拆分为十六张物理表，历史数据通过双写队列平滑迁移。'),
      p('pz03b', '切换前连续七天运行对账脚本，确认零差异后再下线旧表写入。'),
    ],
  },
  {
    id: 'p-zh-04',
    title: '晨星缓存预热与雪崩防护项目',
    blocks: [
      p('pz04a', '项目针对大促零点流量，提前十分钟把热门商品详情加载进 Redis 集群并打散过期时间。'),
      p('pz04b', '单键失效时采用互斥锁回源，防止缓存雪崩压垮主库。'),
    ],
  },
  {
    id: 'p-zh-05',
    title: '星桥灰度发布平台项目',
    blocks: [
      p('pz05a', '项目支持按地域和白名单账号逐步放量，错误率超过百分之一时自动触发一键回滚。'),
      p('pz05b', '每次发布记录镜像摘要和配置快照，便于事后审计与复盘。'),
    ],
  },
  {
    id: 'p-zh-06',
    title: '灵犀图片压缩管线项目',
    blocks: [
      p('pz06a', '项目把用户上传的原图异步转为 WebP 和 AVIF 两种规格，并剥离 EXIF 定位信息。'),
      p('pz06b', '缩略图生成失败时回退到原图地址，不影响主流程保存。'),
    ],
  },
  {
    id: 'p-zh-07',
    title: '山海跨境结算项目笔记',
    blocks: [
      p('pz07a', '项目对接三家清算通道，按币种和手续费率动态路由，每日凌晨两点生成对账单。'),
      p('pz07b', '汇率锁定窗口为十五分钟，超时后需要用户重新确认订单金额。'),
    ],
  },
  {
    id: 'p-zh-08',
    title: 'Docker 镜像瘦身项目总结',
    blocks: [
      p('pz08a', '项目通过多阶段构建和静态链接把服务镜像从 920 MB 缩减到 42 MB，冷启动时间缩短一半。'),
      p('pz08b', '移除了容器内的包管理器与调试工具，减少漏洞扫描告警。'),
    ],
  },
  {
    id: 'p-zh-09',
    title: '微光全文检索升级项目',
    blocks: [
      p('pz09a', '项目为文档库增加中文分词与拼音前缀提示，索引重建采用蓝绿双别名切换。'),
      p('pz09b', '查询延迟 P95 目标控制在 80 毫秒以内，单次最多返回五十条摘要。'),
    ],
  },
  {
    id: 'p-zh-10',
    blocks: [
      p('pz10a', '青禾离线导入项目：支持从加密压缩包批量恢复笔记目录，冲突文件自动添加时间戳后缀。'),
      p('pz10b', '导入前先校验文件头与清单哈希，防止损坏压缩包污染现有工作区。'),
    ],
  },

  // Decisions (EN)
  {
    id: 'd-en-01',
    title: 'Decision: SQLite WAL mode over BoltDB for local storage',
    blocks: [
      p('d01a', 'Decision: use SQLite in WAL mode instead of BoltDB for the desktop local store.'),
      p('d01b', 'SQLite allows concurrent readers alongside a writer, supports ad-hoc SQL queries and FTS5, and avoids writing custom secondary indexes.'),
    ],
  },
  {
    id: 'd-en-02',
    title: 'Decision: Ed25519 keys for plugin signing',
    blocks: [
      p('d02a', 'Decision: sign extension packages with Ed25519 rather than RSA-4096.'),
      p('d02b', 'Signatures are 64 bytes, verification takes microseconds on startup, and key rotation needs no complex ASN.1 parsing.'),
    ],
  },
  {
    id: 'd-en-03',
    title: 'Decision: 14-day sliding window for session tokens',
    blocks: [
      p('d03a', 'Decision: issue opaque session cookies with a 14-day sliding expiry and 90-day absolute cap.'),
      p('d03b', 'Revoking a device removes one row in the sessions table immediately instead of waiting for a JWT to expire.'),
    ],
  },
  {
    id: 'd-en-04',
    title: 'Decision: stay on modular monolith instead of microservices',
    blocks: [
      p('d04a', 'Decision: keep billing, search, and notifications inside one deployable binary with strict module boundaries.'),
      p('d04b', 'Splitting into microservices now would add network retries and distributed tracing overhead for a six-person team.'),
    ],
  },
  {
    id: 'd-en-05',
    title: 'Decision: move CI builds to ARM64 runners',
    blocks: [
      p('d05a', 'Decision: run Linux unit and integration test jobs on ARM64 runners to cut monthly CI spend by 40 percent.'),
      p('d05b', 'Release packaging still builds both x86_64 and arm64 binaries before tagging.'),
    ],
  },
  {
    id: 'd-en-06',
    title: 'Decision: backup before every schema migration',
    blocks: [
      p('d06a', 'Decision: copy the SQLite file via VACUUM INTO before applying any schema migration, and abort if the backup fails.'),
      p('d06b', 'Keep the oldest pre-migration backup untouched so users can always roll back cleanly.'),
    ],
  },
  {
    id: 'd-en-07',
    title: 'Decision: store all timestamps in UTC milliseconds',
    blocks: [
      p('d07a', 'Decision: persist every created and edited timestamp as UTC epoch milliseconds and convert to local time only in the UI.'),
      p('d07b', 'Avoids daylight saving ambiguities when sorting edits across travel time zones.'),
    ],
  },
  {
    id: 'd-en-08',
    title: 'Decision: reject GraphQL in favor of typed REST',
    blocks: [
      p('d08a', 'Decision: keep HTTP JSON endpoints with OpenAPI schemas instead of introducing a GraphQL gateway.'),
      p('d08b', 'CDN caching, rate limits per route, and error monitoring stay simpler without arbitrary query depth limits.'),
    ],
  },
  {
    id: 'd-en-09',
    title: 'Decision: soft delete with 30-day trash retention',
    blocks: [
      p('d09a', 'Decision: deleting a workspace document moves it to Trash for thirty days before automatic permanent purge.'),
      p('d09b', 'Users can still empty the Trash manually after an explicit confirmation dialog.'),
    ],
  },
  {
    id: 'd-en-10',
    title: 'Decision: adopt strict TypeScript across packages',
    blocks: [
      p('d10a', 'Decision: enable strict null checks and noUncheckedIndexedAccess in all new modules.'),
      p('d10b', 'Legacy scripts migrate file by file whenever touched so diffs stay readable.'),
    ],
  },

  // Decisions (ZH)
  {
    id: 'd-zh-01',
    title: '决定：采用增量备份替代每日全量快照',
    blocks: [
      p('dz01a', '决定改为每小时上传 WAL 增量归档，每周日凌晨做一次全量基准快照。'),
      p('dz01b', '存储费用降低六成，故障恢复点目标从二十四小时缩短到一小时以内。'),
    ],
  },
  {
    id: 'd-zh-02',
    title: '决定：放弃微服务拆分，保持单体模块化',
    blocks: [
      p('dz02a', '经过两周评审，团队决定今年不把账单和权限拆为独立微服务，继续在单仓库内按领域隔离接口。'),
      p('dz02b', '等日活突破十万、发布冲突成为瓶颈后再重新评估拆分边界。'),
    ],
  },
  {
    id: 'd-zh-03',
    title: '决定：移动端 OAuth 令牌刷新采用双令牌轮换',
    blocks: [
      p('dz03a', '决定访问令牌有效期设为十五分钟，刷新令牌每次使用后立即作废并签发新令牌。'),
      p('dz03b', '一旦检测到旧刷新令牌被重放，立刻吊销整个令牌家族并要求重新登录。'),
    ],
  },
  {
    id: 'd-zh-04',
    title: '决定：前端表格放弃虚拟滚动之外的第三方重型网格',
    blocks: [
      p('dz04a', '决定自研轻量虚拟列表渲染，只绘制可视区域上下各十行，不再引入商业表格组件。'),
      p('dz04b', '省去了复杂授权条款，键盘导航和无障碍焦点也更容易控制。'),
    ],
  },
  {
    id: 'd-zh-05',
    title: '决定：gRPC 内部调用统一设置三秒超时与幂等重试',
    blocks: [
      p('dz05a', '决定所有只读 gRPC 接口默认超时三秒，遇到网络抖动最多重试两次，写接口禁止自动重试。'),
      p('dz05b', '上游必须透传截止时间，避免下游在调用方已放弃后继续消耗数据库线程。'),
    ],
  },
  {
    id: 'd-zh-06',
    title: '决定：TLS 证书改为 ACME 自动续期',
    blocks: [
      p('dz06a', '决定废弃手工工单申请证书的流程，改用 ACME 协议在到期前三十天自动续期并热加载。'),
      p('dz06b', '监控系统每天巡检剩余有效期，低于十四天即触发值班告警。'),
    ],
  },
  {
    id: 'd-zh-07',
    title: '决定：日志保留策略缩短为三十天热存储',
    blocks: [
      p('dz07a', '决定检索集群只保留最近三十天应用日志，更早的数据直接落盘到对象存储归档。'),
      p('dz07b', '既满足日常排障，又把集群磁盘开销压到原来的三分之一。'),
    ],
  },
  {
    id: 'd-zh-08',
    title: '决定：导出文档默认附带块编号锚点',
    blocks: [
      p('dz08a', '决定 Markdown 导出只给被引用的段落写入块编号标记，普通段落保持干净可读。'),
      p('dz08b', '重新导入时能精确恢复块级引用，同时不干扰外部编辑器阅读。'),
    ],
  },
  {
    id: 'd-zh-09',
    title: '决定：TypeScript 严格模式禁用隐式 any 与枚举',
    blocks: [
      p('dz09a', '决定全仓开启 erasableSyntaxOnly 和 strict 检查，统一用联合类型替代 enum。'),
      p('dz09b', '这样源码可以直接剥离类型运行，减少构建工具差异带来的坑。'),
    ],
  },
  {
    id: 'd-zh-10',
    title: '决定：客服工单暂不接入自动回复模型',
    blocks: [
      p('dz10a', '决定本季度只在后台提供草稿建议，由人工审核后再发送，避免错误承诺退款政策。'),
      p('dz10b', '等草稿采纳率连续四周高于八成再评估低风险问题的半自动发送。'),
    ],
  },

  // Meetings (EN)
  {
    id: 'm-en-01',
    title: 'Weekly platform sync — 12 March',
    blocks: [
      p('m01a', 'Meeting attendees: Clara, Devon, Priya. Reviewed Harbor API latency and staging backup drills.'),
      ul('m01b',
        ['m01i1', 'Devon will benchmark Postgres index bloat on the audit table before Friday.'],
        ['m01i2', 'Priya owns the DNS cutover runbook for the Frankfurt region.'],
      ),
    ],
  },
  {
    id: 'm-en-02',
    title: 'Postmortem meeting: checkout timeout incident',
    blocks: [
      p('m02a', 'Meeting summary: an unindexed foreign key scan locked the payments queue for eleven minutes during peak traffic.'),
      p('m02b', 'Action item: add lock-timeout 2s to all migration scripts and alert whenever queue depth exceeds 500.'),
    ],
  },
  {
    id: 'm-en-03',
    title: 'Design review meeting: canvas keyboard shortcuts',
    blocks: [
      p('m03a', 'Meeting notes: agreed that Space toggles card selection and Escape clears the active multi-select group.'),
      p('m03b', 'Right-click never changes selection; it only outlines the clicked card while the menu is open.'),
    ],
  },
  {
    id: 'm-en-04',
    title: 'Security triage meeting — April',
    blocks: [
      p('m04a', 'Meeting reviewed dependency advisories and token leak detection in CI logs.'),
      p('m04b', 'Rotated the staging webhook secret and enabled secret scanning push protection on all repositories.'),
    ],
  },
  {
    id: 'm-en-05',
    title: 'Customer advisory meeting: legal research workflow',
    blocks: [
      p('m05a', 'Meeting feedback: lawyers need exact paragraph citations that open the original clause in one click.'),
      p('m05b', 'They requested offline PDF bundles with stable footnote numbers for courtroom tablets.'),
    ],
  },
  {
    id: 'm-en-06',
    title: 'Sprint 18 retrospective meeting',
    blocks: [
      p('m06a', 'Meeting highlights: automated schema checks caught two bad migrations before merge.'),
      p('m06b', 'Pain point: flaky Windows file-lock tests slowed PR queues; scheduled cleanup for next sprint.'),
    ],
  },
  {
    id: 'm-en-07',
    title: 'Onboarding meeting with Maya',
    blocks: [
      p('m07a', 'Meeting covered local SQLite setup, branching rules, and where architectural decisions live.'),
      p('m07b', 'First starter task: add keyboard navigation to the folder picker dialog.'),
    ],
  },
  {
    id: 'm-en-08',
    title: 'Quarterly budget review meeting',
    blocks: [
      p('m08a', 'Meeting reviewed cloud egress charges, backup storage growth, and contractor hours.'),
      p('m08b', 'Moving static assets behind a regional cache saves roughly 1,400 dollars per month.'),
    ],
  },

  // Meetings (ZH)
  {
    id: 'm-zh-01',
    title: '会议记录：灰度发布与回滚演练',
    blocks: [
      p('mz01a', '参会人：小林、周明、阿宁。确认本次星桥灰度发布负责人是小林，回滚演练定在周四晚九点。'),
      p('mz01b', '如果健康检查连续三次失败，立刻切回旧版本并冻结配置变更。'),
    ],
  },
  {
    id: 'm-zh-02',
    title: '会议记录：数据库迁移与备份检查',
    blocks: [
      p('mz02a', '会议讨论了生产库升级停机窗口：必须先完成冷备校验，再执行表结构变更。'),
      p('mz02b', '负责人周明在周五前输出回退脚本，并在预发环境跑通全量演练。'),
    ],
  },
  {
    id: 'm-zh-03',
    title: '会议记录：搜索相关性评审',
    blocks: [
      p('mz03a', '会议复盘了用户反馈的搜索痛点：短词和中文双字词常常召回太多无关笔记。'),
      p('mz03b', '决定先建立五十道测试题集，对比标题加权和稀有词权重的效果。'),
    ],
  },
  {
    id: 'm-zh-04',
    title: '会议记录：移动端弱网同步讨论',
    blocks: [
      p('mz04a', '会议确认地铁通勤场景下经常出现半途断网，上传分片必须支持断点续传。'),
      p('mz04b', '阿宁负责梳理冲突副本提示文案，确保不覆盖用户刚刚输入的内容。'),
    ],
  },
  {
    id: 'm-zh-05',
    title: '会议记录：设计走查与暗色主题',
    blocks: [
      p('mz05a', '会议走查了侧边栏对比度和代码块的滚动条样式，要求正文对比度不低于 4.5 比 1。'),
      p('mz05b', '链接芯片在暗色背景下改用柔和蓝灰底色，避免刺眼。'),
    ],
  },
  {
    id: 'm-zh-06',
    title: '会议记录：季度安全审计同步',
    blocks: [
      p('mz06a', '会议核对了密钥轮换台账、最小权限角色表和只读代理的沙箱限制。'),
      p('mz06b', '明确错误提示里绝不能暴露本机绝对路径或数据库内部报错。'),
    ],
  },
  {
    id: 'm-zh-07',
    title: '会议记录：客户访谈——高校课题组',
    blocks: [
      p('mz07a', '课题组希望把文献摘录、实验记录和论文提纲放在同一个图谱里，支持一键追溯原始段落。'),
      p('mz07b', '他们最看重离线可用和标准 Markdown 导出，避免资料被平台锁定。'),
    ],
  },
  {
    id: 'm-zh-08',
    title: '会议记录：第三季度排期对齐',
    blocks: [
      p('mz08a', '会议确定优先完成只读代理搜索与白板读取，多白板和表格视图顺延到下个月。'),
      p('mz08b', '每周三下午做一次性能基线回归，守住启动和检索时延红线。'),
    ],
  },

  // Bugs & Incidents (EN)
  {
    id: 'g-en-01',
    title: 'Bug: duplicate invoices on DST spring-forward night',
    blocks: [
      p('g01a', 'Bug report: cron scheduler fired the 02:30 billing job twice when local clocks skipped forward.'),
      p('g01b', 'Fix: run all billing schedules in UTC and guard invoice creation with a unique period key.'),
    ],
  },
  {
    id: 'g-en-02',
    title: 'Bug: memory leak in WebSocket reconnect loop',
    blocks: [
      p('g02a', 'Bug report: heap grew by 40 MB per hour on flaky Wi-Fi because each reconnect registered a new message listener without detaching the old socket.'),
      code('g02b', 'socket.removeEventListener("message", onMessage);\nsocket.close();', 'ts'),
    ],
  },
  {
    id: 'g-en-03',
    title: 'Bug: Chinese IME swallows bracket completion',
    blocks: [
      p('g03a', 'Bug report: typing full-width brackets with Microsoft Pinyin inserted doubled brackets instead of opening the link menu.'),
      p('g03b', 'Fix: let the IME commit finish, then normalize full-width pairs on the next transaction.'),
    ],
  },
  {
    id: 'g-en-04',
    title: 'Bug: stale editor save overwrites second tab',
    blocks: [
      p('g04a', 'Bug report: closing a background tab flushed an outdated body over newer edits saved in another window.'),
      p('g04b', 'Fix: compare contentVersion against baseVersions and fork a conflict copy when they diverge.'),
    ],
  },
  {
    id: 'g-en-05',
    title: 'Bug: SQLite busy error under heavy import',
    blocks: [
      p('g05a', 'Bug report: bulk Markdown import threw SQLITE_BUSY when background thumbnail jobs held a short write lock.'),
      p('g05b', 'Fix: raise busy_timeout to 5 seconds and batch imported entities into a single transaction.'),
    ],
  },
  {
    id: 'g-en-06',
    title: 'Bug: surrogate pair split in long text pagination',
    blocks: [
      p('g06a', 'Bug report: slicing a 12,000 UTF-16 character page occasionally cut an emoji in half, leaving an unpaired high surrogate.'),
      p('g06b', 'Fix: step back one code unit whenever the last character before the cut is in D800-DBFF.'),
    ],
  },
  {
    id: 'g-en-07',
    title: 'Bug: Postgres index bloat slows audit queries',
    blocks: [
      p('g07a', 'Bug report: heavy churn on the status column inflated the B-tree index to 18 GB, pushing query latency past four seconds.'),
      p('g07b', 'Fix: run REINDEX CONCURRENTLY and tune autovacuum scale factor down to 0.05 on that table.'),
    ],
  },
  {
    id: 'g-en-08',
    title: 'Bug: CSV export drops leading zeros in postal codes',
    blocks: [
      p('g08a', 'Bug report: spreadsheet apps parsed 02138 as 2138 when opening exported customer addresses.'),
      p('g08b', 'Fix: quote postal code fields and prepend UTF-8 BOM only when requested for Excel.'),
    ],
  },

  // Bugs & Incidents (ZH)
  {
    id: 'g-zh-01',
    title: '问题排查：导出文件名含特殊字符在 Windows 失败',
    blocks: [
      p('gz01a', '问题复现：笔记标题里带有问号、冒号或尾随句点时，在 Windows 导出 Markdown 会报非法路径。'),
      p('gz01b', '修复方案：统一清洗保留名和非法符号，并在清洗后的文件名上检查冲突。'),
    ],
  },
  {
    id: 'g-zh-02',
    title: '问题排查：并发写入触发连接池死锁',
    blocks: [
      p('gz02a', '问题现象：高并发下单时两个事务以相反顺序锁住账户表与库存表，触发数据库死锁报错。'),
      p('gz02b', '修复：约定所有跨表事务一律先锁账户再锁库存，死锁告警归零。'),
    ],
  },
  {
    id: 'g-zh-03',
    title: '问题排查：深层嵌套引用导致栈溢出崩溃',
    blocks: [
      p('gz03a', '问题复现：构造十万层嵌套的引用块 JSON 时，递归解析直接触发堆栈溢出。'),
      p('gz03b', '修复：在独立引擎中限制栈深度并捕获非语法异常，失败后重建干净实例。'),
    ],
  },
  {
    id: 'g-zh-04',
    title: '问题排查：定时任务时区偏移导致日报少算八小时',
    blocks: [
      p('gz04a', '问题原因：容器基础镜像默认 UTC 时区，SQL 按本地零点截断时漏掉了前一天晚间的订单。'),
      p('gz04b', '修复：统一在查询边界传入显式 UTC 毫秒区间，不再依赖容器环境变量。'),
    ],
  },
  {
    id: 'g-zh-05',
    title: '问题排查：撤销历史在弹窗打开时误删卡片',
    blocks: [
      p('gz05a', '问题复现：在搜索框内按 Delete 或 Ctrl+Z 时事件冒泡到了白板监听，意外移除了画布卡片。'),
      p('gz05b', '修复：焦点位于输入控件或弹窗菜单内时直接跳过画布快捷键。'),
    ],
  },
  {
    id: 'g-zh-06',
    title: '问题排查：长行正则回溯卡死主线程',
    blocks: [
      p('gz06a', '问题复现：粘贴二十万个连续空格后，加粗语法正则发生指数级回溯，页面冻结三十多秒。'),
      p('gz06b', '修复：将相关解析改为线性扫描，二十万字符耗时降至十毫秒以内。'),
    ],
  },
  {
    id: 'g-zh-07',
    title: '问题排查：回收站恢复后无标题笔记名称过期',
    blocks: [
      p('gz07a', '问题复现：旧数据库缺少链接目标索引，恢复被引用笔记后上游无标题笔记仍显示旧名称。'),
      p('gz07b', '修复：重新解析正文中的芯片目标并刷新链接名称派生。'),
    ],
  },
  {
    id: 'g-zh-08',
    title: '问题排查：Safari 剪贴板粘贴丢失换行符',
    blocks: [
      p('gz08a', '问题复现：从代码编辑器复制多行文本到 Safari 时，行尾 CRLF 被合并成单个空格。'),
      p('gz08b', '修复：粘贴处理器先将 CRLF 规范化为 LF 再分段创建段落节点。'),
    ],
  },

  // Recipes (EN)
  {
    id: 'r-en-01',
    title: 'Country sourdough bread recipe',
    blocks: [
      p('r01a', 'Recipe hydration: 75 percent water, 20 percent active levain, 2 percent sea salt, bread flour with 15 percent whole wheat.'),
      p('r01b', 'Bulk ferment four hours with four coil folds, cold proof overnight at 4 C, bake in a Dutch oven at 245 C covered for 20 minutes then uncovered for 22 minutes.'),
    ],
  },
  {
    id: 'r-en-02',
    title: 'French press and espresso coffee grind recipe',
    blocks: [
      p('r02a', 'Recipe notes: espresso uses a fine grind at 9 bars for 28 seconds; French press needs a coarse grind steeped four minutes at 93 C.'),
      p('r02b', 'Brush and clean the grinder burrs once a month to remove rancid coffee oils.'),
    ],
  },
  {
    id: 'r-en-03',
    title: 'Meyer lemon curd tart recipe',
    blocks: [
      p('r03a', 'Recipe filling: whisk fresh Meyer lemon juice, grated zest, egg yolks, and sugar over gentle heat until 82 C, then whisk in cold cubed butter.'),
      p('r03b', 'Pour into a blind-baked almond shortcrust shell and chill four hours before slicing.'),
    ],
  },
  {
    id: 'r-en-04',
    title: 'Rosemary olive oil focaccia recipe',
    blocks: [
      p('r04a', 'Recipe dough: 82 percent hydration with extra virgin olive oil, fermented cold for 24 hours in an oiled sheet pan.'),
      p('r04b', 'Dimple deeply with wet fingers, drizzle brine and flaky salt, top with fresh rosemary needles, and bake at 230 C.'),
    ],
  },
  {
    id: 'r-en-05',
    title: 'Shoyu ramen broth recipe',
    blocks: [
      p('r05a', 'Recipe stock: simmer roasted chicken backs, kombu, dried shiitake, ginger, and charred scallions for five hours without boiling hard.'),
      p('r05b', 'Season each bowl with soy tare, aroma scallion oil, jammy soft-boiled egg, and springy alkaline noodles.'),
    ],
  },
  {
    id: 'r-en-06',
    title: 'Roasted garlic tomato soup recipe',
    blocks: [
      p('r06a', 'Recipe method: roast halved Roma tomatoes, a whole head of garlic, and shallots with olive oil and thyme until caramelized.'),
      p('r06b', 'Blend smooth with vegetable stock, fresh basil leaves, and a splash of sherry vinegar.'),
    ],
  },

  // Recipes (ZH)
  {
    id: 'r-zh-01',
    title: '麻婆豆腐食谱',
    blocks: [
      p('rz01a', '食谱要点：嫩豆腐切块加少许盐焯水去豆腥，郫县豆瓣酱小火炒出红油后下牛肉末与豆豉。'),
      p('rz01b', '出锅前分两次勾薄芡，撒上现磨汉源花椒面，麻辣鲜香且豆腐不碎。'),
    ],
  },
  {
    id: 'r-zh-02',
    title: '手冲咖啡参数食谱',
    blocks: [
      p('rz02a', '食谱比例：浅烘耶加雪菲十五克，水温九十二度，粉水比一比十五，中细研磨。'),
      p('rz02b', '闷蒸三十秒注入三十克水，随后分两段绕圈注水，总萃取时间控制在两分十秒左右。'),
    ],
  },
  {
    id: 'r-zh-03',
    title: '红烧肉家常食谱',
    blocks: [
      p('rz03a', '食谱步骤：五花肉冷水下锅加料酒姜片焯水，冰糖小火炒至琥珀色糖色后下肉翻炒上色。'),
      p('rz03b', '加生抽老抽、八角桂皮和热水小火慢炖五十分钟，最后大火收汁至油亮不腻。'),
    ],
  },
  {
    id: 'r-zh-04',
    title: '清蒸鲈鱼食谱',
    blocks: [
      p('rz04a', '食谱火候：一斤左右鲈鱼划刀抹少许盐与料酒，水沸后上锅大火蒸八分钟关火虚蒸两分钟。'),
      p('rz04b', '倒掉盘中腥水，铺葱丝姜丝浇热花生油激香，再淋蒸鱼豉油即可。'),
    ],
  },
  {
    id: 'r-zh-05',
    title: '酸种面包家庭发酵食谱',
    blocks: [
      p('rz05a', '食谱配比：高筋面粉四百克、全麦粉八十克、水三百六十克、天然酵种九十克、海盐九克。'),
      p('rz05b', '室温折叠三次后转入四度冰箱低温发酵十四小时，铸铁锅预热二百四十度烘烤。'),
    ],
  },
  {
    id: 'r-zh-06',
    title: '冷萃抹茶拿铁食谱',
    blocks: [
      p('rz06a', '食谱做法：宇治抹茶粉三克过筛，用四十毫升常温纯净水茶筅击打出细密泡沫。'),
      p('rz06b', '杯中加冰块和一百八十毫升燕麦奶，缓缓倒入抹茶液形成分层。'),
    ],
  },

  // Books (EN)
  {
    id: 'b-en-01',
    title: 'Book notes: Designing Data-Intensive Applications',
    blocks: [
      p('b01a', 'Book by Martin Kleppmann. Explains storage engines (LSM-trees vs B-trees), replication lag, and consensus protocols clearly.'),
      p('b01b', 'Key takeaway: serializable snapshot isolation prevents write skew without locking every read range.'),
    ],
  },
  {
    id: 'b-en-02',
    title: 'Book notes: Thinking, Fast and Slow',
    blocks: [
      p('b02a', 'Book by Daniel Kahneman. Contrasts fast intuitive System 1 heuristics with deliberate analytical System 2 effort.'),
      p('b02b', 'Notable cognitive biases: anchoring, availability cascade, base-rate neglect, and loss aversion.'),
    ],
  },
  {
    id: 'b-en-03',
    title: 'Book notes: The Elements of Typographic Style',
    blocks: [
      p('b03a', 'Book by Robert Bringhurst. Recommends comfortable measure of 45 to 75 characters per line for single-column prose.'),
      p('b03b', 'Typography exists to honor content: spacing, rhythm, and hierarchy guide the eye without calling attention to themselves.'),
    ],
  },
  {
    id: 'b-en-04',
    title: 'Book notes: A Pattern Language',
    blocks: [
      p('b04a', 'Book by Christopher Alexander. Organizes towns, buildings, and rooms into 253 interconnected architectural patterns.'),
      p('b04b', 'Pattern 159 (Light on Two Sides of Every Room) explains why rooms with windows on two walls feel far calmer.'),
    ],
  },
  {
    id: 'b-en-05',
    title: 'Book notes: The Timeless Way of Building',
    blocks: [
      p('b05a', 'Book companion to A Pattern Language: living spaces emerge through gradual local adaptation rather than rigid master plans.'),
      p('b05b', 'Good structure resolves competing forces naturally instead of forcing users into workarounds.'),
    ],
  },
  {
    id: 'b-en-06',
    title: 'Book notes: Why We Sleep',
    blocks: [
      p('b06a', 'Book by Matthew Walker. Deep non-REM sleep consolidates declarative facts from the hippocampus to the neocortex.'),
      p('b06b', 'Warm bedroom temperatures delay the core body temperature drop needed to initiate deep slow-wave sleep.'),
    ],
  },

  // Books (ZH)
  {
    id: 'b-zh-01',
    title: '读书笔记：《设计心理学》',
    blocks: [
      p('bz01a', '作者唐·诺曼提出示能、意符、映射与反馈四个核心概念，坏设计往往源于隐藏状态而非用户粗心。'),
      p('bz01b', '好的界面让操作结果立即可见，并在误操作发生前通过约束条件降低出错概率。'),
    ],
  },
  {
    id: 'b-zh-02',
    title: '读书笔记：《卡片笔记写作法》',
    blocks: [
      p('bz02a', '作者申克·阿伦斯介绍卢曼卡片盒工作流：每张永久笔记只表达一个独立想法，并用自己的话重写。'),
      p('bz02b', '写作不是从空白页开始，而是从笔记之间逐渐涌现的关联集群整理成文。'),
    ],
  },
  {
    id: 'b-zh-03',
    title: '读书笔记：《系统之美》',
    blocks: [
      p('bz03a', '作者德内拉·梅多斯梳理了存量、流量与增强/调节反馈回路，指出改变系统目标比微调参数更有杠杆效应。'),
      p('bz03b', '延迟过长的负反馈回路容易引发剧烈振荡，决策者常在看到滞后指标后过度矫正。'),
    ],
  },
  {
    id: 'b-zh-04',
    title: '读书笔记：《思考，快与慢》中文版摘录',
    blocks: [
      p('bz04a', '读书笔记整理：系统一依赖直觉与启发式判断，容易受锚定效应和可得性偏见影响；系统二负责慢速理性校验。'),
      p('bz04b', '事前验尸法（pre-mortem）能有效打破团队过度自信，提前暴露项目盲区。'),
    ],
  },
  {
    id: 'b-zh-05',
    title: '读书笔记：《数据密集型应用系统设计》摘记',
    blocks: [
      p('bz05a', '重点章节笔记：LSM 树写吞吐高但读放大明显，B 树点查稳定且更适合就地更新事务。'),
      p('bz05b', '复制延迟会带来读写不一致和因果反转，需要读写己写或单调读保证。'),
    ],
  },
  {
    id: 'b-zh-06',
    title: '读书笔记：《江南园林志》',
    blocks: [
      p('bz06a', '作者童寯总结传统造园讲究借景、障景与移步换景，小空间通过曲折廊道和花窗拉长游览节奏。'),
      p('bz06b', '山石与水面比例克制，留白处映照天光云影，比堆砌装饰更具层次。'),
    ],
  },
];

// ---- 2. Generated realistic domain notes to bring total to exactly 300 notes ----
// Each tuple creates a coherent, multi-block note sharing realistic vocabulary across domains
// so common terms (project, decision, meeting, bug, recipe, book, backup, cache, sync, 项目, 决定,
// 会议, 问题, 食谱, 读书, 笔记, 方案, 备份, 测试) occur in 50+ notes.

function buildExtraNotes(): CorpusNote[] {
  const out: CorpusNote[] = [];
  const add = (id: string, title: string, p1: string, p2: string) => {
    out.push({ id, title, blocks: [p(`${id}a`, p1), p(`${id}b`, p2)] });
  };

  // 15 more EN Projects (total 25)
  const enProjects: Array<[string, string, string]> = [
    ['Kestrel search telemetry', 'log zero-result queries and click positions for ranking audits', 'aggregate metrics nightly without storing raw user text'],
    ['Alder plugin sandbox', 'isolate third-party formatters in restricted worker threads', 'cap execution time at 500 ms and deny filesystem access'],
    ['Bramble export pipeline', 'stream large workspace archives to zip without buffering in RAM', 'preserve folder hierarchy and relative image links'],
    ['Solstice notification digest', 'batch mention alerts into one daily summary email per workspace', 'respect quiet hours configured in user preferences'],
    ['Flint keyboard command bar', 'fuzzy-match actions, recent notes, and folder jumps in one modal', 'rank recently opened items above older archive matches'],
    ['Orchard billing reconciliation', 'compare Stripe payout ledgers against internal usage tables nightly', 'flag discrepancies over five dollars for finance review'],
    ['Drift backup verifier', 'restore random nightly snapshots into a scratch container every Monday', 'run integrity checks and record restore duration'],
    ['Canopy dark mode tokens', 'audit contrast ratios for badges, borders, and syntax highlights', 'remove remaining hardcoded hex values from CSS modules'],
    ['Mariner mobile capture', 'add quick-share sheet on iOS and Android for clipping web excerpts', 'append clipped blocks to an inbox note with source URL'],
    ['Loom graph layout bench', 'measure pan and zoom frame times on 5,000-node whiteboards', 'switch distant cards to simplified rectangles below 35 percent zoom'],
    ['Trellis folder permissions', 'prepare read-only guest links for selected project folders', 'keep private scratch notes excluded by default'],
    ['Vesper audio transcription', 'test local Whisper models on 30-minute meeting recordings', 'insert timestamped paragraphs with speaker labels'],
    ['Cinder build cache', 'share compiled Rust artifacts across Linux and Windows CI jobs', 'evict cache entries unused for fourteen days'],
    ['Rowan markdown importer', 'map Obsidian wikilinks and callout blocks into native nodes', 'report unparsed frontmatter fields in an import summary'],
    ['Spruce backup encryption', 'encrypt exported JSON archives with user-supplied passphrases', 'derive keys using Argon2id and store salt in the header'],
  ];
  enProjects.forEach(([name, goal, detail], i) => {
    const n = String(i + 11).padStart(2, '0');
    add(`p-en-${n}`, `${name} project notes`, `Project milestone for ${name}: ${goal}.`, `Testing and backup plan: ${detail}.`);
  });

  // 15 more ZH Projects (total 25)
  const zhProjects: Array<[string, string, string]> = [
    ['风铃消息中心', '合并站内提醒与邮件摘要，支持按项目静音', '每天早八点推送未读汇总，避免频繁打扰'],
    ['翠竹文档导入器', '批量导入本地目录与双链笔记，保留原创建日期', '同名冲突时自动编号并在汇总页提示'],
    ['白鹭监控看板', '统一展示接口耗时、错误率与备份任务状态', '异常波动超过阈值时向值班频道发告警'],
    ['红杉权限审计', '记录敏感导出、成员变更与密钥轮换日志', '审计记录只追加不覆盖，支持按时间段筛选'],
    ['清风快捷键系统', '统一编辑器、列表和白板的键盘操作习惯', '所有弹窗支持方向键移动与 Esc 返回原焦点'],
    ['竹影离线检索', '在本地索引之上增加词频统计和片段高亮', '保证万条笔记规模下检索在两秒内完成'],
    ['海棠模板库', '提供会议记录、周报复盘和读书笔记常用模板', '新建笔记时可一键套用并自定义段落结构'],
    ['墨池代码高亮', '按需加载主流语言语法包，减少首屏包体积', '超长代码块默认折叠横向滚动条'],
    ['霜叶版本快照', '重要笔记在批量替换前自动生成历史副本', '支持逐块对比差异并一键回退'],
    ['苍松备份校验', '每周自动抽样还原冷备文件并跑完整性检查', '记录还原耗时与校验结果供团队复盘'],
    ['晴川移动同步', '优化蜂窝网络下的增量同步压缩率与重连策略', '弱网编辑先落本地队列再分批提交'],
    ['松涛性能基线', '为启动、保存、白板缩放建立自动化压测脚本', '每次发版前对比中位数与 P95 曲线'],
    ['云帆多语言包', '抽离界面文案并核对中英文术语一致性', '日期格式和数字分隔符随系统区域自动适配'],
    ['星河测试数据工厂', '生成贴近真实分布的笔记、关系与白板样本', '杜绝测试依赖个人真实资料目录'],
    ['听雨语音速记', '支持本地离线语音转文字并按停顿自动分段', '保留原始时间戳方便后续核对会议要点'],
  ];
  zhProjects.forEach(([name, goal, detail], i) => {
    const n = String(i + 11).padStart(2, '0');
    add(`p-zh-${n}`, `${name}项目方案`, `项目笔记：${name}方案目标是${goal}。`, `实施与测试计划：${detail}。`);
  });

  // 15 more EN Decisions (total 25)
  const enDecisions: Array<[string, string, string]> = [
    ['keep backup format plain JSON', 'human-readable exports are easy to inspect and recover without proprietary tools', 'rejected binary protobuf archives'],
    ['limit search results to 30 hits', 'agents rarely need more than the top ten hits and larger payloads waste context', 'rejected unbounded result arrays'],
    ['use ULID for entity identifiers', 'lexicographic sort matches creation order while staying globally unique', 'rejected auto-increment integers'],
    ['never auto-edit user config files', 'print copyable CLI commands instead of mutating Claude or Cursor settings silently', 'rejected automatic installer hooks'],
    ['separate public code and private docs', 'keep internal plans and reviews in a private submodule outside public history', 'rejected single monorepo with redaction scripts'],
    ['require confirmation before permanent purge', 'soft delete is reversible, but emptying Trash destroys blocks and relations forever', 'rejected single-click permanent delete'],
    ['keep hidden board cards searchable', 'hiding a card tidies a whiteboard layout and is not an access-control boundary', 'rejected excluding hidden cards from search'],
    ['use single-threaded write queue', 'serializing local mutations prevents self-inflicted optimistic concurrency retries', 'rejected concurrent store transactions'],
    ['drop IE and legacy Safari polyfills', 'desktop webview and modern browsers already support standard Intl and Crypto APIs', 'rejected shipping 60 KB of polyfills'],
    ['store board viewport outside graph', 'panning and zooming should not trigger sync commits or pollute undo history', 'rejected saving viewport inside view rows'],
    ['cap snippet length at 200 characters', 'short matched passages let agents decide which note to open with get_entity', 'rejected returning entire note bodies in search'],
    ['normalize pasted smart quotes in code blocks', 'curly quotes copied from slides break shell commands and JSON snippets', 'rejected leaving typography untouched in code'],
    ['pin exact lockfile versions in CI', 'frozen lockfiles prevent surprise transitive upgrades from breaking release builds', 'rejected floating minor ranges'],
    ['run contract tests on both stores', 'IndexedDB and SQLite must return identical receipts for every graph rule', 'rejected testing only one storage backend'],
    ['prefer pure logic modules over UI hooks', 'headless functions can be unit tested in milliseconds without mounting React', 'rejected embedding graph rules in components'],
  ];
  enDecisions.forEach(([title, why, rejected], i) => {
    const n = String(i + 11).padStart(2, '0');
    add(`d-en-${n}`, `Decision: ${title}`, `Project decision: ${title} because ${why}.`, `Rejected alternative: ${rejected}.`);
  });

  // 15 more ZH Decisions (total 25)
  const zhDecisions: Array<[string, string, string]> = [
    ['保留本地优先架构', '核心读写不依赖云端服务，断网环境下依然完整可用', '否决了纯云端强登录方案'],
    ['搜索结果默认排除纯双链', '无正文无标题的普通引用会淹没真正有内容的笔记', '否决了在综合搜索中混入全部裸链接'],
    ['只读代理独立进程运行', '无需打开主应用也能读取已保存的笔记快照，且不监听网络端口', '否决了通过本地 HTTP 服务暴露接口'],
    ['删除统一先入回收站', '软删除配合级联恢复可避免误删造成不可逆损失', '否决了直接物理删除行记录'],
    ['白板布局设置独立存储', '缩放和平移不应触发笔记保存版本号递增或进入撤销栈', '否决了把视口坐标写入图谱表'],
    ['错误提示不暴露本机路径', '返回给外部代理的报错只保留可操作说明，隐藏文件系统细节', '否决了直接透传底层异常堆栈'],
    ['中文检索采用双字切分', '兼顾现有短词与三字索引，不需要引入庞大的第三方分词词典', '否决了在客户端内置几十兆词库'],
    ['备份文件采用明文 JSON', '长期归档可读性高，任何脚本都能在多年后解析迁移', '否决了私有二进制归档格式'],
    ['关系成员上限分批分页', '防止超级枢纽节点一次返回上百千字节撑爆上下文', '否决了单次返回无上限列表'],
    ['公共仓库与文档仓库分离', '公开代码提交记录只描述改动与验证方式，内部复盘留在私有文档', '否决了单仓混放再人工清理'],
    ['核心图谱规则留在 TypeScript', '浏览器与桌面端共用同一套业务规则，存储层只负责行读写', '否决了在 Rust 重复实现一遍规则'],
    ['禁用未经审核的自动写入', '外部代理只能读取或提交待审提案，不能静默修改用户笔记', '否决了直接开放写入工具'],
    ['构建产物受体积预算约束', '首屏脚本超限时构建直接报错，避免重型依赖悄悄混入', '否决了仅靠人工定期检查'],
    ['随机测试先大范围探索再固定种子', '本地跑上百个种子挖掘边界问题，仓库保留快速回归种子', '否决了每次 CI 随机变化导致偶发失败'],
    ['外部安装采用复制命令而非改配置', '由用户自行粘贴接入命令，应用不越权改写其他软件配置文件', '否决了自动写入外部配置目录'],
  ];
  zhDecisions.forEach(([title, why, rejected], i) => {
    const n = String(i + 11).padStart(2, '0');
    add(`d-zh-${n}`, `决定：${title}`, `方案决定：${title}，原因是${why}。`, `已否决的备选方案：${rejected}。`);
  });

  // 17 more EN Meetings (total 25)
  const enMeetings: Array<[string, string, string]> = [
    ['Architecture sync — January', 'reviewed storage backend contract and cache invalidation boundaries', 'scheduled follow-up benchmark on 10,000 notes'],
    ['API review — February', 'walked through error status codes and pagination cursor encoding', 'agreed to document retry headers in the public guide'],
    ['Release readiness — v0.4', 'checked installer signing certificates and rollback steps on Windows', 'confirmed zero open P0 bugs before tagging'],
    ['UX critique — note list', 'tested date grouping headers and pinned note indicators with five users', 'simplified hover actions to reduce visual noise'],
    ['Incident review — search lag', 'analyzed why wildcard queries scanned every note body during peak load', 'added debounce and short-term FTS index checks'],
    ['Data modeling workshop', 'compared hyperedge relation roles against simple tag lists for research notes', 'kept explicit roles for evidence, risk, and decision'],
    ['Docs cleanup sync', 'verified automated link checker caught stale headings across guides', 'moved old bug postmortems into the dedicated bug record'],
    ['Infra cost check-in', 'reviewed CI minutes across Windows and macOS runners after caching changes', 'cut duplicate build steps from the release workflow'],
    ['Frontend guild — accessibility', 'audited focus rings, aria labels, and screen-reader announcements in menus', 'fixed Escape key focus restoration in dialogs'],
    ['Mobile sync checkpoint', 'measured delta payload size for typical daily note edits over LTE', 'deferred conflict merge UI until offline queue stabilizes'],
    ['Support feedback roundup', 'top three requests were better search ranking, block citations, and table editing', 'prioritized agent search and block links first'],
    ['Schema migration drill', 'practiced upgrading a v4 snapshot to v9 with backup verification enabled', 'verified backup copy remained untouched on simulated disk full'],
    ['Engineering 1:1 with Devon', 'discussed database indexing trade-offs and mentoring plan for new hires', 'agreed to pair on search performance profiling'],
    ['Engineering 1:1 with Priya', 'reviewed release automation ownership and upcoming conference talk outline', 'allocated two days next week for CI stabilization'],
    ['Product planning — Q2', 'aligned on local-first AI reader milestones before any cloud sync work', 'documented non-goals clearly in the roadmap'],
    ['Canvas performance review', 'compared painted overview mode against full DOM cards at low zoom', 'kept painted overview as default below threshold'],
    ['Backup restore tabletop', 'walked through user recovery flow after accidental folder deletion', 'confirmed trash restore preserves original folder links'],
  ];
  enMeetings.forEach(([title, topic, action], i) => {
    const n = String(i + 9).padStart(2, '0');
    add(`m-en-${n}`, `Meeting: ${title}`, `Meeting notes: ${topic}.`, `Follow-up project action: ${action}.`);
  });

  // 17 more ZH Meetings (total 25)
  const zhMeetings: Array<[string, string, string]> = [
    ['一月架构例会', '讨论了本地存储接口边界和缓存失效时机', '安排下周补充万条笔记规模的检索压测'],
    ['二月接口评审', '核对了错误码规范与分页游标结构', '补充接口说明文档并约定兼容性检查'],
    ['版本发布核对会', '检查了安装包签名、升级回退方案与测试报告', '确认无阻断性问题后推进灰度发布'],
    ['列表体验走查会', '评估了日期分组、置顶标记与文件夹缩进层次', '精简悬停按钮，减少日常浏览时的视觉干扰'],
    ['搜索性能复盘会', '分析了高频词查询变慢的根因与索引命中情况', '约定给候选集设上限并标明是否截断'],
    ['知识建模研讨会', '对比了多元关系角色与传统标签在文献整理中的差异', '保留问题、依据、决定、风险四类常用角色'],
    ['文档治理同步会', '核验了断链检查脚本和路线图状态同步规则', '把历史故障记录归入独立台账便于检索'],
    ['构建耗时优化会', '统计了双平台流水线编译和缓存命中耗时', '合并重复构建步骤，缩短单次验证等待'],
    ['无障碍体验走查', '检查了键盘焦点框、菜单朗读与快捷键冲突', '修复弹窗关闭后焦点丢失的问题'],
    ['客服反馈汇总会', '整理了本月最高频需求：搜索排序、块级引用与表格支持', '优先落地代理检索与白板读取能力'],
    ['备份恢复演练会', '模拟了误删目录与损坏快照后的完整恢复步骤', '确认备份校验失败时立即中止迁移'],
    ['前端工程周会', '讨论了大模块拆分进度与严格类型检查清单', '每周清理两处历史隐式类型'],
    ['一对一沟通——小林', '复盘了近期发布流程改进与索引查询调优经验', '下阶段重点负责检索质量测试集'],
    ['一对一沟通——周明', '沟通了跨平台脚本维护与数据库迁移演练计划', '安排两天时间清理偶发失败的集成测试'],
    ['二季度路线图对齐', '明确先完成本地只读代理，再推进多白板与长文编排', '在路线图中写清不做项与阶段验收标准'],
    ['画布缩放评审会', '对比了万卡缩放下的绘制帧率与交互延迟', '保留远景简绘模式并补齐回归基准'],
    ['安全边界复核会', '复核了回收站屏蔽规则与只读连接限制', '确认任何链接芯片都不会泄露已删除笔记标题'],
  ];
  zhMeetings.forEach(([title, topic, action], i) => {
    const n = String(i + 9).padStart(2, '0');
    add(`m-zh-${n}`, `会议记录：${title}`, `会议讨论要点：${topic}。`, `后续项目跟进：${action}。`);
  });

  // 17 more EN Bugs (total 25)
  const enBugs: Array<[string, string, string]> = [
    ['pinned note jumps after folder rename', 'renaming a folder accidentally updated entity updatedAt timestamps', 'kept updatedAt untouched for folder-only changes'],
    ['blank title shows raw JSON in tooltip', 'fallback formatter read content instead of derived plainText', 'switched tooltip to shared getDisplayName helper'],
    ['drag preview clipped on high-DPI monitors', 'devicePixelRatio was applied twice when positioning ghost cards', 'normalized coordinates before painting the overlay'],
    ['undo restores link to purged note', 'purgeEntities did not evict old relation steps from undo history', 'recorded all purged ids so history drops stale entries'],
    ['search box drops last character on rapid clear', 'debounced filter resolved after clear button reset state', 'added monotonic query token to ignore late responses'],
    ['code fence backticks break inside markdown export', 'code containing triple backticks closed the fence early', 'computed longest backtick run plus one for outer fence'],
    ['empty task item loses checkbox on reload', 'markdown parser skipped list items with empty paragraph text', 'inserted non-breaking space when serializing empty tasks'],
    ['accented characters fail case-insensitive search', 'SQLite built-in lower() only folds ASCII letters', 'lowercased search_text in Rust before writing FTS rows'],
    ['orphaned placement stamps stay after purge', 'permanent entity delete left rows behind in placement_stamps', 'deleted matching stamps inside the same commit transaction'],
    ['right-click opens browser menu on selected card', 'context menu guard checked global selection instead of pointer target', 'verified pointer sits over text before allowing native menu'],
    ['copied link keeps stale alias after target swap', 'swapMember updated the slot target without clearing old alias text', 'rewrote chip attributes atomically in the swap transaction'],
    ['scrolling list loses focus on virtualized rows', 'unmounting focused row returned keyboard focus to document body', 'kept active row mounted while it holds focus'],
    ['import fails silently on circular folder parents', 'malformed backup contained two folders pointing to each other', 'detected cycles and fell back to top-level placement'],
    ['whiteboard fit ignores resized card height', 'bounding box calculation used default height instead of stored size', 'shared card dimension helper between layout and renderer'],
    ['double Enter in picker creates duplicate link', 'second keydown fired before async createDrawnLink disabled the item', 'guarded submission with in-flight flag until settled'],
    ['dark theme scrollbar unreadable on Windows', 'default light scrollbar clashed with dark editor background', 'added color-scheme declaration on root document'],
    ['backup import skips empty folders', 'restore loop only iterated folders referenced by at least one note', 'persisted full folders array before importing entities'],
  ];
  enBugs.forEach(([title, cause, fix], i) => {
    const n = String(i + 9).padStart(2, '0');
    add(`g-en-${n}`, `Bug: ${title}`, `Bug symptom and root cause: ${cause}.`, `Fix and test: ${fix}.`);
  });

  // 17 more ZH Bugs (total 25)
  const zhBugs: Array<[string, string, string]> = [
    ['置顶笔记在移动文件夹后排序错乱', '移动目录时错误刷新了笔记修改时间', '改为仅更新目录字段，保持原修改时间不变'],
    ['空标题卡片悬停显示原始文本', '提示框直接截取了未解析内容而非统一显示名', '统一调用共享命名函数生成卡片标题'],
    ['高分屏下拖拽预览位置偏移', '坐标换算时重复乘以了像素缩放比', '在绘制层统一换算后再输出偏移量'],
    ['撤销操作把已清空的链接重新拉回', '永久删除后未从撤销栈剔除关联步骤', '返回全部被清空编号并同步清理历史记录'],
    ['快速清空搜索框后旧结果闪回', '较慢的上一轮查询晚于清空动作返回', '为每次搜索分配递增序号并丢弃过期响应'],
    ['代码块内含三个反引号导致导出截断', '外层围栏固定写死三个反引号被正文提前闭合', '统计正文最长连续反引号长度后加一作为围栏'],
    ['空白待办事项重载后丢失勾选框', '导出空列表项时未占位导致解析器忽略', '空待办项输出不换行空格并保留块编号'],
    ['重音字母搜索大小写不匹配', '数据库内置小写函数只处理英文字母', '写入索引前在程序侧完成完整小写转换'],
    ['右键菜单在画布边缘被窗口裁切', '定位逻辑未检测右下角剩余视口空间', '超出边缘时自动向内翻折并补齐边界测试'],
    ['交换关系成员后旧别名未刷新', '只更新了槽位目标编号却保留了芯片里的旧标签', '在同一次事务中同步改写对应正文芯片'],
    ['虚拟滚动列表移出视口后焦点丢失', '当前聚焦行被回收卸载导致键盘导航中断', '焦点所在行暂缓卸载直至移开'],
    ['导入循环嵌套目录导致死循环', '损坏备份中两个目录互为父级', '导入前检测环路并将成环节点放回顶层'],
    ['白板自适应缩放忽略调整后的卡片高度', '包围盒计算仍沿用默认尺寸未读存储宽高', '复用统一卡片尺寸函数计算画布范围'],
    ['选择器快速连按回车创建两条重复链接', '异步写入尚未结束时二次按键再次触发提交', '提交期间锁定按钮并在存储层做等值去重'],
    ['导入大备份时界面假死三秒', '主线程一次性解析并同步构建全部索引', '改为单事务批量写入并补齐耗时基准'],
    ['删除文件夹后回收站笔记仍指向旧目录', '级联更新遗漏了已软删除的笔记行', '软删目录时同步迁移回收站内笔记到上级目录'],
    ['搜索特殊引号触发索引语法报错', '未转义双引号直接拼入全文检索表达式', '对引号做双写转义并补充特殊符号测试'],
  ];
  zhBugs.forEach(([title, cause, fix], i) => {
    const n = String(i + 9).padStart(2, '0');
    add(`g-zh-${n}`, `问题排查：${title}`, `问题原因分析：${cause}。`, `修复与测试验证：${fix}。`);
  });

  // 19 more EN Recipes (total 25)
  const enRecipes: Array<[string, string, string]> = [
    ['Garlic butter skillet mushrooms', 'sear cremini mushrooms in a hot cast-iron pan before adding salt so they brown instead of steaming', 'finish with butter, minced garlic, thyme, and chopped parsley'],
    ['Crispy oven-roasted chickpeas', 'pat canned chickpeas dry thoroughly and toss with olive oil, smoked paprika, and cumin', 'roast at 200 C for 30 minutes until crunchy'],
    ['Classic basil pesto', 'pound pine nuts, garlic, and coarse salt before folding in fresh basil leaves and Parmigiano', 'stream in mild olive oil slowly so the sauce stays bright green'],
    ['Weeknight miso glazed salmon', 'whisk white miso, mirin, rice vinegar, and ginger into a thin paste', 'broil salmon fillets for 7 minutes until the glaze bubbles and caramelizes'],
    ['Brown butter chocolate chip cookies', 'toast butter until nutty amber specks form, then cool before creaming with dark brown sugar', 'chill dough 12 hours for crisp edges and chewy centers'],
    ['Spiced red lentil soup', 'saute onion, carrot, garlic, cumin, and coriander before simmering split red lentils in broth', 'finish with fresh lemon juice and toasted Aleppo pepper oil'],
    ['Homemade chili crisp oil', 'pour 170 C peanut oil in stages over crushed red chilies, toasted sesame, garlic flakes, and star anise', 'let infuse overnight in a clean glass jar'],
    ['Pan-seared duck breast', 'score skin in a diamond pattern and start in a cold skillet over low heat to render fat slowly', 'rest ten minutes after basting with thyme and garlic'],
    ['Pickled red onions', 'slice red onions paper thin and submerge in hot vinegar, water, sugar, salt, and peppercorns', 'ready in thirty minutes and keeps bright pink for two weeks'],
    ['Banana walnut bread', 'use heavily speckled ripe bananas mashed with yogurt, melted butter, and cinnamon', 'bake at 175 C for 55 minutes until a skewer comes out clean'],
    ['Crispy smashed potatoes', 'boil baby Yukon Gold potatoes in salted water until tender, smash flat on an oiled tray', 'roast at 220 C with rosemary and flaky salt until golden'],
    ['Thai green curry chicken', 'fry green curry paste in thick coconut cream until aromatic oil separates', 'simmer chicken thighs, bamboo shoots, fish sauce, and Thai basil'],
    ['Ricotta lemon pancakes', 'fold whipped egg whites gently into ricotta, lemon zest, flour, and buttermilk batter', 'cook on a medium-low griddle so the centers set fluffy'],
    ['Balsamic roasted Brussels sprouts', 'halve sprouts and place cut-side down on a preheated sheet pan with olive oil and salt', 'toss hot with aged balsamic vinegar and toasted pecans'],
    ['Cold brew coffee concentrate', 'steep coarsely ground medium-roast coffee at 1:6 ratio in filtered cold water for 16 hours', 'strain through a paper filter and dilute with water or milk'],
    ['Oatmeal raisin scones', 'rub cold cubed butter into flour, rolled oats, cinnamon, and brown sugar until pea-sized', 'brush tops with cream and bake 18 minutes at 205 C'],
    ['Charred broccoli with tahini', 'roast broccoli florets at high heat until edges char slightly', 'drizzle with lemon garlic tahini sauce and toasted sesame seeds'],
    ['Ginger scallion dipping sauce', 'pour smoking neutral oil over finely grated ginger, minced scallions, and flaky salt', 'serve over poached chicken, rice, or steamed greens'],
    ['Simple French omelette', 'whisk three eggs with a pinch of salt and cook over medium heat stirring constantly with butter', 'roll softly while the center is still glossy and custardy'],
  ];
  enRecipes.forEach(([title, step1, step2], i) => {
    const n = String(i + 7).padStart(2, '0');
    add(`r-en-${n}`, `${title} recipe`, `Recipe prep: ${step1}.`, `Cooking notes: ${step2}.`);
  });

  // 19 more ZH Recipes (total 25)
  const zhRecipes: Array<[string, string, string]> = [
    ['番茄炒蛋', '鸡蛋加少许温水与盐打散滑炒成型盛出，去皮番茄炒出沙状浓汁', '回锅翻炒均匀撒葱花，酸甜开胃'],
    ['蒜蓉西兰花', '西兰花加盐和几滴油焯水一分钟保持翠绿', '热油爆香蒜末翻炒均匀，勾极薄水淀粉挂汁'],
    ['糖醋排骨', '肋排焯水沥干后小火煎至表面微黄，按一酒二醋三糖四酱油调汁', '加开水焖煮半小时再大火收亮，撒白芝麻'],
    ['冬瓜排骨汤', '排骨焯净浮沫后加姜片葱结小火慢煲一小时', '最后二十分钟下带皮冬瓜，出锅前加盐与白胡椒'],
    ['葱油拌面', '小葱擦干水分冷油下锅小火熬至焦黄捞出，倒入生抽老抽与白糖煮沸', '趁热拌入筋道碱水面，香气浓郁'],
    ['宫保鸡丁', '鸡腿肉切丁抓腌上浆，干辣椒与花椒小火呛香后大火滑炒', '倒入荔枝口碗汁收浓，最后放酥脆花生米'],
    ['干煸四季豆', '四季豆彻底沥干水分少油慢煸至表皮起虎皮皱纹', '下芽菜碎、蒜末和干辣椒同炒，咸香下饭'],
    ['黑椒牛柳', '牛里脊逆纹切条加蛋清淀粉抓匀封油锁水', '大火快炒变色后下洋葱青椒和现磨黑胡椒汁'],
    ['莲藕花生猪骨汤', '粉藕滚刀切块与花生、猪筒骨同入砂锅慢炖九十分钟', '汤色奶白清甜，只需少量盐调味'],
    ['椒盐杏鲍菇', '杏鲍菇手撕长条挤干水分裹薄脆糊炸至金黄酥脆', '出锅趁热拌匀椒盐粉、洋葱碎与红椒粒'],
    ['蚝油生菜', '生菜沸水加少许油盐烫十五秒立刻捞出控水', '蒜末爆香加蚝油清水勾薄芡淋在菜叶上'],
    ['皮蛋瘦肉粥', '大米加少许香油提前浸泡半小时，煮至米花完全绽放', '下腌好肉丝与切块皮蛋再煮五分钟，撒姜丝葱花'],
    ['香煎三文鱼', '鱼排擦干撒海盐黑胡椒，鱼皮朝下冷锅慢煎逼出油脂', '翻面煎两分钟挤新鲜柠檬汁解腻'],
    ['凉拌黄瓜木耳', '泡发木耳焯水过凉，拍黄瓜加少许盐刹去多余水分', '淋蒜泥、香醋、生抽和热花椒油拌匀'],
    ['桂花酒酿小圆子', '清水煮沸下糯米小圆子至浮起，倒入米酒与冰糖小火微滚', '关火前淋蛋花并撒干桂花增香'],
    ['土豆炖牛腩', '牛腩冷水焯去血沫，番茄与香料炒香后小火炖煮八十分钟', '最后二十分钟放土豆块吸饱肉汁'],
    ['烤蜜汁鸡翅', '鸡翅划刀用生抽、蜂蜜、蒜末和黑胡椒冷藏腌制四小时', '烤箱二百度烤二十五分钟，中途刷两次蜂蜜水'],
    ['紫菜蛋花汤', '头水紫菜略冲放入碗底，加虾皮、香油和白胡椒粉', '沸水淋蛋液冲入碗中，清爽快手'],
    ['焦糖布丁', '细砂糖加少许水熬至深琥珀色铺底，牛奶淡奶油与蛋黄过筛入模', '水浴一百五十度烘烤四十分钟冷藏定型'],
  ];
  zhRecipes.forEach(([title, step1, step2], i) => {
    const n = String(i + 7).padStart(2, '0');
    add(`r-zh-${n}`, `${title}食谱`, `食谱准备：${step1}。`, `火候与调味笔记：${step2}。`);
  });

  // 19 more EN Books (total 25)
  const enBooks: Array<[string, string, string]> = [
    ['The Design of Everyday Things', 'Don Norman breaks down affordances, signifiers, conceptual models, and error-tolerant constraints', 'good interfaces make system state visible without lengthy manuals'],
    ['A Philosophy of Software Design', 'John Ousterhout advocates deep modules with simple interfaces hiding substantial complexity', 'shallow wrappers and pass-through methods add cognitive load'],
    ['Working Effectively with Legacy Code', 'Michael Feathers defines legacy code as code without tests and catalogues safe seam techniques', 'characterization tests lock existing behavior before refactoring'],
    ['The Pragmatic Programmer', 'orthogonality, tracer bullets, and small reversible prototypes keep projects adaptable', 'broken windows should be fixed early before decay spreads'],
    ['Release It!', 'Michael Nygard catalogues stability patterns: timeouts, circuit breakers, bulkheads, and backpressure', 'unbounded queues turn transient slowdowns into cascading outages'],
    ['Site Reliability Engineering', 'error budgets balance feature velocity against service reliability with explicit SLO targets', 'toil should be capped and automated away continuously'],
    ['Database Internals', 'Alex Petrov details B-tree page layouts, write-ahead logs, compaction strategies, and distributed consensus', 'understanding disk page alignment clarifies index performance'],
    ['Refactoring', 'Martin Fowler emphasizes tiny behavior-preserving steps verified by a fast test suite', 'never mix structural refactoring with behavior changes in one messy edit'],
    ['The Art of Doing Science and Engineering', 'Richard Hamming stresses picking important problems and learning style over rote techniques', 'prepared minds notice anomalies others dismiss as noise'],
    ['How Buildings Learn', 'Stewart Brand traces shearing layers: site, structure, skin, services, space plan, and stuff', 'adaptable buildings outlive monumental designs that resist change'],
    ['Seeing Like a State', 'James C. Scott shows how top-down legibility schemes fail when they erase local practical knowledge', 'resilient systems preserve room for local adaptation'],
    ['The Visual Display of Quantitative Information', 'Edward Tufte champions high data-ink ratios, small multiples, and clear direct labeling', 'chartjunk distracts from comparisons the data should tell'],
    ['Domain-Driven Design', 'Eric Evans connects ubiquitous language directly to bounded contexts and aggregate invariants', 'keeping domain rules isolated from storage details pays off over time'],
    ['Crafting Interpreters', 'Robert Nystrom walks through scanning, parsing, bytecode VMs, and garbage collection end to end', 'clear diagnostics matter as much as execution speed'],
    ['Clean Architecture', 'dependencies should point inward toward stable domain policies, never toward frameworks or databases', 'thin adapters make swapping storage or UI feasible'],
    ['The Making of Prince of Persia', 'Jordan Mechner journals rotoscoped animation, tight memory budgets, and persistent iteration', 'shipping requires cutting scope ruthlessly while guarding core feel'],
    ['An Elegant Puzzle', 'Will Larson shares practical models for team sizing, migrations, technical debt, and strategy docs', 'good strategy names explicit trade-offs rather than vague wishes'],
    ['Systems Performance', 'Brendan Gregg teaches methodical USE and RED checklists plus flame graphs before tuning', 'measure the actual bottleneck instead of guessing'],
    ['Bird by Bird', 'Anne Lamott argues shitty first drafts break perfectionism and make revision possible', 'short daily assignments beat waiting for inspiration'],
  ];
  enBooks.forEach(([title, p1, p2], i) => {
    const n = String(i + 7).padStart(2, '0');
    add(`b-en-${n}`, `Book notes: ${title}`, `Reading notes on ${title}: ${p1}.`, `Key quote and reflection: ${p2}.`);
  });

  // 19 more ZH Books (total 25)
  const zhBooks: Array<[string, string, string]> = [
    ['软件设计哲学', '奥斯特豪特提倡深模块设计：对外接口简洁，内部封装复杂逻辑', '避免过度拆分导致大量透传函数增加阅读负担'],
    ['重构', '马丁·福勒强调在自动化测试保护下以小步保持行为不变地改进结构', '清理代码与新增功能尽量分次提交，方便定位问题'],
    ['架构整洁之道', '核心业务规则应位于依赖关系内层，不直接绑定框架或数据库实现', '通过清晰边界让存储和界面都可以独立测试'],
    ['发布！', '梳理了超时控制、熔断器、舱壁隔离和背压等稳定性模式', '无界队列往往把局部抖动放大为雪崩故障'],
    ['数据库系统内幕', '详解页式存储、预写日志、索引压缩与分布式共识算法', '理解磁盘读写模型有助于设计高效的查询路径'],
    ['人类简史', '尤瓦尔·赫拉利以虚构故事和大规模协作为线索串联人类社会演变', '共同想象支撑了货币、法律和跨地域合作'],
    ['枪炮、病菌与钢铁', '贾雷德·戴蒙德从地理轴线、可驯化物种与气候解释大陆发展差异', '宏观环境约束深刻影响技术传播速度'],
    ['万历十五年', '黄仁宇以大历史观剖析明代制度僵化与礼法替代数目字管理的困境', '单个官员的勤勉难以扭转结构性惯性'],
    ['乡土中国', '费孝通提出差序格局与熟人社会概念，区分礼治秩序与契约法治', '理解基层关系网络对观察社区协作很有启发'],
    ['建筑模式语言', '亚历山大把城镇、建筑与房间归纳为相互关联的二百五十三条模式', '好的空间在多重力之间达成自然平衡'],
    ['微习惯', '斯蒂芬·盖斯主张把每日目标缩小到毫无心理阻力，用连续性替代意志力爆发', '完成最低门槛后往往自然延续更久'],
    ['深度工作', '卡尔·纽波特区分浅层事务与无干扰专注时段，建议批量处理消息通知', '高价值产出依赖持续不受打断的思考窗口'],
    ['精益创业', '以最小可行产品快速验证核心假设，用真实反馈代替闭门猜想', '区分虚荣指标与可执行指标避免自我欺骗'],
    ['写给大家看的设计书', '罗宾·威廉姆斯总结亲密、对齐、重复与对比四项排版基本原则', '仅靠合理分组和留白就能让页面信息一目了然'],
    ['原则', '瑞·达利欧强调把踩过的坑沉淀为可复用检查清单，通过极度透明复盘决策', '把问题和改进写成制度，避免团队重复犯错'],
    ['程序员修炼之道', '提倡正交性、曳光弹开发与小步可逆实验，及时修复破窗', '工具熟练度与自动化脚本能持续放大个人效率'],
    ['黑客与画家', '保罗·格雷厄姆讨论软件创作与绘画的共通之处：在草图迭代中逼近好方案', '过早定型不如先做出能跑的原型边看边改'],
    ['置身事内', '兰小欢以平实语言梳理地方财政、土地金融与产业政策之间的联动逻辑', '看懂激励机制才能理解现实制度如何运转'],
    ['追风筝的人', '卡勒德·胡赛尼通过跨越数十年的友谊讲述愧疚、背叛与自我救赎', '童年一次沉默的退缩需要用漫长人生去弥补'],
  ];
  zhBooks.forEach(([title, p1, p2], i) => {
    const n = String(i + 7).padStart(2, '0');
    add(`b-zh-${n}`, `读书笔记：《${title}》`, `读书摘录：${p1}。`, `思考笔记：${p2}。`);
  });

  return out;
}

export const CORPUS_NOTES: CorpusNote[] = [...FEATURED_NOTES, ...buildExtraNotes()];

// ---- 3. 40 Explicit Relations (20 EN, 20 ZH), each non-bare (titled and/or own body / 3+ roles) ----

export const CORPUS_RELATIONS: CorpusRelation[] = [
  // EN Relations (20)
  {
    id: 'rel-en-01',
    title: 'Why WAL mode won over BoltDB for concurrent readers',
    roles: [
      { targetId: 'd-en-01', roleName: 'decision' },
      { targetId: 'g-en-05', roleName: 'risk' },
      { targetId: 'b-en-01', roleName: 'reference' },
    ],
    blocks: [p('re01a', 'Summary relation linking the SQLite WAL decision to lock contention findings and storage engine theory.')],
  },
  {
    id: 'rel-en-02',
    title: 'Backup before migration policy and safety checks',
    roles: [
      { targetId: 'd-en-06', roleName: 'decision' },
      { targetId: 'm-en-02', roleName: 'incident' },
      { targetId: 'p-en-06', roleName: 'application' },
    ],
    blocks: [p('re02a', 'Mandates atomic VACUUM INTO snapshots before schema upgrades and aborts on backup failure.')],
  },
  {
    id: 'rel-en-03',
    title: 'UTC timestamps prevent DST duplicate billing',
    roles: [
      { targetId: 'g-en-01', roleName: 'bug' },
      { targetId: 'd-en-07', roleName: 'decision' },
      { targetId: 'p-en-05', roleName: 'project' },
    ],
    blocks: [p('re03a', 'Connects the spring-forward double-invoice incident with the UTC epoch milliseconds standard.')],
  },
  {
    id: 'rel-en-04',
    title: 'Offline sync conflict handling across tabs and mobile',
    roles: [
      { targetId: 'p-en-03', roleName: 'project' },
      { targetId: 'g-en-04', roleName: 'bug' },
    ],
    blocks: [p('re04a', 'Both desktop multi-tab saves and mobile offline journals rely on versioned conflict copies instead of silent overwrite.')],
  },
  {
    id: 'rel-en-05',
    title: 'Rate limiting and retry coordination for Harbor API',
    roles: [
      { targetId: 'p-en-01', roleName: 'server' },
      { targetId: 'p-en-02', roleName: 'client' },
      { targetId: 'p-en-09', roleName: 'migration' },
    ],
    blocks: [p('re05a', 'Aligns tenant token buckets on Harbor v2 with client exponential backoff on 429 responses.')],
  },
  {
    id: 'rel-en-06',
    title: 'Cache stampede mitigation with early refresh',
    roles: [
      { targetId: 'p-en-04', roleName: 'project' },
      { targetId: 'm-en-02', roleName: 'lesson' },
    ],
    blocks: [p('re06a', 'Probabilistic early refresh keeps hot catalog keys warm before TTL expiry under burst traffic.')],
  },
  {
    id: 'rel-en-07',
    title: 'Postgres audit table index maintenance plan',
    roles: [
      { targetId: 'm-en-01', roleName: 'action' },
      { targetId: 'g-en-07', roleName: 'bug' },
    ],
    blocks: [p('re07a', 'Links Devon weekly sync benchmark action to the 18 GB B-tree bloat remediation.')],
  },
  {
    id: 'rel-en-08',
    title: 'Webhook signing and secret rotation workflow',
    roles: [
      { targetId: 'p-en-07', roleName: 'spec' },
      { targetId: 'm-en-04', roleName: 'review' },
      { targetId: 'd-en-02', roleName: 'crypto' },
    ],
    blocks: [p('re08a', 'Pairs HMAC-SHA256 outbound delivery headers with staging secret rotation and push scanning.')],
  },
  {
    id: 'rel-en-09',
    title: 'Sourdough and focaccia cold fermentation comparison',
    roles: [
      { targetId: 'r-en-01', roleName: 'bread' },
      { targetId: 'r-en-04', roleName: 'flatbread' },
    ],
    blocks: [p('re09a', 'Both high-hydration doughs benefit from overnight refrigerator fermentation to develop complex wheat flavor.')],
  },
  {
    id: 'rel-en-10',
    title: 'Pattern language principles in software architecture',
    roles: [
      { targetId: 'b-en-04', roleName: 'source' },
      { targetId: 'b-en-05', roleName: 'companion' },
      { targetId: 'd-en-04', roleName: 'application' },
    ],
    blocks: [p('re10a', 'Gradual local adaptation mirrors keeping a clean modular monolith instead of premature distributed services.')],
  },
  {
    id: 'rel-en-11',
    title: 'Session revocation trade-offs vs stateless JWT',
    roles: [
      { targetId: 'd-en-03', roleName: 'decision' },
      { targetId: 'm-en-04', roleName: 'audit' },
    ],
    blocks: [p('re11a', 'Opaque server-side sessions trade one indexed lookup for instant logout across compromised devices.')],
  },
  {
    id: 'rel-en-12',
    title: 'Canary rollout guardrails for desktop releases',
    roles: [
      { targetId: 'p-en-08', roleName: 'project' },
      { targetId: 'd-en-05', roleName: 'ci' },
    ],
    blocks: [p('re12a', 'Halt five-percent canary rings automatically if crash-free sessions fall under 99.5 percent.')],
  },
  {
    id: 'rel-en-13',
    title: 'Block-level citations for legal and academic readers',
    roles: [
      { targetId: 'm-en-05', roleName: 'request' },
      { targetId: 'g-en-06', roleName: 'edge-case' },
    ],
    blocks: [p('re13a', 'Exact paragraph links must survive pagination without corrupting Unicode characters.')],
  },
  {
    id: 'rel-en-14',
    title: 'Keyboard navigation consistency across pickers and canvas',
    roles: [
      { targetId: 'm-en-03', roleName: 'design' },
      { targetId: 'm-en-07', roleName: 'task' },
    ],
    blocks: [p('re14a', 'Escape always closes menus or clears multi-select and returns focus predictably.')],
  },
  {
    id: 'rel-en-15',
    title: 'Trash retention and safe permanent deletion',
    roles: [
      { targetId: 'd-en-09', roleName: 'policy' },
      { targetId: 'g-en-12', roleName: 'bug' },
    ],
    blocks: [p('re15a', 'Soft-deleted items stay recoverable for 30 days while purge clears undo history references.')],
  },
  {
    id: 'rel-en-16',
    title: 'Coffee extraction methods: grind size and brew temperature',
    roles: [
      { targetId: 'r-en-02', roleName: 'hot' },
      { targetId: 'r-en-21', roleName: 'cold' },
    ],
    blocks: [p('re16a', 'Compares fine espresso, coarse French press, and 16-hour cold brew concentrate ratios.')],
  },
  {
    id: 'rel-en-17',
    title: 'Cognitive bias checklists in engineering reviews',
    roles: [
      { targetId: 'b-en-02', roleName: 'book' },
      { targetId: 'm-en-06', roleName: 'retro' },
    ],
    blocks: [p('re17a', 'Applies Kahneman base-rate checks during sprint retros and incident postmortems.')],
  },
  {
    id: 'rel-en-18',
    title: 'Typography and dark mode readability standards',
    roles: [
      { targetId: 'b-en-03', roleName: 'guide' },
      { targetId: 'p-en-18', roleName: 'project' },
    ],
    blocks: [p('re18a', 'Line length 45-75 chars paired with audited dark-mode contrast tokens.')],
  },
  {
    id: 'rel-en-19',
    title: 'Typed REST endpoints and OpenAPI governance',
    roles: [
      { targetId: 'd-en-08', roleName: 'decision' },
      { targetId: 'd-en-10', roleName: 'types' },
    ],
    blocks: [p('re19a', 'Strict TypeScript contracts generated directly from OpenAPI route specs.')],
  },
  {
    id: 'rel-en-20',
    roles: [
      { targetId: 'p-en-10', roleName: 'collector' },
      { targetId: 'g-en-02', roleName: 'symptom' },
      { targetId: 'g-en-05', roleName: 'lock' },
    ],
    blocks: [p('re20a', 'Untitled three-way telemetry relation: slow query sampling above 250 ms helps pinpoint socket leaks and SQLite busy waits.')],
  },

  // ZH Relations (20)
  {
    id: 'rel-zh-01',
    title: '星桥灰度发布与自动回滚演练闭环',
    roles: [
      { targetId: 'p-zh-05', roleName: '方案' },
      { targetId: 'm-zh-01', roleName: '会议' },
    ],
    blocks: [p('rzl01a', '将星桥灰度平台的百分之一错误率熔断规则与小林负责的周四回滚演练关联起来。')],
  },
  {
    id: 'rel-zh-02',
    title: '大促缓存雪崩防护与互斥锁回源',
    roles: [
      { targetId: 'p-zh-04', roleName: '项目' },
      { targetId: 'd-zh-05', roleName: '超时策略' },
    ],
    blocks: [p('rzl02a', '结合 Redis 过期时间打散、互斥锁回源与三秒 gRPC 超时，避免热点失效引发级联雪崩。')],
  },
  {
    id: 'rel-zh-03',
    title: '数据库迁移前的冷备校验与增量归档',
    roles: [
      { targetId: 'm-zh-02', roleName: '演练' },
      { targetId: 'd-zh-01', roleName: '备份策略' },
      { targetId: 'p-zh-03', roleName: '分表项目' },
    ],
    blocks: [p('rzl03a', '规定任何表结构升级与分表切换前都必须通过 WAL 增量归档与冷备完整性检查。')],
  },
  {
    id: 'rel-zh-04',
    title: '放弃微服务拆分与模块化边界评审',
    roles: [
      { targetId: 'd-zh-02', roleName: '决定' },
      { targetId: 'd-en-04', roleName: '对照' },
    ],
    blocks: [p('rzl04a', '中英文两份架构评审一致同意保持单体模块化，直到日活和团队规模真正需要拆分。')],
  },
  {
    id: 'rel-zh-05',
    title: 'OAuth 刷新令牌重放吊销机制',
    roles: [
      { targetId: 'd-zh-03', roleName: '决定' },
      { targetId: 'm-zh-06', roleName: '审计' },
    ],
    blocks: [p('rzl05a', '双令牌轮换配合重放检测，一旦旧刷新令牌再次出现即吊销整个令牌家族。')],
  },
  {
    id: 'rel-zh-06',
    title: 'ACME 证书自动续期与值班告警联动',
    roles: [
      { targetId: 'd-zh-06', roleName: '决定' },
      { targetId: 'p-zh-13', roleName: '看板' },
    ],
    blocks: [p('rzl06a', '到期前三十天自动续期，若剩余十四天仍未更新则在白鹭监控看板触发值班告警。')],
  },
  {
    id: 'rel-zh-07',
    title: '青松冷归档与三十天日志保留策略',
    roles: [
      { targetId: 'p-zh-02', roleName: '项目' },
      { targetId: 'd-zh-07', roleName: '决定' },
    ],
    blocks: [p('rzl07a', '热集群只存三十天日志，更早数据压缩为 Parquet 落入冷存储，大幅降低磁盘开销。')],
  },
  {
    id: 'rel-zh-08',
    title: '云雀前端重构与设计令牌暗色适配',
    roles: [
      { targetId: 'p-zh-01', roleName: '重构' },
      { targetId: 'm-zh-05', roleName: '走查' },
    ],
    blocks: [p('rzl08a', '懒加载拆分的同时统一暗色主题令牌，确保对比度达标且切换无闪烁。')],
  },
  {
    id: 'rel-zh-09',
    title: '移动端弱网断点续传与冲突保护',
    roles: [
      { targetId: 'm-zh-04', roleName: '讨论' },
      { targetId: 'p-zh-21', roleName: '同步' },
    ],
    blocks: [p('rzl09a', '通勤断网场景下分片续传与冲突副本提示并行，确保输入零丢失。')],
  },
  {
    id: 'rel-zh-10',
    title: '搜索相关性评估与双字切分方案',
    roles: [
      { targetId: 'm-zh-03', roleName: '评审' },
      { targetId: 'p-zh-09', roleName: '项目' },
      { targetId: 'd-zh-17', roleName: '索引' },
    ],
    blocks: [p('rzl10a', '围绕五十道测试题对比标题加权、稀有词权重与中文双字切分的命中表现。')],
  },
  {
    id: 'rel-zh-11',
    title: '并发加锁顺序规范消除死锁',
    roles: [
      { targetId: 'g-zh-02', roleName: '故障' },
      { targetId: 'd-zh-05', roleName: '超时' },
    ],
    blocks: [p('rzl11a', '统一先锁账户再锁库存，结合接口超时上限杜绝跨表死锁拖垮连接池。')],
  },
  {
    id: 'rel-zh-12',
    title: '导出文件名清洗与跨平台路径安全',
    roles: [
      { targetId: 'g-zh-01', roleName: '缺陷' },
      { targetId: 'd-zh-08', roleName: '导出规范' },
    ],
    blocks: [p('rzl12a', 'Markdown 导出既要保留被引用块锚点，也要在 Windows 清洗非法路径符号。')],
  },
  {
    id: 'rel-zh-13',
    title: '深层嵌套防护与正则线性化加固',
    roles: [
      { targetId: 'g-zh-03', roleName: '栈溢出' },
      { targetId: 'g-zh-06', roleName: '回溯卡死' },
    ],
    blocks: [p('rzl13a', '两起极端输入故障分别通过栈深度隔离与线性扫描根治，保证恶劣文档不冻结进程。')],
  },
  {
    id: 'rel-zh-14',
    title: '高校课题组需求与卡片盒写作法呼应',
    roles: [
      { targetId: 'm-zh-07', roleName: '访谈' },
      { targetId: 'b-zh-02', roleName: '理论' },
    ],
    blocks: [p('rzl14a', '科研文献摘录与卢曼卡片笔记法同样依赖细粒度块级引用和自由关联。')],
  },
  {
    id: 'rel-zh-15',
    title: '设计心理学原则指导界面反馈与防错',
    roles: [
      { targetId: 'b-zh-01', roleName: '原著' },
      { targetId: 'g-zh-05', roleName: '案例' },
    ],
    blocks: [p('rzl15a', '诺曼的约束与可见反馈原则解释了为何输入焦点在搜索框时绝不应误触画布删除。')],
  },
  {
    id: 'rel-zh-16',
    title: '事前验尸法在季度排期与系统思考中的应用',
    roles: [
      { targetId: 'b-zh-04', roleName: '摘录' },
      { targetId: 'b-zh-03', roleName: '系统论' },
      { targetId: 'm-zh-08', roleName: '排期' },
    ],
    blocks: [p('rzl16a', '结合系统延迟振荡与事前验尸清单，在排期评审中提前识别性能与交付盲区。')],
  },
  {
    id: 'rel-zh-17',
    title: '川菜麻辣火候与家庭酸种烘焙笔记对照',
    roles: [
      { targetId: 'r-zh-01', roleName: '川菜' },
      { targetId: 'r-zh-05', roleName: '烘焙' },
    ],
    blocks: [p('rzl17a', '中餐重火候勾芡、烘焙重水合与低温发酵，两者都离不开对时间与温度的精确记录。')],
  },
  {
    id: 'rel-zh-18',
    title: '手冲咖啡与冷萃抹茶饮品萃取记录',
    roles: [
      { targetId: 'r-zh-02', roleName: '咖啡' },
      { targetId: 'r-zh-06', roleName: '抹茶' },
    ],
    blocks: [p('rzl18a', '记录水温、粉水比与搅拌手法，方便日常快速复刻稳定风味。')],
  },
  {
    id: 'rel-zh-19',
    title: '严格 TypeScript 规范与镜像瘦身实践',
    roles: [
      { targetId: 'd-zh-09', roleName: '规范' },
      { targetId: 'p-zh-08', roleName: '构建' },
    ],
    blocks: [p('rzl19a', '源码可直接剥离类型运行，搭配多阶段 Docker 构建把部署镜像压至 42 MB。')],
  },
  {
    id: 'rel-zh-20',
    roles: [
      { targetId: 'g-zh-04', roleName: '时区缺陷' },
      { targetId: 'g-en-01', roleName: '夏令时缺陷' },
      { targetId: 'd-en-07', roleName: '统一规范' },
    ],
    blocks: [p('rzl20a', '无标题三方关系：跨时区日报漏算与夏令时重复计费均源于本地时钟截断，改用 UTC 毫秒区间后彻底消除。')],
  },
];

// ---- 4. 50 Agent Questions: 25 Dev (used while working), 25 Holdout (untouched until the end) ----
// Half English (25), half Chinese or mixed (25). Includes questions with words absent from the
// target note, queries with high-frequency words occurring in 50+ notes, phrase lookups, and
// both note and relation targets.

export const DEV_QUESTIONS: CorpusQuestion[] = [
  // 12 English dev questions
  { query: 'Harbor API rate limiting token bucket burst', target: 'p-en-01', lang: 'en' },
  { query: 'project mobile offline sync journal delta chunks', target: 'p-en-03', lang: 'en' },
  { query: 'decision why SQLite WAL instead of BoltDB', target: 'd-en-01', lang: 'en' },
  { query: 'how long do session cookies stay valid before absolute expiry', target: 'd-en-03', lang: 'en' },
  { query: 'meeting who owns Frankfurt DNS cutover runbook', target: 'm-en-01', lang: 'en' },
  { query: 'bug why did invoices charge twice during daylight saving', target: 'g-en-01', lang: 'en' },
  { query: 'memory leak WebSocket reconnect listener', target: 'g-en-02', lang: 'en' },
  { query: 'sourdough bread recipe hydration coil folds dutch oven', target: 'r-en-01', lang: 'en' },
  { query: 'French press coffee grind coarseness temperature', target: 'r-en-02', lang: 'en' },
  { query: 'book notes light on two sides of every room', target: 'b-en-04', lang: 'en' },
  { query: 'why backup before every schema migration VACUUM INTO', target: 'rel-en-02', lang: 'en' },
  { query: 'telemetry slow query sampling 250 ms socket leaks', target: 'rel-en-20', lang: 'en' },

  // 13 Chinese / mixed dev questions
  { query: '云雀前端重构 首屏体积 暗色闪烁', target: 'p-zh-01', lang: 'zh' },
  { query: 'Redis 缓存雪崩 互斥锁 预热', target: 'p-zh-04', lang: 'mixed' },
  { query: 'Docker 镜像体积 42 MB 多阶段构建', target: 'p-zh-08', lang: 'mixed' },
  { query: '决定 为什么放弃微服务拆分 单体模块', target: 'd-zh-02', lang: 'zh' },
  { query: '移动端 OAuth 刷新令牌 重放吊销', target: 'd-zh-03', lang: 'mixed' },
  { query: 'gRPC 超时 三秒 幂等重试', target: 'd-zh-05', lang: 'mixed' },
  { query: '会议记录 谁负责灰度发布 回滚演练', target: 'm-zh-01', lang: 'zh' },
  { query: '问题 并发事务 账户表 库存表 死锁', target: 'g-zh-02', lang: 'zh' },
  { query: '问题 正则回溯 二十万空格 卡死', target: 'g-zh-06', lang: 'zh' },
  { query: '麻婆豆腐 食谱 花椒面 勾芡', target: 'r-zh-01', lang: 'zh' },
  { query: '手冲咖啡 水温 粉水比 耶加雪菲', target: 'r-zh-02', lang: 'zh' },
  { query: '读书笔记 示能 意符 诺曼 坏设计', target: 'b-zh-01', lang: 'zh' },
  { query: '冷归档 Parquet 三十天 日志保留', target: 'rel-zh-07', lang: 'mixed' },
];

export const HOLDOUT_QUESTIONS: CorpusQuestion[] = [
  // 13 English holdout questions
  { query: 'project plan signed outbound webhooks HMAC failing 48 hours', target: 'p-en-07', lang: 'en' },
  { query: 'desktop canary rollout halt crash-free threshold', target: 'p-en-08', lang: 'en' },
  { query: 'decision plugin signing keys Ed25519 vs RSA', target: 'd-en-02', lang: 'en' },
  { query: 'CI ARM64 runners reduce monthly spend', target: 'd-en-05', lang: 'en' },
  { query: 'meeting checkout payment queue locked unindexed foreign key', target: 'm-en-02', lang: 'en' },
  { query: 'meeting legal workflow paragraph citations courtroom tablets', target: 'm-en-05', lang: 'en' },
  { query: 'bug Chinese Pinyin full-width brackets link menu', target: 'g-en-03', lang: 'en' },
  { query: 'bug Postgres B-tree index bloat 18 GB autovacuum', target: 'g-en-07', lang: 'en' },
  { query: 'Meyer lemon curd tart recipe 82 C shortcrust', target: 'r-en-03', lang: 'en' },
  { query: 'shoyu ramen broth recipe kombu shiitake tare', target: 'r-en-05', lang: 'en' },
  { query: 'book notes typographic style 45 to 75 characters per line', target: 'b-en-03', lang: 'en' },
  { query: 'book notes hippocampus deep slow-wave sleep warm bedroom', target: 'b-en-06', lang: 'en' },
  { query: 'opaque session logout vs stateless JWT trade-offs', target: 'rel-en-11', lang: 'en' },

  // 12 Chinese / mixed holdout questions
  { query: '青松日志归档 Parquet 审计查询 三年', target: 'p-zh-02', lang: 'mixed' },
  { query: '远航订单 分表 十六张 对账脚本', target: 'p-zh-03', lang: 'zh' },
  { query: '山海跨境结算 汇率锁定 十五分钟', target: 'p-zh-07', lang: 'zh' },
  { query: '决定 增量备份 WAL 每小时 全量快照', target: 'd-zh-01', lang: 'mixed' },
  { query: 'TLS 证书 ACME 自动续期 三十天 告警', target: 'd-zh-06', lang: 'mixed' },
  { query: 'TypeScript 严格模式 erasableSyntaxOnly 联合类型', target: 'd-zh-09', lang: 'mixed' },
  { query: '会议记录 课题组 文献摘录 离线导出', target: 'm-zh-07', lang: 'zh' },
  { query: '问题 Windows 导出文件名 问号冒号 非法路径', target: 'g-zh-01', lang: 'mixed' },
  { query: '清蒸鲈鱼 食谱 大火蒸几分钟 虚蒸', target: 'r-zh-04', lang: 'zh' },
  { query: '读书笔记 卢曼 卡片盒 永久笔记', target: 'b-zh-02', lang: 'zh' },
  { query: '读书笔记 系统之美 反馈回路 延迟振荡', target: 'b-zh-03', lang: 'zh' },
  { query: '事前验尸法 排期评审 识别交付盲区', target: 'rel-zh-16', lang: 'zh' },
];

export const ALL_QUESTIONS: CorpusQuestion[] = [...DEV_QUESTIONS, ...HOLDOUT_QUESTIONS];

/** Populate a store with all 300 notes, 40 explicit relations, and a few bare inline links. */
export async function seedCorpus(store: IGraphStore): Promise<void> {
  const base = 1_760_000_000_000;
  const entities = CORPUS_NOTES.map((note, i) => ({
    id: note.id,
    kind: 'note' as const,
    ...(note.title !== undefined ? { title: note.title } : {}),
    content: docOf(...note.blocks),
    props: {},
    createdAt: base + i * 60_000,
    updatedAt: base + i * 60_000,
  }));
  const relations = CORPUS_RELATIONS.map((rel, i) => ({
    id: rel.id,
    kind: 'relation' as const,
    ...(rel.title !== undefined ? { title: rel.title } : {}),
    content: rel.blocks?.length ? docOf(...rel.blocks) : '',
    props: {},
    createdAt: base + (CORPUS_NOTES.length + i) * 60_000,
    updatedAt: base + (CORPUS_NOTES.length + i) * 60_000,
  }));
  const roles = CORPUS_RELATIONS.flatMap((rel) =>
    rel.roles.map((role, sortOrder) => ({
      id: `${rel.id}-r${sortOrder}`,
      relationId: rel.id,
      targetId: role.targetId,
      targetBlockId: null,
      roleName: role.roleName,
      sortOrder,
    })),
  );
  await store.importEntities({ entities: [...entities, ...relations], roles, folders: [] });
  // Add a few bare inline links (which must stay out of search_graph like the app's All tab).
  const linked = await store.getEntity('p-en-01');
  if (linked) {
    const parsed = JSON.parse(linked.content) as { content: JSONNode[] };
    parsed.content.push(p('p01link', 'Related: ', chipNode('', 'p-en-02'), ' and ', chipNode('', 'd-en-01')));
    await store.saveContent('p-en-01', JSON.stringify(parsed));
  }
}
