# Travel Agent

一款以「对话 + 真实地图」为核心的旅行规划 MVP。左栏管理会话，中栏与 LLM 多轮对话，右栏把生成的行程落到带 OSRM 路径的 Leaflet 真实地图上，所有方案与会话都会持久化到本地，并支持直接在地图 / 卡片上编辑。

> 纯 TypeScript 一体式：Next.js 16 App Router + React 19 + 内置 `node:sqlite`，不依赖第三方数据库和付费地图 SDK。

---

## 1. 功能特性

### 对话与会话
- 多会话管理：新建 / 选中 / 重命名（双击或点重命名，Enter 提交、Esc 取消）/ 删除（带二次确认，物理删除 JSONL + 方案版本）
- SSE 流式输出：实时显示 LLM 思考 / 工具调用 / 工具结果 / 错误
- `Ctrl/⌘ + Enter` 快捷发送
- 历史消息按 JSONL 持久化，刷新后自动回放

### 方案生成（Agent，LLM 原生 tool-calling）
- 对话采用 **LLM 原生 function calling / tool_use** 协议：后端把 `create_trip_plan` 作为工具 schema 传给 LLM，**由 LLM 自行决定**何时调用、传哪些参数
- 同时适配两套协议：Anthropic 原生 `tool_use`/`tool_result`（带 `input_json_delta` 流式累加）与 OpenAI 风格 `tools`/`tool_calls`（DeepSeek / OpenAI / OpenAI 兼容共用）
- 执行 flow：
  1. LLM 先流式输出一段简短分析（支持 Markdown）
  2. 信息充足时发起 `tool_use(create_trip_plan, {prompt, destination?, duration_days?, ...})`
  3. 后端 executor 执行真实 pipeline：提取目的地 → Open-Meteo 天气 → LLM 生结构化 JSON → Zod 校验 → Photon 地理编码 → Overpass 营业时间 → OSRM 路线 → 落库 + JSON 快照
  4. tool_result 回灌 LLM，LLM 输出 1-2 句总结告诉用户方案在哪些维度上做了取舍
  5. 若用户只是闲聊或信息不足，LLM 会直接用文本追问，**完全不触发** pipeline

### 地图与路线
- Leaflet 真实地图（默认标准 OpenStreetMap 底图，按当地语言展示地名；如需可直接编辑 `data/runtime-config.json` 换成任意 XYZ 瓦片）
- 支持「今日视图」与「全程视图」切换，跨天路线半透明化
- 每段 leg 可独立切换 `driving` / `walking` / `cycling` / `bus`（公交）/ `rail`（高铁）/ `metro`（地铁）/ `flight`（飞机）
- 前三种调 OSRM 得到真实路径；后四种由 `traffic-service` 基于大圆距离 + 平均时速估算，直线 polyline 以虚线渲染
- 交通方式以独立 chip（带 tooltip）渲染，与景点编号 marker 在形状、颜色上区分
- 距离 / 时长均来自 OSRM

### 方案编辑
- 拖拽或上/下移重排
- 插入 / 编辑 / 删除 / 跨天移动任意 stop；新 stop 走真实地理编码
- 每次编辑都会 bump `version` 并写入新的 JSON 快照

### 配置中心
- 统一在 `/settings` 管理 LLM Provider、OSRM Base URL、地图瓦片、默认交通方式（入口就是首页的「配置中心」按钮）
- API Key 以 `****1234` 形式遮罩回显，留空代表保持原值
- 所有字段既可来自 `.env` 也可在 UI 里临时覆盖（runtime-config.json 优先级最高）

---

## 2. 快速开始

### 2.1 环境要求

- Node.js ≥ 22.5（依赖内置 `node:sqlite` 实验模块）
- pnpm ≥ 9

### 2.2 安装与运行

```bash
git clone <this-repo>
cd travel-agent
pnpm install
cp .env.example .env
# 至少填一个 Provider 的 API Key，例如 DEEPSEEK_API_KEY
pnpm dev
```

开发模式：<http://localhost:3000>

- `/` 首页 Hero：两个并列按钮 ——「进入工作台」「配置中心」，以及 LLM 就绪徽标
- `/settings` 配置中心：LLM / 地图 / OSRM / 默认交通方式
- `/workspace` 聊天 + 方案 + 地图三栏工作台

### 2.3 生产构建

