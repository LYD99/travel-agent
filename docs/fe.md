# Travel Agent 前端技术方案

## 1. 目标与设计原则

前端目标：
- 以地图式视图为主，清晰展示整体行程动线
- 支持聊天输入、结构化查看、地图拖拽编辑三种核心交互
- 在地图和卡片中展示实时交通、天气、价格、营业状态
- 支持流式生成、局部刷新、版本回看
- 支持对话消息流持久化后的历史回放、断线恢复与顺序一致展示

设计原则：
- 优先使用成熟开源组件
- 视图层和规划数据层分离
- 地图交互和表单交互并存，避免单一交互负担过重
- 优先做可解释的 UI，不做黑盒生成页

## 2. 技术栈

### 2.1 基础框架
- `Next.js 16 App Router`
- `React 19`
- `TypeScript`

说明：
本项目采用一体式全栈架构，前端页面、Route Handlers、Server Actions、Agent 编排均在同一个 Next.js 应用内完成。

### 2.2 UI 与样式
- `Tailwind CSS`
- `shadcn/ui`
- `Lucide`

说明：
`shadcn/ui` 不是封闭黑盒组件库，便于按产品风格快速定制，适合本项目这种“地图主视图 + 信息面板”的定制界面。

### 2.3 状态与数据获取
- `TanStack Query`
  管理服务端数据获取、缓存、重试、失效
- `Zustand`
  管理地图交互态、当前选中行程项、拖拽态、面板 UI 状态
- `React Hook Form + Zod`
  管理需求输入表单和约束编辑表单

### 2.4 地图与空间展示
- `MapLibre GL JS`
- `react-maplibre`

说明：
- `MapLibre GL JS` 开源、成熟，适合避免被商业地图 SDK 锁死
- `react-maplibre` 提供稳定的 React 封装，便于管理受控地图状态

### 2.5 实时更新
- `SSE` 优先
  用于首轮生成进度、异步刷新状态
- `WebSocket` 可选
  仅在后续需要更复杂协同编辑时再引入

### 2.6 一体式后端协作方式
- 页面渲染：`Server Components`
- 写操作：`Server Actions` 或 `Route Handlers`
- 读操作：优先 `Route Handlers`
- 流式生成：`SSE Route Handlers`

不单独建设独立后端站点或独立 BFF。

### 2.7 轻量数据存储约束
- 服务端最终持久化到 `SQLite + 本地文件`
- 前端不依赖 Redis、独立消息队列或独立后端缓存层
- 版本回看与导出数据均来自本地文件快照

### 2.8 对话与流式展示能力
- 消息历史通过会话接口加载
- 新消息通过 `SSE` 流式接收
- 流式展示阶段按 `seq + chunk_index` 保证实时顺序
- 历史持久化消息按 `seq` 保证稳定顺序
- 页面刷新后可从持久化消息流中恢复上下文

## 3. 页面与模块划分

### 3.1 页面结构
- `/`
  首页/需求输入页
- `/trip/[sessionId]`
  规划会话页
- `/trip/[sessionId]/plan/[planId]`
  方案主视图页

### 3.2 方案主视图模块
- 顶部导航栏
- 左侧聊天与约束面板
- 中央地图总览
- 右侧按天行程卡片区
- 底部或侧边变更说明与版本历史

### 3.3 新增会话与消息模块
- 会话列表
- 当前会话消息流
- 流式响应状态栏
- 历史消息恢复与重连提示

## 4. 前端总体架构

```plantuml
@startuml
left to right direction
component "Next.js Route" as Page
component "Trip Layout" as Layout
component "Chat Panel" as Chat
component "Map View" as Map
component "Plan Panel" as Plan
component "Diff / Version Panel" as Diff
component "TanStack Query" as Query
component "Zustand UI Store" as Store
component "React Hook Form + Zod" as Form
component "Next.js Route Handlers" as API
component "SSE Stream Client" as SSE
component "Message Normalizer" as MN

Page --> Layout
Layout --> Chat
Layout --> Map
Layout --> Plan
Layout --> Diff
Chat --> Query
Plan --> Query
Diff --> Query
Map --> Store
Chat --> Form
Form --> Query
Query --> API
API --> Query
Query --> Store
API --> SSE
SSE --> MN
MN --> Store
@enduml
```

