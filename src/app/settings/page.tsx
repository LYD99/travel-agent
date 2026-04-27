"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useCallback, useEffect, useState } from "react";

/**
 * 字段标题 + 悬浮说明气泡。
 * - 悬停标题立刻显示深色气泡（不依赖浏览器原生 title 的 1~2 秒延迟）
 * - 同时保留原生 title 作为兜底（辅助技术 / 键盘焦点）
 */
function FieldLabel({
  children,
  tip,
}: {
  children: ReactNode;
  tip: string;
}) {
  return (
    <span className="settings-field-label" title={tip}>
      <span>{children}</span>
      <span className="settings-field-label-icon" aria-hidden>
        ?
      </span>
      <span className="settings-field-label-tip" role="tooltip">
        {tip}
      </span>
    </span>
  );
}

type MaskedSecret = { configured: boolean; hint: string };

type ProviderName = "anthropic" | "deepseek" | "openai" | "openai-compatible";

type MaskedConfig = {
  llm: {
    provider: ProviderName;
    anthropic: { apiKey: MaskedSecret; baseUrl: string; model: string };
    deepseek: { apiKey: MaskedSecret; baseUrl: string; model: string };
    openai: { apiKey: MaskedSecret; baseUrl: string; model: string };
    openaiCompatible: { apiKey: MaskedSecret; baseUrl: string; model: string };
  };
  integrations: {
    osrmBaseUrl: string;
    tavilyApiKey: MaskedSecret;
    amapApiKey: MaskedSecret;
  };
  map?: {
    basemap?: "osm" | "amap";
  };
};

type SecretField =
  | "llm.anthropic.apiKey"
  | "llm.deepseek.apiKey"
  | "llm.openai.apiKey"
  | "llm.openaiCompatible.apiKey"
  | "integrations.tavilyApiKey"
  | "integrations.amapApiKey";

type FormState = {
  llm: {
    provider: ProviderName;
    anthropic: { baseUrl: string; model: string };
    deepseek: { baseUrl: string; model: string };
    openai: { baseUrl: string; model: string };
    openaiCompatible: { baseUrl: string; model: string };
  };
  integrations: {
    osrmBaseUrl: string;
  };
  map: {
    basemap: "osm" | "amap";
  };
  secretInputs: Record<SecretField, string>;
};

const ANTHROPIC_MODELS = [
  "claude-sonnet-4-5",
  "claude-opus-4-5",
  "claude-haiku-4-5",
] as const;

const PROVIDER_LABEL: Record<ProviderName, string> = {
  deepseek: "DeepSeek",
  anthropic: "Anthropic Claude",
  openai: "OpenAI",
  "openai-compatible": "OpenAI Compatible（自托管）",
};

