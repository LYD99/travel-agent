# Travel Agent 一体式 TypeScript 后端技术方案

## 1. 结论

本项目建议采用轻量化一体式方案：
- `Next.js 16 App Router` 作为全栈框架
- `TypeScript` 统一前后端语言
- `Node.js runtime` 承载 API、Agent 编排、SSE
- `SQLite` 作为本地主数据存储
- `本地文件` 保存方案快照、Provider 缓存、日志与导出数据
- `LangGraph JS` 负责 Agent 工作流编排

该方案适合当前阶段：
- 部署简单
- 无需额外数据库中间件
- 本地开发和单机部署成本低
- 满足 MVP 所需的会话、行程、版本、实时状态缓存能力
- 满足 Agent 对话消息流持久化、会话持久化、流式展示与消息顺序一致性要求

## 2. 一体式架构定义

这里的“一体式”指：
- 一个代码仓库
- 一个 Next.js 应用
- 一个 Node.js 运行时
- 一套 TypeScript 类型系统
- 一个本地 SQLite 文件库
- 一组本地数据目录

本期不引入：
- PostgreSQL / PostGIS
- Redis
- 独立 Worker 服务
- 独立 Python 后端

## 3. 总体架构

```plantuml
@startuml
left to right direction

actor User
rectangle "Next.js App" {
  component "Pages / App Router" as UI
  component "Route Handlers" as API
  component "Server Actions" as SA
  component "LangGraph JS Agent" as AG
  component "Realtime Aggregator" as RA
  component "Local Task Runner" as TASK
}

database "SQLite" as DB
folder "Local Files\nsnapshots/cache/logs" as FS
cloud "Weather Provider" as WP
cloud "Traffic Provider" as TP
cloud "POI/Business Provider" as PP
cloud "Price Provider" as PR

User --> UI
UI --> API
UI --> SA
API --> AG
SA --> AG
AG --> RA
AG --> DB
AG --> FS
TASK --> DB
TASK --> FS
RA --> WP
RA --> TP
RA --> PP
RA --> PR
RA --> FS
@enduml
```

## 4. 技术栈

### 4.1 应用框架
- `Next.js 16 App Router`
- `React 19`
- `TypeScript`

后端接口形态：
- `Route Handlers`
  用于 `/api/*` JSON 接口与 SSE
- `Server Actions`
  用于轻量写操作

### 4.2 Agent 编排
- `LangGraph JS`
- `LangChain Core JS`

职责：
- 需求解析
- 实时数据工具调用
- 路线规划与局部重规划
- 预算估算
- 结构化结果输出

### 4.3 数据层
- `SQLite`
- `Drizzle ORM`
- `better-sqlite3`
- `Drizzle Kit`

为什么这样选：
- SQLite 足够支撑本地单机 MVP
- `better-sqlite3` 在 Node 本地场景稳定且简单
- `Drizzle` 适合 TS 单体项目，schema 清晰，迁移轻量

### 4.4 本地文件存储

建议目录：

```text
data/
  app.db
  plans/
    {planId}/
      version-1.json
      version-2.json
  sessions/
    {sessionId}.jsonl
  provider-cache/
    weather/
    traffic/
    business/
    pricing/
  exports/
  logs/
```

本地文件职责：
- 保存完整方案版本快照
- 保存会话消息流 JSONL
- 保存外部 Provider 原始响应缓存
- 保存导出文件
- 保存审计日志和调试日志

### 4.5 轻量异步能力
- 不引入 Redis / BullMQ
- 使用应用内 `Local Task Runner`
- 必要时用 `setImmediate`、`Promise queue`、`node-cron`

适用场景：
- 异步刷新价格和营业状态
- 写入文件快照
- 计算版本 diff
- 生成导出文件

### 4.6 观测
- `Sentry`
- 本地结构化日志文件
- 可选 `Langfuse`

### 4.7 对话消息流存储策略
- `SQLite` 只保存会话元数据、会话状态、已确认上下文、最新游标
- `JSONL` 作为消息流正文唯一持久化载体
- `JSONL` 只保存“成段消息”，不保存每个 text delta
- 支持 `user`、`assistant_text_segment`、`assistant_tool_call_segment`、`tool_result_segment`、`system_event`

这样设计的原因：
- 流式展示和持久化解耦，避免 JSONL 因高频 delta 过快膨胀
- 消息回放和调试简单
- 不需要为每个 token/chunk 做长期持久化
- 与参考仓库 `mentor-agent` 中“会话元数据入库、消息流正文入 JSONL”的思路一致

## 5. 模块边界

```plantuml
@startuml
package "Next.js App" {
  [Web UI]
  [Route Handlers]
  [Server Actions]
  [Agent Graph]
  [Conversation Service]
  [Stream State Manager]
  [Realtime Aggregator]
  [Rule Engine]
  [Data Access Layer]
  [Local Task Runner]
}

database "SQLite" as DB
folder "Local Files" as FS

[Web UI] --> [Route Handlers]
[Web UI] --> [Server Actions]
[Route Handlers] --> [Agent Graph]
[Route Handlers] --> [Conversation Service]
[Server Actions] --> [Agent Graph]
[Agent Graph] --> [Conversation Service]
[Agent Graph] --> [Stream State Manager]
[Agent Graph] --> [Realtime Aggregator]
[Agent Graph] --> [Rule Engine]
[Agent Graph] --> [Data Access Layer]
[Conversation Service] --> [Data Access Layer]
[Stream State Manager] --> [Data Access Layer]
[Data Access Layer] --> DB
[Data Access Layer] --> FS
[Local Task Runner] --> DB
[Local Task Runner] --> FS
@enduml
```