## 5. 模块数据流图

```plantuml
@startuml
start
:用户输入需求;
:Form 校验;
:POST /plans/generate;
:TanStack Query Mutation;
:SSE 订阅生成进度;
:返回 Plan DTO;
:标准化前端 ViewModel;
fork
  :生成地图图层数据;
  :MapLibre 渲染;
fork again
  :生成按天卡片数据;
  :Plan Panel 渲染;
fork again
  :生成预算/状态摘要;
  :Summary Header 渲染;
end fork
stop
@enduml
```

### 5.1 对话消息流模块数据流图

```plantuml
@startuml
start
:用户发送消息;
:POST /api/chat/sessions/{id}/messages;
:立即插入本地 optimistic user message;
:SSE 订阅 assistant 流;
while (收到事件?) is (yes)
  :按 seq + chunk_index 放入 buffer;
  :Message Normalizer 合并 text delta / tool event;
  :提交到 Zustand Store;
  :React 渲染消息列表;
endwhile (no)
:拉取或接收分段持久化结果;
:写入最终 completed 状态;
stop
@enduml
```

## 6. 链路图

### 6.1 首次生成链路

```plantuml
@startuml
actor User as U
participant ChatPanel as CP
participant "TanStack Query" as Q
participant "Next.js Route Handler" as API
participant Stream as SSE
participant MapView as MV
participant PlanPanel as PP

U -> CP : 输入需求并提交
CP -> Q : mutate(generatePlan)
Q -> API : POST /api/plans/generate
API --> Q : planId + stream url
Q -> SSE : subscribe
SSE --> Q : progress events / partial payload
Q --> MV : update map layers
Q --> PP : update itinerary cards
PP --> U : 展示按天方案
MV --> U : 展示地图总览
@enduml
```

### 6.2 对话消息流链路

```plantuml
@startuml
actor User as U
participant ChatPanel as CP
participant "Zustand Message Store" as MS
participant "Next.js Route Handler" as API
participant "SSE Client" as SSE
participant "Message Normalizer" as MN

U -> CP : 发送消息
CP -> MS : 插入 optimistic user message
CP -> API : POST /api/chat/sessions/{id}/messages
API --> CP : ack + stream id
CP -> SSE : subscribe
loop stream event
  SSE --> MN : delta / tool_call / tool_result / done
  MN -> MS : merge by seq + chunk_index
end
MS --> CP : 稳定顺序渲染
@enduml
```

### 6.3 地图拖拽链路

```plantuml
@startuml
actor User as U
participant MapView as MV
participant "Zustand Store" as S
participant "TanStack Query" as Q
participant "Next.js Route Handler" as API
participant PlanPanel as PP

U -> MV : 拖拽地图节点/路线
MV -> S : 更新本地拖拽态
MV -> Q : mutate(reorderRoute)
Q -> API : POST /api/plans/{id}/reorder
API --> Q : updated plan + diff
Q --> S : commit canonical state
Q --> MV : refresh route layers
Q --> PP : refresh day cards + time axis
PP --> U : 展示调整后方案
@enduml
```

## 7. 关键状态设计

### 7.1 Server State
由 `TanStack Query` 管理：
- `session`
- `plan`
- `planVersions`
- `realtimeStatus`
- `generationProgress`
- `conversationSessions`
- `conversationMessages`

### 7.2 Client UI State
由 `Zustand` 管理：
- 当前选中的 day / item / route
- 地图 hover / focus / drag state
- 左右面板开合
- 当前对比版本
- 地图筛选项：景点/餐饮/住宿/交通/天气
- 当前流式 turn 状态
- 消息缓冲区 `messageBuffer`
- 已确认的最大 `ackSeq`
- 当前重连状态