const FIELD_HELP = {
  provider: {
    title:
      "选择当前用于生成行程的大模型 Provider。选中 Provider 后，下方才会出现对应的 API Key / Base URL / Model 输入框。",
    description:
      "默认 DeepSeek；也支持 Anthropic Claude（claude-sonnet-4-5 等）、OpenAI、以及任意 OpenAI Compatible 自托管端点。",
  },
  anthropic: {
    apiKey: {
      title:
        "Anthropic Console 签发的 API Key，通常以 sk-ant-api03- 开头。提交后会加密保存在服务端 runtime-config.json；后端用它作为 x-api-key 头直接调用 Anthropic /v1/messages。",
      description: "获取方式：https://console.anthropic.com → Settings → API Keys → Create Key。",
    },
    baseUrl: {
      title:
        "Anthropic API 根地址。默认官方 https://api.anthropic.com；走代理/网关时填自己的完整前缀。系统会根据你填的路径自动拼 /v1/messages（也接受直接写 .../v1/messages）。",
      description: "默认：https://api.anthropic.com",
    },
    model: {
      title:
        "选择用于生成行程的 Claude 模型。已开放三款：sonnet（均衡） / opus（最高智能） / haiku（最快最省）。",
      description:
        "claude-sonnet-4-5（推荐，默认）｜claude-opus-4-5（复杂推理）｜claude-haiku-4-5（低延迟）。",
    },
  },
  deepseek: {
    apiKey: {
      title:
        "DeepSeek 控制台 → API Keys 页面创建。以 sk- 开头，提交后会被加密存储在服务端 runtime-config.json。",
      description: "https://platform.deepseek.com/ · API Keys",
    },
    baseUrl: {
      title:
        "留空表示使用官方 https://api.deepseek.com。自部署/代理时填写完整前缀（不含 /v1）。",
      description: "示例：https://api.deepseek.com",
    },
    model: {
      title: "DeepSeek 模型 id，例如 deepseek-chat / deepseek-reasoner。",
      description: "留空则使用 deepseek-chat。",
    },
  },
  openai: {
    apiKey: {
      title: "OpenAI 控制台 → API Keys 页面创建。以 sk- 开头。",
      description: "https://platform.openai.com/api-keys",
    },
    baseUrl: {
      title:
        "通常是 https://api.openai.com/v1；使用 Azure / 代理时填自己的完整前缀。",
      description: "示例：https://api.openai.com/v1",
    },
    model: {
      title: "OpenAI 模型 id，例如 gpt-4o-mini / gpt-4o / o3-mini。",
      description: "留空则使用 gpt-4o-mini。",
    },
  },
  openaiCompatible: {
    apiKey: {
      title:
        "自部署或第三方（OneAPI / FastChat / Ollama / vLLM / LM Studio 等）平台上签发的 Key。",
      description: "不同平台命名不同：API Key / Token / Bearer。",
    },
    baseUrl: {
      title:
        "必填，必须是 OpenAI 兼容服务的完整前缀，通常以 /v1 结尾。",
      description: "示例：http://localhost:3000/v1 或 https://oneapi.xxx/v1",
    },
    model: {
      title: "由你的兼容平台暴露出来的模型 id。",
      description: "示例：qwen2.5-72b-instruct / llama-3-70b",
    },
  },
  osrmBaseUrl: {
    title:
      "OSRM 路由服务根地址。默认 https://router.project-osrm.org 只开了 driving 图，步行/骑行结果与驾车一致；自部署可获得精准步行/骑行路径。",
    description:
      "公开实例不稳定且有速率限制；推荐自部署。rail/metro/bus/flight 不走 OSRM，由服务端按大圆距离估算。",
  },
  tavilyApiKey: {
    title:
      "Tavily Web Search API Key。配置后，Agent 会自主决定何时通过 Tavily 联网查询实时信息（例如：目的地天气、景点开放时间、新开业/关停公告、近期新闻等），结果作为 tool_result 反馈给模型，再由模型综合回复。未配置时 web_search 工具对模型隐藏，模型会回退为 “待确认/待校验” 表达。",
    description: "获取方式：https://app.tavily.com/ → API Keys。免费额度通常足够个人使用。",
  },
  amapApiKey: {
    title:
      "高德 Web 服务 API Key。**选择「高德地图」时必填**（底图 + 国内路径规划）；选择「OpenStreetMap」时可选，填写后仍可用于对话内 POI、国内地理编码与天气等。",
    description:
      "申请：https://console.amap.com → 应用管理 → 添加 Key → 服务平台选 **Web 服务**；本地开发 IP 白名单可留空。",
  },
  mapBasemap: {
    title:
      "地图与路径规划数据源。选 **高德地图** 时使用高德栅格底图，且驾车/步行/骑行/公交等在国内优先走高德路径（须配 Key）；选 **OpenStreetMap** 时使用免费底图，路径由 OSRM 计算。",
    description:
      "与 ModelScope @AMap-Web/amap-lbs-skill 的「底图可切换」一致。环境变量 MAP_BASEMAP 可覆盖默认底图偏好。",
  },
} as const;

