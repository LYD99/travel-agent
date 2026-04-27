"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

type LlmReadiness = "unknown" | "ready" | "missing";

export default function HomePage() {
  const [readiness, setReadiness] = useState<LlmReadiness>("unknown");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/config", { cache: "no-store" });
        if (!response.ok) throw new Error("bad response");
        const data = (await response.json()) as {
          config: {
            llm: {
              provider: "anthropic" | "deepseek" | "openai" | "openai-compatible";
              anthropic: { apiKey: { configured: boolean }; baseUrl: string; model: string };
              deepseek: { apiKey: { configured: boolean } };
              openai: { apiKey: { configured: boolean } };
              openaiCompatible: { apiKey: { configured: boolean }; baseUrl: string };
            };
          };
        };
        if (cancelled) return;
        const { provider } = data.config.llm;
        const ready =
          provider === "anthropic"
            ? data.config.llm.anthropic.apiKey.configured &&
              data.config.llm.anthropic.baseUrl.length > 0 &&
              data.config.llm.anthropic.model.length > 0
            : provider === "deepseek"
              ? data.config.llm.deepseek.apiKey.configured
              : provider === "openai"
                ? data.config.llm.openai.apiKey.configured
                : data.config.llm.openaiCompatible.apiKey.configured &&
                  data.config.llm.openaiCompatible.baseUrl.length > 0;
        setReadiness(ready ? "ready" : "missing");
      } catch {
        if (!cancelled) setReadiness("missing");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="home-shell">
      <div className="home-backdrop" aria-hidden />
      <section className="hero-card">
        <p className="eyebrow">Travel Agent</p>
        <h1>
          把行程
          <span className="hero-title-accent">画在地图上</span>
        </h1>
        <p className="hero-copy">
          会话、路线与方案在同一界面联动：用自然语言改需求，右侧行程与地图即时同步。
        </p>
        <div className="hero-actions">
          <Link className="hero-cta-primary" href="/workspace">
            进入工作台
          </Link>
          <Link className="hero-cta-secondary" href="/settings">
            配置中心
          </Link>
          {readiness !== "unknown" ? (
            <span
              className={`hero-ready-pill${readiness === "ready" ? " is-ready" : " is-warn"}`}
              title={
                readiness === "ready"
                  ? "当前 Provider 已配置 API Key"
                  : "请先进入配置中心填入 API Key"
              }
            >
              <span className="hero-ready-dot" />
              {readiness === "ready" ? "LLM 已就绪" : "LLM 尚未配置"}
            </span>
          ) : null}
        </div>
        <p className="hero-meta">LLM 生成 · 真实地图 · OSRM 路径</p>
      </section>
    </main>
  );
}