### 7.3 表单状态
由 `React Hook Form` 管理：
- 创建行程需求表单
- 约束编辑表单
- 局部替换弹窗表单

## 8. 核心数据模型

前端不直接消费后端原始结构，增加一层 ViewModel：

```ts
type PlanViewModel = {
  planId: string;
  title: string;
  dateRange: string;
  summary: {
    destination: string;
    days: number;
    totalBudget: string;
    styleTags: string[];
  };
  dayGroups: DayGroupVM[];
  map: {
    bounds: [number, number, number, number];
    markers: MarkerVM[];
    routes: RouteVM[];
    lodgingMarkers: MarkerVM[];
  };
  realtime: {
    weatherUpdatedAt?: string;
    trafficUpdatedAt?: string;
    priceUpdatedAt?: string;
    businessUpdatedAt?: string;
  };
  diffSummary?: DiffSummaryVM;
};
```

新增消息视图模型：

```ts
type ConversationMessageVM = {
  id: string;
  sessionId: string;
  turnId?: string;
  seq: number;
  chunkIndex?: number;
  role: 'user' | 'assistant' | 'tool' | 'system';
  eventType: 'text' | 'tool_call' | 'tool_result' | 'status';
  segmentType?: 'user' | 'assistant_text_segment' | 'assistant_tool_call_segment' | 'tool_result_segment';
  content?: string;
  streamStatus?: 'pending' | 'streaming' | 'completed' | 'aborted' | 'error';
  createdAt: string;
};
```

## 9. 组件分层建议

### 9.1 容器组件
- `TripWorkspace`
- `PlanWorkspace`
- `RealtimeStatusBar`
- `ConversationWorkspace`

### 9.2 地图组件
- `ItineraryMap`
- `RouteLayer`
- `PoiMarkerLayer`
- `LodgingMarkerLayer`
- `MapLegend`
- `MapToolbar`

### 9.3 行程组件
- `TripSummaryCard`
- `DayItineraryCard`
- `ItineraryItemCard`
- `BudgetBreakdown`
- `RealtimeBadge`
- `VersionDiffCard`

### 9.4 输入组件
- `PromptComposer`
- `ConstraintEditor`
- `ReplaceItemDialog`

### 9.5 对话组件
- `ConversationList`
- `MessageStreamList`
- `MessageBubble`
- `StreamingStatusBar`
- `ToolInvocationCard`
- `ReconnectBanner`

## 10. 地图实现方案

### 10.1 图层设计
- `route-line-layer`
  显示每日动线，不同 day 用不同颜色
- `poi-symbol-layer`
  显示景点
- `food-symbol-layer`
  显示餐饮
- `hotel-symbol-layer`
  显示住宿
- `risk-overlay-layer`
  显示天气风险或闭店预警

### 10.2 拖拽设计
MVP 不建议直接拖拽整条 polyline 控制点做路径编辑，建议采用：
- 拖拽行程节点顺序
- 地图上拖动 POI marker 替换或重选点位
- 拖拽结束后由后端返回权威新路线

原因：
- 真正的路径几何编辑成本高，且会与后端实时交通路径冲突
- 业务需要的是“顺序重排”和“节点替换”，不是 GIS 专业编辑器

### 10.3 地图联动规则
- 点击地图 marker，高亮对应卡片
- 点击卡片，地图 flyTo 对应节点
- hover 某段路线，显示交通方式、耗时、距离
- 实时状态变化后，仅局部刷新对应 marker / badge

## 11. 消息展示顺序一致性方案