function emptyForm(): FormState {
  return {
    llm: {
      provider: "deepseek",
      anthropic: { baseUrl: "", model: "" },
      deepseek: { baseUrl: "", model: "" },
      openai: { baseUrl: "", model: "" },
      openaiCompatible: { baseUrl: "", model: "" },
    },
    integrations: {
      osrmBaseUrl: "",
    },
    map: {
      basemap: "osm",
    },
    secretInputs: {
      "llm.anthropic.apiKey": "",
      "llm.deepseek.apiKey": "",
      "llm.openai.apiKey": "",
      "llm.openaiCompatible.apiKey": "",
      "integrations.tavilyApiKey": "",
      "integrations.amapApiKey": "",
    },
  };
}

function configToForm(config: MaskedConfig): FormState {
  return {
    llm: {
      provider: config.llm.provider,
      anthropic: { baseUrl: config.llm.anthropic.baseUrl, model: config.llm.anthropic.model },
      deepseek: { baseUrl: config.llm.deepseek.baseUrl, model: config.llm.deepseek.model },
      openai: { baseUrl: config.llm.openai.baseUrl, model: config.llm.openai.model },
      openaiCompatible: {
        baseUrl: config.llm.openaiCompatible.baseUrl,
        model: config.llm.openaiCompatible.model,
      },
    },
    integrations: {
      osrmBaseUrl: config.integrations.osrmBaseUrl,
    },
    map: {
      basemap: config.map?.basemap === "amap" ? "amap" : "osm",
    },
    secretInputs: {
      "llm.anthropic.apiKey": "",
      "llm.deepseek.apiKey": "",
      "llm.openai.apiKey": "",
      "llm.openaiCompatible.apiKey": "",
      "integrations.tavilyApiKey": "",
      "integrations.amapApiKey": "",
    },
  };
}