```bash
pnpm check    # tsc --noEmit
pnpm lint     # next lint
pnpm build    # next build
pnpm start    # next start
```

---

## 3. 配置说明

> 配置读取优先级：`data/runtime-config.json`（UI 写入） > 环境变量 > 默认值

### 3.1 环境变量（`.env`）

| 变量 | 作用 | 默认值 |
| --- | --- | --- |
| `LLM_PROVIDER` | `deepseek` / `anthropic` / `openai` / `openai-compatible` | `deepseek` |
| `LLM_MODEL` | 所有 Provider 共用的 model；留空则按各 Provider 默认 | _空_ |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` | DeepSeek 服务凭证（默认 Provider） | Base URL 默认 `https://api.deepseek.com` |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL` | Anthropic Claude（原生 `/v1/messages`；三选一：`claude-sonnet-4-5` / `claude-opus-4-5` / `claude-haiku-4-5`） | Base URL `https://api.anthropic.com` · Model `claude-sonnet-4-5` |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` | OpenAI 官方 | `gpt-4o-mini` |
| `OPENAI_COMPATIBLE_API_KEY` / `OPENAI_COMPATIBLE_BASE_URL` / `OPENAI_COMPATIBLE_MODEL` | 自建 / vLLM / Ollama OpenAI 兼容模式 | _空_ |
| `OSRM_BASE_URL` | OSRM 路径服务 | `https://router.project-osrm.org` |
| `TAVILY_API_KEY` | Tavily 网络搜索 API Key。配置后 LLM 自动获得 `web_search` 工具，会在需要实时信息时自主联网查询（天气 / 景点 / 新闻…） | _空_（工具禁用） |
| `AMAP_API_KEY` | 高德开放平台 Web 服务 API Key（可选，仅限中国大陆场景）。配置后 POI 检索 / 地理编码 / 天气 优先走高德并自动 GCJ-02 → WGS-84 转换，LLM 额外获得 `amap_poi_search` 工具；未配置则完全走原有免 key 链路 | _空_（禁用高德首选与工具） |
| `DEFAULT_TRAFFIC_PROFILE` | 新方案默认交通方式：`driving` / `walking` / `cycling` / `bus` / `rail` / `metro` / `flight`（仅环境变量，UI 不再暴露） | `driving` |
| `STORAGE_ROOT_DIR` | 数据根目录（会话 JSONL、plan JSON、runtime-config.json、app.db 都在这里） | `./data` |
| `SQLITE_PATH` | 自定义 SQLite 文件位置 | `$STORAGE_ROOT_DIR/app.db` |

> Tips：
> - OSRM 官方 demo 只开启 `driving` 图，切换步行/骑行时后端依然会把 profile 发给 OSRM，但返回的距离/耗时等同于驾车。想要精准步行/骑行结果，请自部署 OSRM 并在 `/settings` 把 Base URL 指向自己的实例。
> - `bus` / `rail` / `metro` / `flight` 不走 OSRM：服务端用大圆距离 + 固定平均速度（公交 18 km/h、高铁 250 km/h、地铁 35 km/h、飞机 750 km/h 并额外叠加登机/换乘 overhead）估算距离与耗时，geometry 为两点直线 polyline，并在 `unavailableReason` 里标注“估算值”。
> - 地图底图：统一使用标准 OpenStreetMap 瓦片，按当地语言展示地名（中国→中文、日本→日文、欧美→英文），无需配置。

### 3.2 在 UI 里配置（推荐）

打开首页 `/`，点击「配置中心」进入 `/settings`。配置页只保留最必要的字段，每个字段的标题都带点状下划线，鼠标悬停可查看如何获取/填写：

1. **LLM**
   - 默认 Provider：`DeepSeek`；也支持 `Anthropic Claude / OpenAI / OpenAI Compatible`
   - **先选择 Provider，才会展开对应的 API Key / Base URL / Model 输入框**——切换 Provider 时，其它 Provider 的已保存值保留在服务端，不会被表单清空
   - Anthropic 的 Model 固定为 `claude-sonnet-4-5` / `claude-opus-4-5` / `claude-haiku-4-5` 三选一下拉；Base URL 默认 `https://api.anthropic.com`，系统会自动拼 `/v1/messages`（也接受直接写全 `.../v1/messages`）
   - Anthropic 走原生 `/v1/messages` 协议 + `x-api-key` 头；其它三个 Provider 走 OpenAI 兼容 `/chat/completions`
   - 输入框留空 = 不改动现有值；已配置的 Key 会显示 `****xxxx` 的末尾，并可点「清除」删除 override