前端必须遵守以下规则：
- 历史消息列表只按持久化 `seq` 排序
- 实时 SSE 事件在内存中按 `seq + chunk_index` 排序
- 遇到 `tool_call`、`done`、`abort`、`error` 时，认为当前文本流封段
- 封段后的 assistant 文本消息替换本地临时 delta 聚合结果
- `tool_call segment` 必须先于对应 `tool_result segment` 展示
- 未连续到达的实时事件进入 `buffer`，等待缺口补齐后再提交展示
- Agent 可能在同一轮里发出 **两段** assistant 文本（tool_call 前的分析 + tool_result 后的总结），前端需把它们当作两条独立消息渲染（seq 不同）；也可能完全不触发 tool（LLM 自主判断信息不足），此时只会收到一段文本 + `done`（无 planId）

这样可以避免：
- 工具结果先于工具调用展示
- 文本片段错序拼接
- 网络抖动下 UI 消息跳跃
- 历史 JSONL 因逐 token 持久化而过大

### 11.1 顺序一致性状态机

```plantuml
@startuml
[*] --> Idle
Idle --> Streaming : 用户发送消息
Streaming --> Buffering : seq 缺口 / 乱序到达
Buffering --> Streaming : 缺口补齐
Streaming --> Completed : done
Streaming --> Error : error
Streaming --> Aborted : abort
Aborted --> Idle
Completed --> Idle
Error --> Idle
@enduml
```

## 12. 方案主页面信息架构

```plantuml
@startuml
rectangle "Plan Workspace" as Root {
  component "Header Summary" as Header
  component "Left Sidebar" as Left
  component "Map Center" as Center
  component "Right Panel" as Right
  component "Bottom Diff Drawer" as Bottom
}

Left --> "Chat / Constraint"
Left --> "Map Filters"
Center --> "MapLibre Map"
Center --> "Legend / Realtime Overlay"
Right --> "Trip Overview"
Right --> "Day Tabs"
Right --> "Itinerary Cards"
Bottom --> "Version Diff / Explanation"
@enduml
```

## 13. API 消费约定

说明：
这里的 API 仍然存在，但它们是同一个 Next.js 应用内的 `/api/*` Route Handlers，不是独立部署的后端服务。

### 13.1 Query Key 约定
- `['session', sessionId]`
- `['plan', planId]`
- `['plan-versions', planId]`
- `['plan-progress', planId]`
- `['conversation-sessions']`
- `['conversation-messages', sessionId]`

### 13.2 Mutation 约定
- `generatePlan`
- `chatUpdatePlan`
- `reorderRoute`
- `replaceItineraryItem`
- `refreshRealtimeStatus`
- `sendConversationMessage`
- `resumeConversationStream`

### 13.3 乐观更新策略
- 聊天修改：不做乐观更新，等待后端权威返回
- 地图拖拽：本地先更新拖拽视觉态，提交后以服务端 canonical plan 覆盖
- 用户消息：允许本地乐观插入
- assistant 消息：只能由 SSE 事件驱动生成

### 13.4 会话与消息接口建议
- `POST /api/chat/sessions`
  创建会话并持久化元数据
- `GET /api/chat/sessions`
  获取会话列表
- `GET /api/chat/sessions/{id}/messages`
  获取历史消息流并按稳定顺序返回
- `POST /api/chat/sessions/{id}/messages`
  发送消息并启动流式响应
- `GET /api/chat/sessions/{id}/stream`
  订阅流式消息事件
- `POST /api/chat/sessions/{id}/resume`
  基于 `last_ack_seq` 续传缺失事件

## 14. 性能策略

- 地图 marker 数量超过阈值时启用聚合或按层级裁剪
- 路线和 marker 数据预先转换为 GeoJSON，避免 render 时重复计算
- 行程卡片区做虚拟滚动，仅在行程很长时启用
- SSE 事件采用 patch 格式，减少整包重传
- 图片懒加载，酒店和餐厅图仅在展开卡片时请求
- 消息列表采用增量渲染，避免每个 delta 全量重排
- `seq` 缺口 buffer 设置上限，防止异常流撑爆内存
- 持久化只在语义分段边界发生，降低磁盘写入频率

## 15. 可用性与异常态