export default function SettingsPage() {
  const [form, setForm] = useState<FormState>(() => emptyForm());
  const [current, setCurrent] = useState<MaskedConfig | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<
    | { tone: "success" | "error"; text: string }
    | null
  >(null);

  const loadConfig = useCallback(async () => {
    setIsLoading(true);
    try {
      const response = await fetch("/api/config", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`读取配置失败（${response.status}）`);
      }
      const data = (await response.json()) as { config: MaskedConfig };
      setCurrent(data.config);
      setForm(configToForm(data.config));
    } catch (error) {
      setSaveMessage({ tone: "error", text: (error as Error).message });
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    // 初始加载配置；setState 在异步回调里发生，不会触发 cascading render。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadConfig();
  }, [loadConfig]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsSaving(true);
    setSaveMessage(null);

    if (form.map.basemap === "amap") {
      const newKey = form.secretInputs["integrations.amapApiKey"].trim();
      const hasSavedKey = current?.integrations.amapApiKey?.configured;
      if (!hasSavedKey && !newKey) {
        setSaveMessage({
          tone: "error",
          text: "已选择「高德地图」，请先填写高德 Web 服务 API Key，或改选 OpenStreetMap。",
        });
        setIsSaving(false);
        return;
      }
    }

    try {
      const providerKey = form.llm.provider;
      // 仅提交当前选中 provider 的字段 + provider 本身，避免把其它表单里残留的空字符串写进 overrides。
      const providerPayload: Record<string, unknown> = {};
      const providerForm =
        providerKey === "openai-compatible"
          ? form.llm.openaiCompatible
          : form.llm[providerKey];
      if (providerForm.baseUrl.length > 0) {
        providerPayload.baseUrl = providerForm.baseUrl;
      }
      if (providerForm.model.length > 0) {
        providerPayload.model = providerForm.model;
      }
      const providerConfigKey =
        providerKey === "openai-compatible" ? "openaiCompatible" : providerKey;
      const secretKey = `llm.${providerConfigKey}.apiKey` as SecretField;
      if (form.secretInputs[secretKey].length > 0) {
        providerPayload.apiKey = form.secretInputs[secretKey];
      }

      const integrationsPayload: Record<string, unknown> = {
        osrmBaseUrl: form.integrations.osrmBaseUrl,
      };
      if (form.secretInputs["integrations.tavilyApiKey"].length > 0) {
        integrationsPayload.tavilyApiKey = form.secretInputs["integrations.tavilyApiKey"];
      }
      if (form.secretInputs["integrations.amapApiKey"].length > 0) {
        integrationsPayload.amapApiKey = form.secretInputs["integrations.amapApiKey"];
      }

      const payload: Record<string, unknown> = {
        llm: {
          provider: providerKey,
          [providerConfigKey]: providerPayload,
        },
        integrations: integrationsPayload,
        map: {
          basemap: form.map.basemap,
        },
      };

      const response = await fetch("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err?.message || `保存失败（${response.status}）`);
      }

      const data = (await response.json()) as { config: MaskedConfig };
      setCurrent(data.config);
      setForm(configToForm(data.config));
      setSaveMessage({ tone: "success", text: "已保存。部分配置将在下次请求时生效。" });
    } catch (error) {
      setSaveMessage({ tone: "error", text: (error as Error).message });
    } finally {
      setIsSaving(false);
    }
  }

  function handleClearSecret(field: SecretField) {
    void (async () => {
      setIsSaving(true);
      setSaveMessage(null);
      try {
        let payload: Record<string, unknown> = buildClearPayload(field);
        if (field === "integrations.amapApiKey" && form.map.basemap === "amap") {
          payload = { ...payload, map: { basemap: "osm" } };
        }
        const response = await fetch("/api/config", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!response.ok) {
          const err = await response.json().catch(() => ({}));
          throw new Error(err?.message || "清除失败");
        }
        const data = (await response.json()) as { config: MaskedConfig };
        setCurrent(data.config);
        setForm(configToForm(data.config));
        setSaveMessage({
          tone: "success",
          text:
            field === "integrations.amapApiKey" && form.map.basemap === "amap"
              ? "已清除高德 Key，并已自动将地图切换为 OpenStreetMap。"
              : "已清除该密钥。",
        });
      } catch (error) {
        setSaveMessage({ tone: "error", text: (error as Error).message });
      } finally {
        setIsSaving(false);
      }
    })();
  }

  const selected = form.llm.provider;

  return (
    <main className="settings-shell">
      <header className="settings-header">
        <div>
          <p className="panel-eyebrow">Settings</p>
          <h1>配置中心</h1>
          <p className="settings-subtitle">
            保存后写入 <code>data/runtime-config.json</code>，并与环境变量合并。请先选择<strong>地图</strong>（高德需
            Key）；再配置 LLM、OSRM 等。
            <span className="settings-subtitle-hint">
              鼠标悬停字段标题可查看说明。选中 LLM Provider 后，才会展开对应 Key / Base URL / Model。
            </span>
          </p>
        </div>
        <div className="settings-actions">
          <Link className="settings-link" href="/">
            返回首页
          </Link>
          <Link className="settings-link" href="/workspace">
            进入工作台
          </Link>
        </div>
      </header>

      {isLoading ? (
        <div className="settings-loading">正在读取当前配置...</div>
      ) : (
        <form className="settings-form" onSubmit={handleSubmit}>
          <section className="settings-section">
            <div className="settings-section-heading">
              <h2>大模型 / LLM</h2>
              <p>
                先选择 Provider。切换后，下方只会呈现该 Provider 的配置字段；其它 Provider 的已保存值会保留在服务端，不会被清空。
              </p>
            </div>

            <label className="settings-field">
              <FieldLabel tip={FIELD_HELP.provider.title}>默认 Provider</FieldLabel>
              <select
                title={FIELD_HELP.provider.title}
                value={selected}
                onChange={(event) =>
                  setForm((prev) => ({
                    ...prev,
                    llm: {
                      ...prev.llm,
                      provider: event.target.value as ProviderName,
                    },
                  }))
                }
              >
                {(Object.keys(PROVIDER_LABEL) as ProviderName[]).map((p) => (
                  <option key={p} value={p}>
                    {PROVIDER_LABEL[p]}
                  </option>
                ))}
              </select>
              <small className="settings-field-desc">{FIELD_HELP.provider.description}</small>
            </label>

            {selected === "anthropic" ? (
              <AnthropicProviderSection
                apiKeyMasked={current?.llm.anthropic.apiKey}
                form={form}
                setForm={setForm}
                onClearSecret={handleClearSecret}
              />
            ) : null}

            {selected === "deepseek" ? (
              <LlmProviderSection
                title="DeepSeek"
                apiKeyField="llm.deepseek.apiKey"
                apiKeyMasked={current?.llm.deepseek.apiKey}
                form={form}
                setForm={setForm}
                path={["llm", "deepseek"]}
                onClearSecret={handleClearSecret}
                help={FIELD_HELP.deepseek}
              />
            ) : null}

            {selected === "openai" ? (
              <LlmProviderSection
                title="OpenAI"
                apiKeyField="llm.openai.apiKey"
                apiKeyMasked={current?.llm.openai.apiKey}
                form={form}
                setForm={setForm}
                path={["llm", "openai"]}
                onClearSecret={handleClearSecret}
                help={FIELD_HELP.openai}
              />
            ) : null}

            {selected === "openai-compatible" ? (
              <LlmProviderSection
                title="OpenAI 兼容（自托管）"
                apiKeyField="llm.openaiCompatible.apiKey"
                apiKeyMasked={current?.llm.openaiCompatible.apiKey}
                form={form}
                setForm={setForm}
                path={["llm", "openaiCompatible"]}
                onClearSecret={handleClearSecret}
                help={FIELD_HELP.openaiCompatible}
              />
            ) : null}
          </section>

          <section className="settings-section">
            <div className="settings-section-heading">
              <h2>地图与路径规划</h2>
              <p>
                先选择底图：<strong>高德</strong>时工作台使用高德瓦片，且国内驾车/步行/骑行/公交等优先走高德路径规划（须填写下方
                Key）；<strong>OpenStreetMap</strong> 为免费底图，路径由 OSRM 负责。
              </p>
            </div>
            <fieldset className="settings-field">
              <legend className="settings-field-label">
                <FieldLabel tip={FIELD_HELP.mapBasemap.title}>地图选择</FieldLabel>
              </legend>
              <div className="settings-radio-row">
                <label className="settings-radio">
                  <input
                    type="radio"
                    name="mapBasemap"
                    value="amap"
                    checked={form.map.basemap === "amap"}
                    onChange={() =>
                      setForm((prev) => ({ ...prev, map: { ...prev.map, basemap: "amap" } }))
                    }
                  />
                  <span>高德地图（须配置 Web 服务 Key）</span>
                </label>
                <label className="settings-radio">
                  <input
                    type="radio"
                    name="mapBasemap"
                    value="osm"
                    checked={form.map.basemap === "osm"}
                    onChange={() =>
                      setForm((prev) => ({ ...prev, map: { ...prev.map, basemap: "osm" } }))
                    }
                  />
                  <span>OpenStreetMap（免费）</span>
                </label>
              </div>
              <small className="settings-field-desc">{FIELD_HELP.mapBasemap.description}</small>
            </fieldset>
            <SecretInput
              label="高德 Web 服务 API Key"
              field="integrations.amapApiKey"
              masked={current?.integrations.amapApiKey}
              form={form}
              setForm={setForm}
              onClear={handleClearSecret}
              help={FIELD_HELP.amapApiKey}
            />
            {form.map.basemap === "amap" ? (
              <p className="settings-field-desc">已选高德地图：必须填写有效 Key 后才能保存；底图与路径规划均走高德。</p>
            ) : (
              <p className="settings-field-desc">已选 OSM：可不填 Key；若填写，对话中仍可使用高德 POI 等能力。</p>
            )}
          </section>

          <section className="settings-section">
            <div className="settings-section-heading">
              <h2>OSRM 路径服务</h2>
              <p>
                在地图选择为 <strong>OpenStreetMap</strong> 时，驾车/步行/骑行路径由此服务计算；选择高德时仅作高德失败后的回退。
                公交/高铁/地铁/飞机仍按服务端规则估算或走高德换乘。
              </p>
            </div>
            <label className="settings-field">
              <FieldLabel tip={FIELD_HELP.osrmBaseUrl.title}>OSRM Base URL</FieldLabel>
              <input
                type="text"
                title={FIELD_HELP.osrmBaseUrl.title}
                value={form.integrations.osrmBaseUrl}
                onChange={(event) =>
                  setForm((prev) => ({
                    ...prev,
                    integrations: { ...prev.integrations, osrmBaseUrl: event.target.value },
                  }))
                }
                placeholder="https://router.project-osrm.org"
              />
              <small className="settings-field-desc">{FIELD_HELP.osrmBaseUrl.description}</small>
            </label>
          </section>

          <section className="settings-section">
            <div className="settings-section-heading">
              <h2>网络搜索 (Tavily)</h2>
              <p>
                配置后，Agent 会在需要实时信息（如目的地天气、景点开放时间、突发新闻等）时自主调用 Tavily 联网搜索；未配置则隐藏该工具，模型会回退为 “待确认/待校验”。
              </p>
            </div>
            <SecretInput
              label="Tavily API Key"
              field="integrations.tavilyApiKey"
              masked={current?.integrations.tavilyApiKey}
              form={form}
              setForm={setForm}
              onClear={handleClearSecret}
              help={FIELD_HELP.tavilyApiKey}
            />
          </section>

          <footer className="settings-footer">
            <div>
              {saveMessage ? (
                <p className={`settings-message settings-message-${saveMessage.tone}`}>
                  {saveMessage.text}
                </p>
              ) : null}
            </div>
            <div className="settings-footer-buttons">
              <button
                type="button"
                className="settings-button-ghost"
                onClick={() => void loadConfig()}
                disabled={isSaving}
              >
                重新加载
              </button>
              <button type="submit" className="settings-button-primary" disabled={isSaving}>
                {isSaving ? "保存中..." : "保存配置"}
              </button>
            </div>
          </footer>
        </form>
      )}
    </main>
  );
}