建议代码目录：

```text
src/
  app/
    api/
    trip/
  server/
    agent/
    adapters/
    db/
    services/
    tasks/
    rules/
    schemas/
data/
```

## 6. 核心服务设计

### 6.1 Route Handlers
职责：
- 对外 HTTP API
- SSE 流式进度
- 参数校验、错误码封装

接口建议：
- `POST /api/sessions`
- `POST /api/plans/generate`
- `POST /api/plans/[planId]/chat-update`
- `POST /api/plans/[planId]/reorder`
- `POST /api/plans/[planId]/replace-item`
- `GET /api/plans/[planId]`
- `GET /api/plans/[planId]/versions`
- `GET /api/plans/[planId]/stream`

### 6.2 Agent Graph
职责：
- 解析需求
- 调用实时数据工具
- 召回 POI/酒店/餐饮候选
- 规划路线与预算
- 生成结构化 plan DTO

### 6.3 Realtime Aggregator
职责：
- 统一访问天气、交通、价格、营业状态 Provider
- 归一化返回结果
- 读取/写入本地文件缓存
- 执行基础 TTL 失效策略

### 6.4 Conversation Service
职责：
- 创建与恢复对话会话
- 管理用户消息、assistant 消息、工具调用消息、工具结果消息
- 维护会话标题、消息数、最后活跃时间、当前规划上下文
- 提供历史回放和断点续传能力

核心策略：
- `conversation_session` 元数据存 SQLite
- 会话消息流落 `data/sessions/{sessionId}.jsonl`
- 仅当形成完整语义段时才写入 JSONL 并更新 `message_count`
- 用户消息天然是完整段，立即写入
- assistant 文本在遇到 `tool_call`、`finish`、`abort`、`error` 时封段写入
- `tool_call` 作为独立段写入
- `tool_result` 以 `role=tool` 的独立段写入

### 6.5 Stream State Manager
职责：
- 管理单轮回答的流式状态
- 为当前 assistant 回复分配 `turn_id`
- 为每个持久化消息段分配 `seq`
- 为每个实时 SSE 事件分配临时 `chunk_index`
- 处理中断、重试、续写、完成态回收
- 在内存中维护 `text_buffer`、`pending_tool_call`、`current_turn_status`

状态机建议：
- `pending`
- `streaming`
- `tool_calling`
- `tool_running`
- `completed`
- `aborted`
- `error`

### 6.6 Data Access Layer
职责：
- 封装 Drizzle 查询
- 维护会话、计划、版本、日程、预算
- 将完整版本快照写入本地文件

### 6.7 Local Task Runner
职责：
- 在请求返回后执行非阻塞任务
- 如写文件、补抓实时状态、生成导出文件

## 7. Agent 工作流

```plantuml
@startuml
start
:输入用户需求;
:结构化需求;
if (关键信息完整?) then (否)
  :补问或默认补全;
endif
:目的地确认/推荐;
:获取实时交通/天气/价格/营业状态;
:召回 POI/酒店/餐饮;
:路线初排;
:预算估算;
:规则校验;
if (校验通过?) then (否)
  :重排路线;
endif
:持久化到 SQLite;
:写版本快照到本地文件;
:返回地图视图 DTO;
stop
@enduml
```

### 7.1 节点建议
- `parseRequirementNode`
- `fillMissingConstraintNode`
- `recommendDestinationNode`
- `fetchRealtimeContextNode`
- `assembleCandidatesNode`
- `planRouteNode`
- `estimateBudgetNode`
- `validateConstraintsNode`
- `persistPlanNode`
- `buildViewModelNode`

### 7.2 对话消息流工作流

```plantuml
@startuml
start
:接收用户消息;
:写入 user 事件到 JSONL;
:更新 conversation_session 元数据;
:创建 assistant turn;
:状态切为 streaming;
while (模型仍在输出?) is (yes)
  :接收 text delta / tool call / tool result;
  :推送 SSE 事件给前端;
  if (事件为 text delta?) then (yes)
    :追加到内存 text_buffer;
  else (no)
    if (text_buffer 非空?) then (yes)
      :将 assistant 文本段写入 JSONL;
    endif
    if (事件为 tool call?) then (yes)
      :将 assistant tool_call 段写入 JSONL;
    else (no)
      :将 tool result 段写入 JSONL;
    endif
  endif
endwhile (no)
:如 text_buffer 仍有残留，写入最终 assistant 文本段;
:写入 completed 或 error 事件;
:更新 turn 状态与会话 last_message_at;
stop
@enduml
```

## 8. ER 图