- 生成中：展示 skeleton + 进度阶段
- Provider 失败：展示“数据暂不可用”而不是空白
- 实时状态过期：显示更新时间和“建议刷新”
- 拖拽后冲突：用 side panel 展示“冲突原因 + 替代建议”
- 流中断：展示“正在重连”并尝试基于 `last_ack_seq` 恢复
- 顺序异常：不直接渲染乱序消息，先进入本地 buffer
- 局部持久化失败：提示“已显示但未持久化”，允许用户重试

## 16. 目录建议

```text
src/
  app/
    trip/[sessionId]/plan/[planId]/page.tsx
  components/
    map/
    plan/
    chat/
    common/
  features/
    trip-planner/
      api/
      hooks/
      mappers/
      stream/
      store/
      schemas/
  lib/
    query/
    map/
    utils/
```

## 17. 为什么这样选

- `Next.js App Router`：天然适合页面级拆分、流式数据和服务端渲染能力
- `TanStack Query`：服务端状态复杂，且存在频繁失效和重取，优于手写 fetch 状态机
- `Zustand`：轻量，适合地图这类高频交互 UI 状态
- `MapLibre + react-maplibre`：开源成熟，可控性高，不被商业 SDK 绑定
- `React Hook Form + Zod`：需求输入和约束编辑天然适合 schema 驱动表单
- `SSE + 内存 delta 聚合`：适合实时展示
- `分段 JSONL 历史回放`：既能恢复会话上下文，也能控制文件体积

## 18. 参考选型依据

- Next.js App Router: https://nextjs.org/docs/app
- Next.js deploy: https://nextjs.org/docs/app/getting-started/deploying
- TanStack Query: https://tanstack.com/query/docs
- MapLibre GL JS: https://maplibre.org/maplibre-gl-js/docs/
- react-maplibre: https://visgl.github.io/react-maplibre/docs
- shadcn/ui: https://ui.shadcn.com/docs
- mentor-agent 参考仓库: https://github.com/LYD99/mentor-agent

---

## 19. 当前实现状态（MVP 真实实现版本）

本节反映仓库当前实际落地的前端实现，与 1–18 节的技术蓝图保持互补。真实实现为求 MVP 轻量，没有引入 TanStack Query / Zustand / MapLibre，而是使用原生 fetch + React state + Leaflet。

### 19.1 页面组成

| 路由 | 作用 |
| --- | --- |
| `/` | 首页 Hero：两个并列 CTA —— 「进入工作台」与「配置中心」；右侧展示 LLM 就绪徽标（根据 `/api/config` 实时拉取） |
| `/settings` | 配置中心：LLM Provider（默认 DeepSeek；切到 Anthropic Claude 时 Model 为三选一下拉）、OSRM Base URL、**Tavily 网络搜索 API Key**、**高德 Web 服务 API Key**。选中 Provider 后才展示对应的 API Key / Base URL / Model；Tavily Key 配置后 agent 获得 `web_search` 工具；AMap Key 配置后 POI/geocode/weather 走高德为首选、agent 额外获得 `amap_poi_search` 工具；地图底图与默认交通方式已按最优默认值固化，无需 UI 配置 |
| `/workspace` | 地图式工作台：会话 / 聊天 / 方案三栏 |

### 19.2 工作台三栏布局

- `components/workspace/session-list.tsx`：左侧会话列表
  - 新建 / 选中 / 重命名（双击进入编辑态，回车提交，Esc 取消）/ 删除（带二次确认）
  - 按最近消息时间倒序
- `components/workspace/chat-panel.tsx`：中栏对话框
  - SSE 流式渲染 assistant delta / tool_call / tool_result / error
  - `Ctrl/⌘+Enter` 快捷发送