function buildClearPayload(field: SecretField): Record<string, unknown> {
  const parts = field.split(".");
  const root: Record<string, unknown> = {};
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const next: Record<string, unknown> = {};
    cursor[parts[i]] = next;
    cursor = next;
  }
  cursor[parts[parts.length - 1]] = null;
  return root;
}

type FieldHelp = { title: string; description: string };

function AnthropicProviderSection({
  apiKeyMasked,
  form,
  setForm,
  onClearSecret,
}: {
  apiKeyMasked: MaskedSecret | undefined;
  form: FormState;
  setForm: React.Dispatch<React.SetStateAction<FormState>>;
  onClearSecret: (field: SecretField) => void;
}) {
  const provider = form.llm.anthropic;
  const help = FIELD_HELP.anthropic;
  const currentModel =
    provider.model && (ANTHROPIC_MODELS as readonly string[]).includes(provider.model)
      ? provider.model
      : "claude-sonnet-4-5";

  return (
    <fieldset className="settings-provider">
      <legend>Anthropic Claude</legend>
      <SecretInput
        label="API Key"
        field="llm.anthropic.apiKey"
        masked={apiKeyMasked}
        form={form}
        setForm={setForm}
        onClear={onClearSecret}
        help={help.apiKey}
      />
      <div className="settings-field-row">
        <label className="settings-field">
          <FieldLabel tip={help.baseUrl.title}>Base URL</FieldLabel>
          <input
            type="text"
            title={help.baseUrl.title}
            value={provider.baseUrl}
            placeholder="https://api.anthropic.com"
            onChange={(event) =>
              setForm((prev) => ({
                ...prev,
                llm: {
                  ...prev.llm,
                  anthropic: { ...prev.llm.anthropic, baseUrl: event.target.value },
                },
              }))
            }
          />
          <small className="settings-field-desc">{help.baseUrl.description}</small>
        </label>
        <label className="settings-field">
          <FieldLabel tip={help.model.title}>Model</FieldLabel>
          <select
            title={help.model.title}
            value={currentModel}
            onChange={(event) =>
              setForm((prev) => ({
                ...prev,
                llm: {
                  ...prev.llm,
                  anthropic: { ...prev.llm.anthropic, model: event.target.value },
                },
              }))
            }
          >
            {ANTHROPIC_MODELS.map((m) => (
              <option key={m} value={m}>
                {m}
                {m === "claude-sonnet-4-5" ? "（默认）" : ""}
              </option>
            ))}
          </select>
          <small className="settings-field-desc">{help.model.description}</small>
        </label>
      </div>
    </fieldset>
  );
}