```plantuml
@startuml
entity user {
  *id : text <<PK>>
  --
  nickname : text
  created_at : text
}

entity trip_session {
  *id : text <<PK>>
  --
  user_id : text <<FK>>
  requirement_raw : text
  requirement_structured : text
  status : text
  created_at : text
}

entity trip_plan {
  *id : text <<PK>>
  --
  session_id : text <<FK>>
  destination_name : text
  current_version : int
  estimated_total_cost : real
  plan_status : text
  summary_json : text
}

entity plan_version {
  *id : text <<PK>>
  --
  trip_plan_id : text <<FK>>
  version_no : int
  trigger_type : text
  diff_summary_json : text
  snapshot_file_path : text
  created_at : text
}

entity conversation_session {
  *id : text <<PK>>
  --
  user_id : text <<FK>>
  trip_session_id : text <<FK>>
  title : text
  channel : text
  jsonl_path : text
  message_count : int
  last_message_at : text
  current_turn_id : text
  status : text
  session_context_json : text
  created_at : text
}

entity conversation_turn {
  *id : text <<PK>>
  --
  conversation_session_id : text <<FK>>
  turn_index : int
  user_message_seq : int
  assistant_start_seq : int
  assistant_end_seq : int
  stream_status : text
  created_at : text
  completed_at : text
}

entity trip_day {
  *id : text <<PK>>
  --
  trip_plan_id : text <<FK>>
  day_no : int
  travel_date : text
  estimated_day_cost : real
}

entity itinerary_item {
  *id : text <<PK>>
  --
  trip_day_id : text <<FK>>
  item_type : text
  sort_order : int
  start_time : text
  end_time : text
  place_entity_id : text <<FK>>
  constraints_json : text
}

entity route_segment {
  *id : text <<PK>>
  --
  trip_plan_id : text <<FK>>
  from_item_id : text
  to_item_id : text
  transport_mode : text
  duration_min : int
  distance_km : real
  route_polyline_json : text
}

entity budget_item {
  *id : text <<PK>>
  --
  trip_plan_id : text <<FK>>
  cost_type : text
  amount_low : real
  amount_high : real
  currency : text
}

entity place_entity {
  *id : text <<PK>>
  --
  entity_type : text
  provider_id : text
  name : text
  lng : real
  lat : real
  tags_json : text
  meta_json : text
}

entity realtime_status {
  *id : text <<PK>>
  --
  place_entity_id : text <<FK>>
  traffic_json : text
  weather_json : text
  business_status_json : text
  fetched_at : text
  expires_at : text
}

entity price_snapshot {
  *id : text <<PK>>
  --
  place_entity_id : text <<FK>>
  provider : text
  amount_low : real
  amount_high : real
  currency : text
  fetched_at : text
}

user ||--o{ trip_session
trip_session ||--o{ trip_plan
trip_session ||--o{ conversation_session
conversation_session ||--o{ conversation_turn
trip_plan ||--o{ plan_version
trip_plan ||--o{ trip_day
trip_day ||--o{ itinerary_item
trip_plan ||--o{ route_segment
trip_plan ||--o{ budget_item
itinerary_item }o--|| place_entity
place_entity ||--o{ realtime_status
place_entity ||--o{ price_snapshot
@enduml
```

说明：
- `conversation_session` 和 `conversation_turn` 保存在 SQLite
- 消息正文不单独建表，统一存储在 `JSONL` 文件中
- JSONL 每行建议包含：`id`、`session_id`、`turn_id`、`seq`、`role`、`segment_type`、`payload`、`stream_status`、`created_at`
- `chunk_index` 仅用于实时 SSE 事件，不进入长期 JSONL 持久化

## 9. 数据流转图

```plantuml
@startuml
actor User
participant "Next.js UI" as UI
participant "Route Handler" as API
participant "LangGraph Agent" as AG
participant "Realtime Aggregator" as RA
database "SQLite" as DB
collections "Local Files" as FS
participant "Provider APIs" as P

User -> UI : 输入需求 / 地图拖拽
UI -> API : HTTP 请求
API -> AG : 触发规划
AG -> RA : 请求实时数据
RA -> FS : 读取本地缓存
RA -> P : 请求外部 Provider
P --> RA : 返回结果
RA -> FS : 写入缓存文件
AG -> FS : 按语义分段写入会话 JSONL
AG -> DB : 保存结构化数据
AG -> FS : 保存版本快照
DB --> API : 返回计划数据
API --> UI : 输出 Plan DTO
@enduml
```

### 9.1 对话消息流数据流转

```plantuml
@startuml
actor User
participant "Chat UI" as UI
participant "Route Handler" as API
participant "Conversation Service" as CS
participant "Agent Graph" as AG
database "SQLite" as DB
collections "sessions/*.jsonl" as JSONL

User -> UI : 发送消息
UI -> API : POST /api/chat/sessions/{id}/messages
API -> CS : append user event
CS -> JSONL : append line
CS -> DB : update message_count / last_message_at
API -> AG : start assistant stream
AG -> CS : stream text delta / tool events
CS -> CS : buffer text until segment boundary
CS -> JSONL : append one line per completed segment
CS -> DB : update current_turn / stream_status
AG --> API : SSE events
API --> UI : render stream
@enduml
```

## 10. 链路时序图

### 10.1 首次生成方案

```plantuml
@startuml
actor User
participant "Page" as Page
participant "Route Handler" as API
participant "Agent Graph" as AG
participant "Realtime Aggregator" as RA
database "SQLite" as DB
collections "Local Files" as FS

User -> Page : 输入需求
Page -> API : POST /api/plans/generate
API -> AG : start graph
AG -> RA : 拉取天气/交通/价格/营业状态
RA --> AG : 归一化实时数据
AG -> AG : 生成行程/校验/预算
AG -> DB : 保存 plan/version/items
AG -> FS : 写完整快照 JSON
DB --> API : ok
API --> Page : structured plan dto
@enduml
```