- `components/workspace/plan-panel.tsx`：右栏方案+地图
  - 右栏采用“两阶段工作流”：
    - 阶段 1：`全部地点` 单日池，地图只看点位，不画段间路线
    - 阶段 2：确认地点后智能分天；再点「生成路线规划」才写入路网
  - Leaflet 真实地图（`real-map.tsx`）展示点位与路线；地点方案阶段的地点清单改为挂在整个右栏上的全局浮动面板，不再压在地图内部
  - 支持「只看当日」与「全程视图」切换，跨天路线半透明渲染避免视觉冲突
  - 交通方式以独立 chip（带 tooltip）表达，与景点 marker 形态区分
  - 每段 leg 支持独立切换交通方式：`driving / walking / cycling / bus（公交）/ rail（高铁）/ metro（地铁）/ flight（飞机）`
  - 前三种调 OSRM 得到真实路径；后四种由 `traffic-service.buildSyntheticRoute` 用大圆距离 + 平均时速估算，polyline 为直线并以虚线样式渲染以提示“估算”
  - 每种 profile 有独立 chip 色调：公交 绿 / 高铁 紫 / 地铁 青 / 飞机 橙
  - 已确认状态下支持拖拽重排、上/下移、跨天移动、切换每段交通方式，并自动重算路线；不会退回地点方案
  - 未确认状态下支持插入（走真实地理编码）、编辑、删除、刷新坐标、POI 搜索替换

### 19.3 状态与数据

- `hooks/use-workspace.ts` 内聚所有业务状态：
  - `sessions / activeSessionId / draft / transportState`
  - `defaultTrafficProfile` 从 `/api/config/map` 拉取
  - `isReorderingPlan / isMutatingStops / isConfirmingLocations / isComputingRoutes / reorderError` 控制操作态
- `plan-panel.tsx` 维护大量本地 UI 状态：
  - `showPoolStopsSidebar`：地点方案阶段的地点清单面板开合
  - `poolPanelPosition / poolPanelSize`：全局右侧浮动面板的拖拽与四边缩放
  - `showMapOverlay`：`地图式总览` 提示自动淡出
  - `poiReplaceTarget / poiQuery / poiResults`：确认前的 POI 搜索替换流程
  - `highlightTarget / activeMapDayId`：地图与卡片双向高亮
- 服务端状态通过简单 fetch 管理，SSE 靠 `streamConversation` async generator 消费
- 会话快照 / 消息历史 / 最新方案由 `/api/chat/sessions/{id}` 统一返回

### 19.4 地图实现

- 地图 SDK：Leaflet；`RealMap` 内部对容器尺寸变化做 `ResizeObserver + invalidateSize()`，避免侧板开合或布局变化时出现留白/错位
- 底图默认是标准 OpenStreetMap；若运行时配置切到高德瓦片，前端会优先使用 `stop.locationGcj`，其次使用按 stop title 异步补查的 `amapGcjByStopId`，最后才回落到 WGS-84 原始坐标
- 路线绘制：OSRM polyline 解码后逐段着色，按段 profile 切颜色/样式
- 节点 & 卡片双向高亮：点击卡片聚焦节点，点击节点跳回卡片；点击地图空白处会清空当前选中
- `地图式总览` 文本会在首屏短暂展示后自动隐藏，避免长期遮挡地图

### 19.5 配置页

`/settings` 只保留必须亲自填的字段；首页 Hero 里的「配置中心」按钮是其主入口，另外 Hero 上还有一颗「LLM 已就绪 / 尚未配置」小徽标，根据 `/api/config` 返回的 masked 状态实时更新。

保留的字段（每个字段标题带点状下划线，鼠标悬停可看 `title` 里的使用说明）：