function LlmProviderSection({
  title,
  apiKeyField,
  apiKeyMasked,
  form,
  setForm,
  path,
  onClearSecret,
  help,
}: {
  title: string;
  apiKeyField: SecretField;
  apiKeyMasked: MaskedSecret | undefined;
  form: FormState;
  setForm: React.Dispatch<React.SetStateAction<FormState>>;
  path: ["llm", "deepseek" | "openai" | "openaiCompatible"];
  onClearSecret: (field: SecretField) => void;
  help: {
    apiKey: FieldHelp;
    baseUrl: FieldHelp;
    model: FieldHelp;
  };
}) {
  const providerKey = path[1];
  const provider = form.llm[providerKey];
  return (
    <fieldset className="settings-provider">
      <legend>{title}</legend>
      <SecretInput
        label="API Key"
        field={apiKeyField}
        masked={apiKeyMasked}
        form={form}
        setForm={setForm}
        onClear={onClearSecret}
        help={help.apiKey}
      />
      <div className="settings-field-row">
        <label className="settings-field">
          <FieldLabel tip={help.baseUrl.title}>Base URL</FieldLabel>
          <input
            type="text"
            title={help.baseUrl.title}
            value={provider.baseUrl}
            onChange={(event) =>
              setForm((prev) => ({
                ...prev,
                llm: {
                  ...prev.llm,
                  [providerKey]: { ...prev.llm[providerKey], baseUrl: event.target.value },
                },
              }))
            }
          />
          <small className="settings-field-desc">{help.baseUrl.description}</small>
        </label>
        <label className="settings-field">
          <FieldLabel tip={help.model.title}>Model</FieldLabel>
          <input
            type="text"
            title={help.model.title}
            value={provider.model}
            onChange={(event) =>
              setForm((prev) => ({
                ...prev,
                llm: {
                  ...prev.llm,
                  [providerKey]: { ...prev.llm[providerKey], model: event.target.value },
                },
              }))
            }
          />
          <small className="settings-field-desc">{help.model.description}</small>
        </label>
      </div>
    </fieldset>
  );
}