### 10.2 地图拖拽重排

```plantuml
@startuml
actor User
participant "Page" as Page
participant "Route Handler" as API
participant "Agent Graph" as AG
participant "Realtime Aggregator" as RA
database "SQLite" as DB
collections "Local Files" as FS

User -> Page : 拖拽路线顺序
Page -> API : POST /api/plans/{id}/reorder
API -> AG : reorder affected scope
AG -> RA : 查询受影响路段实时状态
RA --> AG : updated status
AG -> AG : 局部重算时间/预算/冲突
AG -> DB : 保存新版本
AG -> FS : 写新版本快照
DB --> API : ok
API --> Page : updated plan + diff
@enduml
```

### 10.3 对话消息流时序图

```plantuml
@startuml
actor User
participant "Chat Page" as Page
participant "Route Handler" as API
participant "Conversation Service" as CS
participant "Agent Graph" as AG
database "SQLite" as DB
collections "Session JSONL" as JSONL

User -> Page : 输入一条消息
Page -> API : POST /api/chat/sessions/{id}/messages
API -> CS : save user message
CS -> JSONL : append user event
CS -> DB : update session metadata
API --> Page : ack + stream start

API -> AG : run agent
loop stream events
  AG -> CS : assistant text delta / tool event
  CS -> CS : buffer text or close segment
  CS -> DB : update turn status
  API --> Page : SSE delta event
end

AG -> CS : complete turn
CS -> JSONL : append remaining completed segments
CS -> DB : update session + turn
API --> Page : SSE done
@enduml
```

## 11. 配置项设计

配置原则：
- 只保留部署环境、外部依赖接入、核心模型选择这三类配置
- 能稳定写死在代码中的默认值，不暴露为配置
- 规划规则、流式细节、UI 无关参数不做运营化配置

### 11.1 应用与存储配置

```yaml
app:
  node_env: production
database:
  sqlite_path: ./data/app.db
storage:
  root_dir: ./data
```

### 11.2 Agent 配置

```yaml
agent:
  model: gpt-5.4
  timeout_sec: 60
```

### 11.3 Provider 配置

```yaml
providers:
  weather:
    primary: qweather
    api_key: ${QWEATHER_API_KEY}
  traffic:
    primary: amap
    api_key: ${AMAP_API_KEY}
  poi_business:
    primary: amap
    api_key: ${AMAP_API_KEY}
  pricing:
    primary: ota_partner
    base_url: ${PRICING_API_BASE_URL}
    api_key: ${PRICING_API_KEY}
```

### 11.4 缓存配置

```yaml
cache:
  weather_ttl_sec: 1800
  traffic_ttl_sec: 300
  business_ttl_sec: 900
  pricing_ttl_sec: 1800
```

说明：
- `journal_mode=WAL`、分段持久化、SSE、顺序控制等作为代码默认策略，不再暴露
- 规划规则如停留时长、每日景点上限先写死在服务端常量中，避免过早配置化
- 若后续真的出现“经常需要改”的规则，再升级为配置项

## 12. 本地缓存与文件策略

缓存优先级：
- 先读本地文件缓存
- 缓存失效后再请求外部 Provider
- 请求成功后回写本地文件

文件命名建议：
- `data/plans/{planId}/version-{n}.json`
- `data/sessions/{sessionId}.jsonl`
- `data/provider-cache/weather/{key}.json`
- `data/provider-cache/traffic/{key}.json`
- `data/provider-cache/business/{key}.json`
- `data/provider-cache/pricing/{key}.json`

TTL 建议：
- 天气：30 分钟
- 路况：5 分钟
- 营业状态：15 分钟
- 价格：30 分钟

消息流约束建议：
- 每个 `session_id` 下的 `seq` 必须单调递增
- 每个 `seq` 对应一个持久化消息段
- 实时流中的临时事件顺序由 `chunk_index` 保证，但不直接落 JSONL
- `assistant_tool_call_segment` 必须先于对应 `tool_result_segment`
- 前端重连时按 `last_ack_seq` 回放缺失事件

## 13. 部署方案

最简部署：
- 1 个 `Next.js` 应用
- 1 个 `SQLite` 文件
- 1 个 `data/` 本地目录

特点：
- 无需额外中间件
- 可直接本机运行或单容器部署
- 适合个人项目和 MVP 验证

## 14. 为什么这样选

- `Next.js + TypeScript`：统一语言和工程体系
- `SQLite`：足够轻量，适合单机 MVP
- `本地文件快照`：完整版本留痕简单直接
- `JSONL 分段消息流`：兼顾流式展示、历史回放与文件体积控制
- `LangGraph JS`（蓝图，MVP 暂未引入）：后续升级多工具编排时再切入
- `node:sqlite` 内置模块：零三方依赖，落盘即可用；后续吞吐上来再迁移到 better-sqlite3 或服务化数据库

## 15. 参考选型依据

- Next.js full-stack: https://nextjs.org/docs
- Next.js App Router: https://nextjs.org/docs/app
- Next.js Route Handlers: https://nextjs.org/docs/app/api-reference/file-conventions/route
- LangGraph JS: https://docs.langchain.com/oss/javascript/langgraph/overview
- Node.js 内置 SQLite (`node:sqlite`): https://nodejs.org/api/sqlite.html
- OpenStreetMap / Leaflet: https://leafletjs.com/
- OSRM: https://project-osrm.org/docs/v5.24.0/api/
- Open-Meteo: https://open-meteo.com/
- Photon geocoder: https://photon.komoot.io/
- Overpass API: https://wiki.openstreetmap.org/wiki/Overpass_API

