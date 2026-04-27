"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ChatPanel } from "@/components/workspace/chat-panel";
import { PlanPanel } from "@/components/workspace/plan-panel";
import { SessionList } from "@/components/workspace/session-list";
import { useWorkspace } from "@/hooks/use-workspace";

type TileConfig = {
  basemap?: "osm" | "amap";
  tileUrl: string;
  tileAttribution: string;
  tileSubdomains: string;
  maxZoom: number;
  defaultCenter: { latitude: number; longitude: number };
  defaultZoom: number;
};

export function WorkspaceScreen() {
  const workspace = useWorkspace();
  const [tileConfig, setTileConfig] = useState<TileConfig | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/config/map")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { map?: TileConfig } | null) => {
        if (!cancelled && data?.map) {
          setTileConfig(data.map);
        }
      })
      .catch(() => {
        /* ignore and fall back to component defaults */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const sessionCount = workspace.sessions.length;
  const planDayCount = workspace.activeSession?.plan.days.length ?? 0;
  const activeDestination = workspace.activeSession?.plan.destination ?? "待生成";

  if (workspace.isHydrating) {
    return (
      <main className="workspace-shell">
        <div className="workspace-loading" role="status" aria-live="polite">
          <span className="workspace-loading-orbit" aria-hidden />
          <p>正在加载工作台</p>
        </div>
      </main>
    );
  }

  return (
    <main className="workspace-shell">
      <header className="workspace-header">
        <div className="workspace-header-copyblock">
          <div className="workspace-header-kicker">
            <p className="panel-eyebrow">Travel Agent Workspace</p>
          </div>
          <h1>地图式旅游规划工作台</h1>
          <p className="workspace-header-copy">
            从自然语言需求到地图化行程，把会话、方案、路线和动态约束放在同一个可编辑界面里。
          </p>
        </div>
        <div className="workspace-header-aside">
          <nav className="workspace-header-links" aria-label="工作台导航">
            <Link className="workspace-settings-link" href="/settings">
              设置
            </Link>
            <Link className="workspace-home-link" href="/">
              返回首页
            </Link>
          </nav>
          <div className="workspace-header-stats">
            <span className="workspace-stat-chip">会话 {sessionCount}</span>
            <span className="workspace-stat-chip">目的地 {activeDestination}</span>
            <span className="workspace-stat-chip">方案 {planDayCount} 天</span>
            <span className={`workspace-stat-chip is-${workspace.transportState}`}>{workspace.transportState}</span>
          </div>
        </div>
      </header>

      <section className="workspace-grid">
        <SessionList
          activeSessionId={workspace.activeSessionId}
          onCreateSession={workspace.onCreateSession}
          onDeleteSession={workspace.onDeleteSession}
          onRenameSession={workspace.onRenameSession}
          onSelectSession={workspace.onSelectSession}
          sessions={workspace.sessions}
        />
        <ChatPanel
          activeSession={workspace.activeSession}
          draft={workspace.draft}
          onDraftChange={workspace.onDraftChange}
          onSendMessage={workspace.onSendMessage}
          transportState={workspace.transportState}
        />
        <PlanPanel
          activeSession={workspace.activeSession}
          isMutatingStops={workspace.isMutatingStops}
          isConfirmingLocations={workspace.isConfirmingLocations}
          isComputingRoutes={workspace.isComputingRoutes}
          isReordering={workspace.isReorderingPlan}
          onInsertStop={workspace.onInsertStop}
          onMoveStop={workspace.onMoveStop}
          onRemoveStop={workspace.onRemoveStop}
          onUpdateStop={workspace.onUpdateStop}
          onUpdateLegProfile={workspace.onUpdateLegProfile}
          onConfirmLocationPlan={workspace.onConfirmLocationPlan}
          onReopenLocationPlan={workspace.onReopenLocationPlan}
          onApplyPoi={workspace.onApplyPoi}
          onComputeRoutes={workspace.onComputeRoutes}
          onRefreshAllStopLocations={workspace.onRefreshAllStopLocations}
          onRefreshStopLocation={workspace.onRefreshStopLocation}
          reorderError={workspace.reorderError}
          onReorderStops={workspace.onReorderStops}
          defaultTrafficProfile={workspace.defaultTrafficProfile}
          tileConfig={tileConfig}
        />
      </section>
    </main>
  );
}