- LLM Provider 下拉：`DeepSeek`（默认） / `Anthropic Claude` / `OpenAI` / `OpenAI Compatible`
- **选中 Provider 之后，下方才会展开对应的 `(API Key, Base URL, Model)` 输入**——切换 Provider 不会清空其它已保存的字段
- Anthropic 的 Model 为下拉三选一：`claude-sonnet-4-5`（默认，均衡）/ `claude-opus-4-5` / `claude-haiku-4-5`；Base URL 默认 `https://api.anthropic.com`（支持 `/v1` 或 `/v1/messages` 后缀）
- 其它 Provider 的 Model 仍是文本输入，保留灵活性
- 表单提交时只会把 `llm.provider` 和当前选中 provider 的字段打包 PUT，避免把别的 provider 的空值写进 `runtime-config.json`
- OSRM Base URL
- **Tavily API Key**（独立 section）——以 `SecretInput` 形式展示；配置后 `/api/chat/sessions/.../stream` 会自动把 `web_search` 工具注册进当轮 LLM 的工具清单；清除后工具立即隐藏，模型会回退为 "待确认" 表达。
- **高德 Web 服务 API Key**（独立 section）——`SecretInput` + 详细 tooltip，强调申请时**服务平台选"Web 服务"**（不是 Web JS API）、本地开发 IP 白名单留空。配置后：(1) 后端规划 pipeline 的 POI geocode / 天气 优先走高德；(2) LLM 工具清单里多一个 `amap_poi_search`，chat 过程中会看到 "高德 POI 搜索：xxx → 命中 N 条结果" 的 tool_call / tool_result 事件卡片。清除后两种能力同步回退到 Photon + open-meteo。

已移除的字段（按最优默认值固化，不再出现在 UI）：

- 地图瓦片 / Attribution / Subdomains / Zoom / Center → 固定为标准 OpenStreetMap 底图（按当地语言显示地名）
- 默认交通方式 → 固定为 `driving`；用户可在工作台为每段 leg 单独切换 `驾车 / 步行 / 骑行 / 公交 / 高铁 / 地铁 / 飞机`；改全局默认请走 `DEFAULT_TRAFFIC_PROFILE` 环境变量

API Key 以 `****1234` 形式回显，输入空白表示保持原值；清除按钮调用 `PUT /api/config` 将该字段置 `null` 来删除 override。

### 19.6 与第 1–18 节的主要差异

| 方案设想 | 当前实现 |
| --- | --- |
| TanStack Query | 直接 `fetch` + React state |
| Zustand | `useState`/`useCallback` 集中在一个 hook |
| MapLibre + vector tiles | Leaflet + XYZ 瓦片 |
| shadcn/ui + Tailwind | 手写 CSS（`globals.css` 统一样式） |
| React Hook Form + Zod 前端校验 | 简单受控表单；后端走 Zod schema |
| 完整消息段类型 (`assistant_plan_segment` 等) | 已持久化：`user` / `assistant_text_segment` / `assistant_tool_call_segment` / `tool_result_segment` |

这些差异是为了让首版可以稳定跑通 LLM → 方案生成 → 真实地图 → 编辑回写的完整闭环，后续若需要扩展到方案的复杂交互（对比版本、多方案并排），再逐步引入更重的状态管理框架即可。

### 19.7 关键交互细节

- 会话列表每张卡片 hover / active 时才显示「重命名 / 删除」动作按钮，避免平铺时视觉噪声
- 地点方案阶段的操作入口集中在步骤框里，而不是压在地图上：`全部地点`、`全局刷新坐标`、`确认地点方案`
- `全部地点` 打开后展示的是挂在整个右栏上的全局浮动面板，支持拖动、四边与四角缩放；默认停靠右侧，但不再占用地图宽度
- 确认地点方案后会锁定坐标编辑入口；如需重选点位，用户必须显式点 `返回地点方案`
- 右栏地图「仅当天 / 全部行程」切换按钮常驻底部图例区；切全程视图时 fitBounds 会自动包含所有点位
- `RealMap` 中交通方式 chip 采用单独的 `divIcon` 样式（圆形胶囊 + 颜色），与景点编号 marker 在形状与颜色上区分，鼠标悬停显示距离/时长 tooltip
- Plan 面板在 loading / reorder / mutate 过程中使用本地状态挡板，避免重复提交
- 删除会话后自动选中剩余第一条；无剩余时重置 `activeSessionId` 为空串并停止 SSE