---

## 16. 当前实现状态（MVP 真实实现版本）

本节反映当前仓库里已经落地的真实后端实现（非设计方案）。相较第 1–15 节的蓝图，MVP 做了若干取舍，所有功能均走真实服务，不使用任何 mock 数据。

### 16.1 已落地组件

- Next.js 16 App Router + React 19，单进程运行时
- 持久化：`node:sqlite`（实验 flag）+ 本地 `data/` 目录
  - `data/app.db`：会话 / 计划元数据表
  - `data/sessions/{sessionId}.jsonl`：消息流 JSONL
  - `data/plans/{planId}/version-{n}.json`：方案版本快照
  - `data/runtime-config.json`：运行时配置覆盖
- LLM：`DeepSeek`（默认）、`Anthropic Claude`、`OpenAI`、任意 `OpenAI 兼容` 服务
  - `DeepSeek / OpenAI / OpenAI 兼容` 走 `/chat/completions` + `Authorization: Bearer <key>`
  - `Anthropic Claude` 走原生 `/v1/messages` + `x-api-key` + `anthropic-version: 2023-06-01` 头；流式事件为 `content_block_delta` → `delta.text_delta.text`；非流式响应里 `content[].text` 拼接出最终文本；system prompt 从 messages 里抽出来单独塞到顶层 `system` 字段（因为 Anthropic 不支持 `role: "system"` 的消息）
  - Anthropic 仅开放三款 model：`claude-sonnet-4-5` / `claude-opus-4-5` / `claude-haiku-4-5`；Base URL 写 `https://api.anthropic.com` / `.../v1` / `.../v1/messages` 都能识别
  - 文本回复走 SSE delta，方案生成走一次非流式调用后抽取 JSON
- 地理编码：`open-meteo` geocoding + `photon.komoot.io` 双通道；**若配置了 `AMAP_API_KEY`，中国大陆场景会优先走高德 `/v3/place/text|around` + `/v3/geocode/geo`，失败再回退到 Photon 链路**
- 天气（规划 pipeline 内）：`api.open-meteo.com`（免 key，全球覆盖）→ 作为 grounding 塞进 create_trip_plan 的 LLM prompt；**若配置了 `AMAP_API_KEY` 且目的地含非 ASCII 字符（≈中文地名），会优先用高德 `/v3/weather/weatherInfo` (base 实时 + all 预报合并)，`WeatherSummary.provider` 会标为 `"amap"`；失败再回退到 open-meteo**
- 网络搜索（对话回合内）：**Tavily** `/search`，可选。配置 `TAVILY_API_KEY` 后，`web_search` 工具会出现在 LLM 的工具列表，由 LLM 自主决策何时联网（天气 / 开放时间 / 新开业 / 新闻等）。实现：`src/server/services/search-service.ts`
- 高德开放平台（对话回合内 + 规划后台，可选）：**AMap Web 服务** `/v3/place/*` + `/v3/geocode/geo` + `/v3/weather/weatherInfo`。配置 `AMAP_API_KEY` 后：(1) 规划后台把它作为国内 POI / geocode / weather 的首选数据源；(2) LLM 的工具列表里会出现 `amap_poi_search`，可按关键词 / 周边两种模式查点。高德返回的坐标是 GCJ-02，通过 `src/server/services/coord-convert.ts` 的 `gcj02ToWgs84`（eviltransform 算法，迭代反算）自动转成 WGS-84，与 OSM 瓦片、OSRM、Leaflet 完全对齐。实现：`src/server/services/amap-service.ts`
- 路线：`OSRM`（默认 `https://router.project-osrm.org`，可指向自部署实例）
- 营业 / 点位状态：`Overpass API`（免 key）
- 工具调用：走 **LLM 原生 tool-calling**（Anthropic `tool_use`/`tool_result` + OpenAI `tools`/`tool_calls` 双协议适配器，见 `llm-service.streamAgentTurn`）。已声明的一等工具：
  - `create_trip_plan`：生成结构化行程方案（必需）
  - `web_search`：Tavily 联网搜索（仅在配置了 `TAVILY_API_KEY` 时对 LLM 可见）
  - `amap_poi_search`：高德 POI 搜索（仅在配置了 `AMAP_API_KEY` 时对 LLM 可见）

### 16.2 Agent 执行路径（LLM 原生 tool-calling）

`POST /api/chat/sessions/{sessionId}/messages` 产生 `streamUrl`，前端 `GET` 该 SSE 接口触发：

1. LLM 是否配置 → 未配置立即 `error` 事件 + `done`
2. `streamAgentTurn` 按当前 provider 走不同协议：
   - **Anthropic**：`POST /v1/messages`，body 带 `tools:[{name,description,input_schema}]`；SSE 里 `content_block_start(tool_use)` + `content_block_delta(input_json_delta)` 累加 partial_json，`stop_reason: tool_use` 表示本轮需要调工具；回填下一轮 messages 时 assistant 消息为 `[{type:"text"},{type:"tool_use"}]`，user 消息为 `[{type:"tool_result", tool_use_id, content}]`
   - **OpenAI / DeepSeek / OpenAI 兼容**：`POST /chat/completions`，body 带 `tools:[{type:"function",function:{...}}]` + `tool_choice:"auto"`；SSE 里 `choices[0].delta.tool_calls[].function.arguments` 按 index 累加字符串，`finish_reason: tool_calls` 表示本轮需要调工具；回填下一轮 messages 时 assistant 带 `tool_calls:[]`，然后追加 `role:"tool", tool_call_id, content:...`