2. **OSRM 路由**
   - 仅一项 Base URL，默认指向官方 demo 服务；线上/频繁使用时强烈建议改成自部署实例
3. **网络搜索 (Tavily)**
   - 可选。填 Key 后，agent 获得一个 `web_search` 工具，由 LLM 自主决定何时调用
   - 典型触发：用户问「三亚这周下雨吗」「清水寺 4 月开放时间」「XX 航班准点率」
   - 不填则工具对 LLM 隐藏，模型对实时信息统一回答「待确认/待校验」
4. **高德开放平台 (可选，仅限中国大陆场景)**
   - 前置：在 [console.amap.com](https://console.amap.com) → 应用管理 → 添加 Key，**「服务平台」选 `Web 服务`**（注意：**不是** `Web 端 (JS API)`，也不是 Android/iOS/鸿蒙/小程序），本地开发 IP 白名单留空
   - 填入 Key 后，系统行为变化：
     - **POI 检索**：行程里每个 stop 的定位会优先用高德关键字搜索 + 所在城市限制，中文名命中率显著优于 Photon/OSM；海外或未命中会自动回退 Photon
     - **天气**：规划时对中文目的地会优先调高德 `/v3/weather/weatherInfo`（实时 + 预报），`WeatherSummary.provider` 会标为 `"amap"`；失败时回退 open-meteo
     - **LLM 工具**：agent 多获一个 `amap_poi_search`（text / around 两种模式），可以按需查"亚龙湾附近海鲜餐厅"这种细粒度点位
     - **坐标一致性**：高德返回的 GCJ-02 坐标由 `coord-convert.ts` 自动转 WGS-84，与现有 OSM 瓦片、OSRM 路径、Leaflet marker 完全对齐，不会有偏移
   - 不填时：整条链路和配置前完全一致，不影响免 key 体验

> 已移除的配置项（现在按最优默认值固化，无需配置）：
> - **地图瓦片**：统一使用 `https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png`（标准 OpenStreetMap，按当地语言展示地名，WGS84 坐标与 marker/OSRM 路线完全对齐）
> - **默认交通方式**：固定为 `driving`，用户可在工作台为每段 leg 手动切换到 `步行 / 骑行 / 公交 / 高铁 / 地铁 / 飞机`；如需改全局默认，仅能通过 `DEFAULT_TRAFFIC_PROFILE` 环境变量
> - **地图默认中心 / 默认 Zoom / Max Zoom**：沿用内置默认

所有 UI 更改会写入 `data/runtime-config.json`，无需重启进程即可生效。

### 3.3 数据目录

```
data/
├── app.db                          # SQLite：会话、方案元数据
├── runtime-config.json             # UI 写入的配置覆盖
├── sessions/
│   └── {sessionId}.jsonl           # 每个会话的消息段
└── plans/
    └── {planId}/
        └── version-{n}.json        # 每次方案变更的版本快照
```

想换位置直接设 `STORAGE_ROOT_DIR`，或用 `SQLITE_PATH` 单独改数据库文件路径。

---

## 4. 典型使用流程

1. `pnpm dev` 启动应用，打开首页 `/`，点「配置中心」进入 `/settings` 填入 LLM API Key（最少一个），保存；返回首页后 Hero 徽标会变成「LLM 已就绪」。
2. 点首页「进入工作台」进入 `/workspace`，左上「新会话」。
3. 在中栏输入旅行诉求，例如：
   > 帮我规划一个 5 月初 3 天的杭州亲子游，希望住在西湖边，不要早起，尽量步行或打车。
4. 等待 SSE：先看到 assistant Markdown 文本（LLM 分析） → 若信息充足，LLM 发起 `tool_call: create_trip_plan` → 后端 pipeline 跑完回 `tool_result` → 第二轮 LLM 吐出简短总结 → 右栏出现结构化方案和地图。若你只是闲聊或信息不足，只会看到文本追问，不会强制生成方案。
5. 在右栏：
   - 顶部切换「今日视图 / 全程视图」
   - 每段路线 chip 上点击切换 `驾车 / 步行 / 骑行 / 公交 / 高铁 / 地铁 / 飞机`
   - 卡片上拖拽、上/下移、编辑、跨天移动、插入新的 stop
6. 随时在左栏重命名或删除会话；会话删除会把对应 JSONL 和 plan 版本文件一并清理。

---

## 5. 架构速览

```
┌─────────────────────────────────────────────────────────────┐
│                      Next.js App Router                      │
│                                                             │
│  /            /settings            /workspace               │
│  (Hero +    (RuntimeConfig      SessionList +               │
│   两个 CTA)   表单)              ChatPanel (SSE) +           │
│                                  PlanPanel + RealMap        │
└─────────────────────────────────────────────────────────────┘
                │
                │  fetch / SSE
                ▼
┌─────────────────────────────────────────────────────────────┐
│                   API Routes (Node runtime)                  │
│                                                             │
│  /api/chat/sessions[...]       /api/plans[...]              │
│  /api/config                   /api/config/map              │
└─────────────────────────────────────────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────────────────────────┐
│                   Services (src/server/services)             │
│                                                             │
│  session  │  message  │  plan  │  llm  │  weather  │ ...   │
│  traffic(OSRM) · geocoding(Photon) · business(Overpass)     │
└─────────────────────────────────────────────────────────────┘
                │
                ▼
   node:sqlite (data/app.db) + JSONL/JSON 文件 (data/**)
```

更深入的协议、数据模型、API 清单见 `be.md`；前端布局、交互、状态管理差异见 `fe.md`。

---

## 6. 目录结构

```
src/
├── app/
│   ├── page.tsx                    # 首页 Hero + 并列 CTA
│   ├── workspace/page.tsx          # 工作台
│   ├── settings/page.tsx           # 配置中心
│   └── api/                        # Route Handlers
│       ├── chat/sessions/[sessionId]/…
│       ├── plans/[planId]/…
│       └── config/…
├── components/workspace/
│   ├── chat-panel.tsx              # 对话窗口 + SSE 渲染
│   ├── plan-panel.tsx              # 方案卡片 + 操作
│   ├── real-map.tsx                # Leaflet 地图 + 交通方式 chip
│   └── session-list.tsx            # 会话列表 + 重命名/删除
├── features/workspace/
│   ├── api.ts                      # 前端 fetch / SSE 封装
│   ├── types.ts                    # 前端类型
│   └── workspace-screen.tsx        # 三栏容器
├── hooks/use-workspace.ts          # 业务状态集中点
└── server/
    ├── config.ts                   # RuntimeConfig + env 合并
    ├── fs.ts                       # data 目录 / 数据根定位
    ├── jsonl.ts                    # 消息流 append / read
    ├── db/client.ts                # node:sqlite 建表 + 连接
    └── services/                   # 领域服务（见上图）
```

---

## 7. 测试与排障

- `pnpm check`：纯类型检查，CI 必跑。
- `pnpm lint`：ESLint（`eslint-config-next`），存在若干 Hook 警告但不阻塞构建。
- `pnpm build`：Next.js 生产构建，会执行 `next lint` 一次。
- **没有方案生成？** 回到首页看一下 Hero 徽标是否是「LLM 已就绪」，或去 `/settings` 检查当前 Provider 的 API Key；`/api/config` 也会用 `****` 显示已配项。
- **地图空白 / 瓦片 404？** 切到预设瓦片或换 HTTPS 来源；部分政策下 OSM 主瓦片会被限速。
- **OSRM 返回 driving 距离？** 官方 demo 只有 driving 图，自部署 OSRM 并换 Base URL 即可。
- **SSE 看不到输出？** 浏览器的控制台直接看 `/api/chat/sessions/{id}/stream` 的 EventStream；服务端错误会落在 `error` 事件里。

---

## 8. 相关文档

- `be.md`：后端方案（1–15 节蓝图 + 16 节 MVP 真实实现状态）
- `fe.md`：前端方案（1–18 节蓝图 + 19 节 MVP 真实实现状态）
- `prd.md` / `prd_ai.md`：产品需求背景
- `plan.md` / `progress.md`：执行记录

---

## 9. Roadmap（TODO）

- [ ] 方案版本对比 / 回退 UI
- [ ] LLM 工具集扩展：酒店查询、机票/火车票接入
- [ ] Agent 多工具编排（切入 LangGraph JS）
- [ ] 针对 walking / cycling 的自部署 OSRM 脚本
- [ ] 会话软删除 & 回收站
- [ ] 多用户 / 登录（当前单机无鉴权）

欢迎 Issue / PR。