function SecretInput({
  label,
  field,
  masked,
  form,
  setForm,
  onClear,
  help,
}: {
  label: string;
  field: SecretField;
  masked: MaskedSecret | undefined;
  form: FormState;
  setForm: React.Dispatch<React.SetStateAction<FormState>>;
  onClear: (field: SecretField) => void;
  help: FieldHelp;
}) {
  const value = form.secretInputs[field];
  return (
    <label className="settings-field">
      <span className="settings-secret-head">
        <FieldLabel tip={help.title}>{label}</FieldLabel>
        <small className="settings-secret-status">
          {masked?.configured ? `当前：${masked.hint}` : "未配置"}
        </small>
      </span>
      <div className="settings-secret-row">
        <input
          type="password"
          value={value}
          title={help.title}
          placeholder={masked?.configured ? "留空表示保持原值" : "请输入 API Key"}
          autoComplete="new-password"
          onChange={(event) =>
            setForm((prev) => ({
              ...prev,
              secretInputs: { ...prev.secretInputs, [field]: event.target.value },
            }))
          }
        />
        {masked?.configured ? (
          <button
            type="button"
            className="settings-button-ghost settings-button-small"
            onClick={() => onClear(field)}
          >
            清除
          </button>
        ) : null}
      </div>
      <small className="settings-field-desc">{help.description}</small>
    </label>
  );
}