3. Runner 把两种协议归一成统一的 `ToolRunEvent` 流：`text_delta` / `tool_call_started` / `tool_call_completed` / `tool_call_failed`
4. Route 层对这四种事件映射到 SSE：`assistant_delta` / `tool_call` / `tool_result`（或 `error`），并在 seq 上给 pre-tool 文本、tool_call、tool_result、post-tool 总结各自分配独立 segment 写 JSONL
5. 当 LLM 调用 `create_trip_plan` 时，executor 执行真实 pipeline（当前是“两阶段地点工作流”）：
   1. 用 `extractDestination` 从 prompt 里提取目的地（arguments 里的 `prompt` 字段优先，否则 fallback 到用户原始输入）
   2. `buildWeatherPlanningSnippet`：调 open-meteo 获取日预报并组合成 prompt 片段
   3. `generatePlanWithLlm`：让 LLM 产出符合 `structuredPlanSchema` 的 JSON（非流式一次性 completion）
   4. `normalizeStructuredPlan`：Zod 校验 + 填充默认字段
   5. `injectWeatherIntoPlan`：把实际温度/降水写回每日 weather
   6. `injectRealStopLocations`：对每个 stop 调 `geocodePoi`（`resolveStopLocation` 会把 `extractDestinationHints()[0]`，即目的地主城，作为 `amapCity` 传下去，让高德的关键字搜索自带城市限制；没配高德 key 时等价于原 Photon 流程）
   7. `injectBusinessIntoPlan`：对每个 stop 调 Overpass 抓营业时间/fee
   8. `collapseStructuredPlanToSingleDay`：把所有 stop 合并成 `全部地点` 单日池，并写 `locationPlanConfirmed = false`
   9. `persistPlanRecord`：落 DB + JSON 版本文件
6. tool_result 回灌给 LLM 做第二轮 → LLM 产出 1-2 句最终总结 → `done(planId)`。若 LLM 选择不调用工具（例如用户只是闲聊），则完全不走 pipeline，只有 `assistant_delta` + `done`（`planId` 为 undefined）

工具 schema：

```json
{
  "name": "create_trip_plan",
  "description": "根据用户的旅行需求生成一份结构化的旅游方案，并落盘为可继续编辑的 plan。当用户提供了足以起草行程的基本信息（至少有目的地 / 天数 / 大致偏好之一）时调用本工具；若用户仅在闲聊或信息不足，请先用文本追问，不要调用。",
  "input_schema": {
    "type": "object",
    "properties": {
      "prompt": { "type": "string", "description": "完整且自然语言化的规划请求" },
      "destination": { "type": "string" },
      "duration_days": { "type": "integer", "minimum": 1, "maximum": 7 },
      "budget": { "type": "string" },
      "travelers": { "type": "string" },
      "style": { "type": "string" }
    },
    "required": ["prompt"]
  }
}
```

默认 `maxIterations = 4`（在开启 `web_search` 时需要留余量：LLM → web_search → LLM → create_trip_plan → LLM）。超过也会被截断，防止 tool loop。

`web_search` 工具 schema（仅在 `TAVILY_API_KEY` 配置后注册）：

```json
{
  "name": "web_search",
  "description": "通过 Tavily 搜索引擎查询实时信息（天气 / 开放时间 / 新开业 / 航班 / 近期新闻等）。不要用于基础常识问答，也不要替代 create_trip_plan。",
  "input_schema": {
    "type": "object",
    "properties": {
      "query": { "type": "string" },
      "search_depth": { "type": "string", "enum": ["basic", "advanced"] },
      "topic": { "type": "string", "enum": ["general", "news"] },
      "max_results": { "type": "integer", "minimum": 1, "maximum": 10 },
      "days": { "type": "integer", "minimum": 1, "maximum": 30 }
    },
    "required": ["query"]
  }
}
```

Tavily 返回体被 `formatTavilyResultForLlm` 压缩成一个文本 block（answer + top N 条 `{title, url, 400 字摘要}`）回灌给 LLM，原始 JSON 同时作为 `tool_result.payload` 存 JSONL 方便调试。失败时（未配 key / 超时 / HTTP 错误）返回 `web_search failed: ...`，由 LLM 自行决定是否改用 "待确认" 表达。

`amap_poi_search` 工具 schema（仅在 `AMAP_API_KEY` 配置后注册）：

```json
{
  "name": "amap_poi_search",
  "description": "基于高德地图 Web 服务的 POI 搜索，仅适用于中国大陆的景点/酒店/餐饮/商圈等实体地点检索。返回 WGS-84 经纬度，可直接喂给 create_trip_plan。",
  "input_schema": {
    "type": "object",
    "properties": {
      "keywords": { "type": "string" },
      "mode":     { "type": "string", "enum": ["text", "around"] },
      "city":     { "type": "string", "description": "中文城市名或 adcode，mode=text 时推荐填" },
      "location": { "type": "string", "description": "mode=around 必填：'lng,lat' (WGS-84)" },
      "radius":   { "type": "integer", "minimum": 100, "maximum": 50000 },
      "limit":    { "type": "integer", "minimum": 1, "maximum": 20 }
    },
    "required": ["keywords"]
  }
}
```

Executor 分两个分支：`mode=text` 调 `amapPoiTextSearch({keywords, city, cityLimit=city?true:false})`；`mode=around` 调 `amapPoiAroundSearch({center, keywords, radius})`。命中后用 `formatPoisForLlm` 压成 `#1 <name> (type) @<address> [city·adname] tel=... coord=<lng,lat>` 这种每行一个点的文本 block 回灌 LLM。raw POI 数组同时写进 `tool_result.payload.pois` 给 JSONL。失败时返回 `amap_poi_search failed: ...`。

> 坐标一致性：`amap-service.ts` 所有出参都经 `parseAmapLngLat`（内部 `gcj02ToWgs84`）转成 WGS-84；`amapPoiAroundSearch` 入参也会先 `wgs84ToGcj02` 转为 GCJ-02 再发高德。这样整条链路对上游调用者永远是 WGS-84，不会出现地图偏移。

### 16.3 路线与交通方式

交通方式枚举：`driving | walking | cycling | bus | rail | metro | flight`。

- `driving / walking / cycling`：走 OSRM HTTP API（`OSRM_BASE_URL`，默认官方 demo），返回真实路径 polyline 与分段距离/耗时
- `bus / rail / metro / flight`：不走 OSRM，`traffic-service.buildSyntheticRoute` 基于大圆距离（haversine）+ 平均时速估算：
  - `bus` 公交：~18 km/h，固定 overhead 6 分钟（等车/站点停靠）
  - `rail` 高铁：~250 km/h，固定 overhead 30 分钟（候车/进出站）
  - `metro` 地铁：~35 km/h，固定 overhead 8 分钟（换乘/候车）
  - `flight` 飞机：~750 km/h，固定 overhead 120 分钟（安检/登机/摆渡）
  - polyline = 两个 waypoint 之间的 Google polyline 直线编码；`unavailableReason` 会标注“估算值”，前端据此在地图上以虚线渲染


- `getTrafficRouteWithLegProfiles`：
  - 当所有段同 profile，单次 OSRM 请求
  - 段异构时按 leg 并行请求，拼接合成 `TrafficRoute`
- `recommendTrafficProfile` 基于距离推荐：`<1.2km` 步行 / `<5km` 骑行 / `<30km` 驾车 / `<150km` 高铁 / 其他飞机（公交、地铁作为城市工具，不进自动推荐）
- 真实工作流分 3 步：
  - `createGeneratedPlan`：只生成 `全部地点`，不写路线
  - `confirmLocationPlan`：按天数智能分天并顺路排序，写 `locationPlanConfirmed = true`
  - `runRoutePlanningPipeline`：在已确认状态下粗分时间并生成路网
- 前端支持对每段 leg 单独切换 profile；切换后会复用 `reorderPlanStops` 路径自动重算当天路线，并保持 `locationPlanConfirmed = true`，不会回退到地点方案

> 说明：OSRM 官方 demo server 只启用 driving 图；切 walking/cycling 时后端会把 profile 发给 OSRM，但实际距离/耗时可能与 driving 一致。需要精准步行/骑行结果请部署自己的 OSRM 实例并在设置页填写 Base URL。

### 16.4 计划变更链路

- `POST /api/plans/{planId}/confirm-locations`：把 `全部地点` 确认成多天方案，解锁路线规划
- `POST /api/plans/{planId}/reopen-locations`：显式返回地点方案，折回 `全部地点` 单日池并清空路网
- `POST /api/plans/{planId}/route-planning`：在已确认状态下生成路网
- `POST /api/plans/{planId}/reorder`：当日重排 / 切换出行方式；若已确认则自动重算路线，不回退地点方案
- `POST /api/plans/{planId}/stops`：`insert`/`remove`/`update`/`move`
  - `insert` 会走真实地理编码（中国大陆优先高德，否则回退 Photon），不再使用偏移近似
  - `move` 跨天会重算两个 day 的 route
  - 若变更发生在已确认状态，`withConfirmationResetIfNeeded(...)` 会把方案折回地点方案，要求用户重新确认
- `POST /api/plans/{planId}/stops/{stopId}/regeocode`：重查单个点位坐标并清空该天路网
- `POST /api/plans/{planId}/regeocode`：全局重查所有 stop 坐标；若坐标有变化，会折回地点方案并要求重新确认
- 每次变更都会 bump `version` 并写入新的 JSON 版本文件

### 16.5 与第 4 节数据模型的差异

- 未使用 Drizzle migrate，而是在 `src/server/db/client.ts` 里用 `CREATE TABLE IF NOT EXISTS` 首启建表
- `trip_plans` 表只保存 summary；完整结构化方案在 `data/plans/{planId}/version-*.json`
- 暂未引入 `stream_events`、`live_signals`、`ack_cursors` 等高级表；SSE 断线重连靠前端重发 `message` 参数即可

### 16.6 运行时配置模型

全部可调项集中在 `getRuntimeConfig()`（`src/server/config.ts`）：

| 分组 | 字段 | 说明 |
| --- | --- | --- |
| `llm.provider` | `deepseek` / `anthropic` / `openai` / `openai-compatible` | 当前使用的 LLM Provider（默认 `deepseek`） |
| `llm.deepseek.{apiKey,baseUrl,model}` | | DeepSeek 服务参数（默认 Provider） |
| `llm.anthropic.{apiKey,baseUrl,model}` | model ∈ `claude-sonnet-4-5` / `claude-opus-4-5` / `claude-haiku-4-5` | Anthropic Claude 服务参数（默认 baseUrl `https://api.anthropic.com`，默认 model `claude-sonnet-4-5`）。`buildAnthropicUrl` 兼容 `/`、`/v1`、`/v1/messages` 三种后缀 |
| `llm.openai.{apiKey,baseUrl,model}` | | OpenAI 服务参数 |
| `llm.openaiCompatible.{apiKey,baseUrl,model}` | | 自托管 OpenAI 兼容服务（vLLM / Ollama OpenAI mode / 本地网关等） |
| `integrations.osrmBaseUrl` | | OSRM 基础 URL |
| `integrations.tavilyApiKey` | ✓（密钥，mask 为 `****xxxx`） | Tavily Web Search API Key；配置后 LLM 自动获得 `web_search` 工具 |
| `integrations.amapApiKey` | ✓（密钥，mask 为 `****xxxx`） | 高德 Web 服务 API Key；配置后 POI / geocode / weather 优先走高德，LLM 额外获得 `amap_poi_search` 工具。申请时**服务平台必须选 Web 服务**（不是 Web JS API 也不是 Android/iOS），本地开发 IP 白名单可留空 |
| `map.{tileUrl,tileAttribution,tileSubdomains,maxZoom,defaultCenter,defaultZoom}` | | Leaflet 瓦片（默认使用标准 OpenStreetMap：`https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png`，按当地语言展示地名；UI 不再暴露，仅可通过直接改 `data/runtime-config.json` 自定义） |
| `workspace.defaultTrafficProfile` | `driving`/`walking`/`cycling`/`bus`/`rail`/`metro`/`flight` | 默认交通方式（UI 已移除，仅通过 `DEFAULT_TRAFFIC_PROFILE` 环境变量修改） |

优先级：`runtime-config.json` > 环境变量 > 默认值。通过 `PUT /api/config` 写入覆盖项（zod schema 依然接受 `map.*` / `workspace.*` 字段以保持兼容，但前端只会发送 `llm.{provider, [selectedProvider]}` 与 `integrations.*`——**即仅提交当前选中 provider 的子字段**，避免把其他 provider 的已保存值误覆盖为空串）；秘钥字段（api key）会在 GET 时被遮罩，只展示尾 4 位。

### 16.7 会话 CRUD 与 API 清单

全部接口均走 Node 运行时（`runtime = "nodejs"`），参数/响应为 JSON：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `GET` | `/api/chat/sessions` | 列出全部会话，按 `last_message_at` / `created_at` 倒序 |
| `POST` | `/api/chat/sessions` | 新建会话，body 可选 `{ title }` |
| `GET` | `/api/chat/sessions/{sessionId}` | 获取会话快照（session + messages + latestPlan） |
| `PATCH` | `/api/chat/sessions/{sessionId}` | 重命名会话，body `{ title }` |
| `DELETE` | `/api/chat/sessions/{sessionId}` | 删除会话，级联清理 JSONL、trip_plans、`data/plans/{planId}` 目录 |
| `GET` | `/api/chat/sessions/{sessionId}/messages` | 读取该会话 JSONL 中的全部消息段 |
| `POST` | `/api/chat/sessions/{sessionId}/messages` | 提交用户消息，响应返回 SSE `streamUrl` |
| `GET` | `/api/chat/sessions/{sessionId}/stream?message=...` | SSE 流：`assistant_delta` / `assistant_segment` / `tool_call` / `tool_result` / `error` / `done` |
| `GET` | `/api/plans` | 列出全部方案（可用 `?sessionId=` 过滤） |
| `POST` | `/api/plans` | 强制再生成一版方案（需要 `sessionId` + `prompt`） |
| `GET` | `/api/plans/{planId}` | 读取方案详情（含 structured plan） |
| `POST` | `/api/plans/{planId}/confirm-locations` | 确认地点方案，按天数智能分天并顺路排序 |
| `POST` | `/api/plans/{planId}/reopen-locations` | 返回地点方案，折回 `全部地点` 单日池 |
| `POST` | `/api/plans/{planId}/route-planning` | 基于已确认地点方案生成路网与到点时间 |
| `POST` | `/api/plans/{planId}/reorder` | 当日 stops 重排 / 指定每段 profile；已确认状态下自动重算路线 |
| `POST` | `/api/plans/{planId}/stops` | stop 的 `insert` / `update` / `remove` / `move`（跨天） |
| `POST` | `/api/plans/{planId}/stops/{stopId}/regeocode` | 重查单个 stop 坐标 |
| `POST` | `/api/plans/{planId}/regeocode` | 全局重查全部 stop 坐标 |
| `GET` | `/api/config` | 读取合并后的运行时配置（API Key 被遮罩） |
| `PUT` | `/api/config` | 增量写入 runtime overrides；传 `null` 代表删除该字段 |
| `GET` | `/api/config/map` | 前端专用：只返回地图瓦片和默认交通方式 |

> 删除会话是物理删除：JSONL 文件与 `data/plans/{planId}` 目录同步清除，不保留软删除标记。如果需要审计，请提前备份 `data/` 目录。
