"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import {
  confirmPlanLocations,
  createSession,
  deleteSession,
  getSessionSnapshot,
  listSessions,
  mutatePlanStops,
  reopenPlanLocations,
  refreshAllStopLocations,
  refreshStopLocation,
  renameSession,
  reorderPlanStops,
  runPlanRoutePlanning,
  sendMessage,
  streamConversation,
} from "@/features/workspace/api";
import type {
  ChatMessage,
  ConversationSession,
  EditableStopDraft,
  PoiApplyPayload,
  StreamEvent,
  TrafficProfile,
} from "@/features/workspace/types";

function upsertMessage(
  messages: ChatMessage[],
  nextMessage: ChatMessage,
): ChatMessage[] {
  const currentIndex = messages.findIndex((message) => message.id === nextMessage.id);
  if (currentIndex === -1) {
    return [...messages, nextMessage].sort((left, right) => left.seq - right.seq);
  }

  const copy = [...messages];
  copy[currentIndex] = nextMessage;
  return copy.sort((left, right) => left.seq - right.seq);
}

function applyStreamEvent(
  messages: ChatMessage[],
  event: StreamEvent,
): ChatMessage[] {
  if (event.type === "assistant_delta" || event.type === "assistant_segment") {
    const messageId = `assistant-${event.seq}`;
    const existing = messages.find((message) => message.id === messageId);
    const content =
      event.type === "assistant_delta" && existing
        ? `${existing.content}${event.content}`
        : event.content;

    return upsertMessage(messages, {
      id: messageId,
      role: "assistant",
      content,
      seq: event.seq,
      chunkIndex: event.chunkIndex,
      status: event.type === "assistant_segment" ? "complete" : "streaming",
    });
  }

  if (event.type === "tool_call") {
    if (!event.toolCallId) {
      return upsertMessage(messages, {
        id: `tool-call-${event.seq}`,
        role: "assistant",
        toolName: event.toolName,
        content: event.summary,
        seq: event.seq,
        chunkIndex: event.chunkIndex,
        status: "complete",
      });
    }
    return upsertMessage(messages, {
      id: `tool-run-${event.toolCallId}`,
      role: "assistant",
      content: "",
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      toolSummary: event.summary,
      toolRunStatus: "running",
      seq: event.seq,
      chunkIndex: event.chunkIndex,
      status: "streaming",
    });
  }

  if (event.type === "tool_result") {
    if (!event.toolCallId) {
      return upsertMessage(messages, {
        id: `tool-result-${event.seq}`,
        role: "tool",
        toolName: event.toolName,
        content: event.summary,
        seq: event.seq,
        chunkIndex: event.chunkIndex,
        status: "complete",
      });
    }
    const messageId = `tool-run-${event.toolCallId}`;
    const existing = messages.find((m) => m.id === messageId);
    const isError =
      /失败|工具失败|Tool execution failed/i.test(event.summary) ||
      /失败：/.test(event.summary);
    return upsertMessage(messages, {
      id: messageId,
      role: "assistant",
      content: "",
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      toolSummary: existing?.toolSummary ?? event.summary,
      toolResultSummary: event.summary,
      toolRunStatus: isError ? "error" : "success",
      seq: existing ? Math.min(existing.seq, event.seq) : event.seq,
      chunkIndex: event.chunkIndex,
      status: isError ? "error" : "complete",
    });
  }

  if (event.type === "error") {
    return upsertMessage(messages, {
      id: `assistant-error-${event.seq}`,
      role: "assistant",
      content: event.message,
      seq: event.seq,
      chunkIndex: event.chunkIndex,
      status: "error",
    });
  }

  if (event.type === "done") {
    return messages.map((message) =>
      message.status === "streaming"
        ? {
            ...message,
            status: "complete",
          }
        : message,
    );
  }

  return messages;
}

export function useWorkspace() {
  const [sessions, setSessions] = useState<ConversationSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [draft, setDraft] = useState("");
  const [isHydrating, setIsHydrating] = useState(true);
  const [transportState, setTransportState] = useState<
    "idle" | "connecting" | "streaming" | "synced" | "error"
  >("idle");
  const [isReorderingPlan, setIsReorderingPlan] = useState(false);
  const [isMutatingStops, setIsMutatingStops] = useState(false);
  const [isComputingRoutes, setIsComputingRoutes] = useState(false);
  const [isConfirmingLocations, setIsConfirmingLocations] = useState(false);
  const [reorderError, setReorderError] = useState<string | null>(null);
  const [defaultTrafficProfile, setDefaultTrafficProfile] =
    useState<TrafficProfile>("driving");

  useEffect(() => {
    let cancelled = false;
    fetch("/api/config/map")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { workspace?: { defaultTrafficProfile?: TrafficProfile } } | null) => {
        if (!cancelled && data?.workspace?.defaultTrafficProfile) {
          setDefaultTrafficProfile(data.workspace.defaultTrafficProfile);
        }
      })
      .catch(() => {
        /* keep local default */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function hydrate() {
      const nextSessions = await listSessions();
      if (cancelled) {
        return;
      }

      setSessions(nextSessions);
      setActiveSessionId(nextSessions[0]?.id ?? "");
      setIsHydrating(false);
    }

    void hydrate();

    return () => {
      cancelled = true;
    };
  }, []);

  const activeSession = useMemo(
    () => sessions.find((session) => session.id === activeSessionId) ?? null,
    [activeSessionId, sessions],
  );

  const patchSession = useCallback(
    (sessionId: string, updater: (session: ConversationSession) => ConversationSession) => {
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId ? updater(session) : session,
        ),
      );
    },
    [],
  );

  const handleCreateSession = useCallback(async () => {
    const session = await createSession();
    setSessions((current) => [session, ...current]);
    setActiveSessionId(session.id);
    setTransportState("idle");
  }, []);

  const handleRenameSession = useCallback(
    async (sessionId: string, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) {
        return;
      }

      const ok = await renameSession(sessionId, trimmed);
      if (!ok) {
        return;
      }

      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId ? { ...session, title: trimmed } : session,
        ),
      );
    },
    [],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      const ok = await deleteSession(sessionId);
      if (!ok) {
        return;
      }

      setSessions((current) => {
        const remaining = current.filter((session) => session.id !== sessionId);
        if (activeSessionId === sessionId) {
          setActiveSessionId(remaining[0]?.id ?? "");
          setTransportState("idle");
        }
        return remaining;
      });
    },
    [activeSessionId],
  );

  const handleSendMessage = useCallback(async () => {
    if (!activeSession || !draft.trim()) {
      return;
    }

    const trimmed = draft.trim();
    setDraft("");
    setTransportState("connecting");

    patchSession(activeSession.id, (session) => ({
      ...session,
      updatedAt: "刚刚",
      status: "streaming",
      messages: upsertMessage(session.messages, {
        id: `user-${Date.now()}`,
        role: "user",
        content: trimmed,
        seq: Math.max(0, ...session.messages.map((message) => message.seq)) + 1,
        status: "complete",
      }),
    }));

    try {
      const result = await sendMessage({
        sessionId: activeSession.id,
        content: trimmed,
      });

      setTransportState(result.streamUrl ? "streaming" : "error");

      const sessionId = activeSession.id;

      const flushStreamBatch = (batch: StreamEvent[]) => {
        if (batch.length === 0) {
          return;
        }

        const last = batch[batch.length - 1];
        flushSync(() => {
          patchSession(sessionId, (session) => {
            let msgs = session.messages;
            for (const ev of batch) {
              msgs = applyStreamEvent(msgs, ev);
            }
            return {
              ...session,
              updatedAt: "刚刚",
              status:
                last.type === "done"
                  ? "idle"
                  : last.type === "error"
                    ? "error"
                    : "streaming",
              messages: msgs,
            };
          });
        });

        if (batch.some((e) => e.type === "done")) {
          setTransportState("synced");
          void getSessionSnapshot(sessionId).then((snapshot) => {
            if (!snapshot) {
              return;
            }

            patchSession(sessionId, () => snapshot);
          });
        }

        if (batch.some((e) => e.type === "error")) {
          setTransportState("error");
        }
      };

      const pending: StreamEvent[] = [];
      let streamFlushScheduled = false;

      for await (const event of streamConversation(result.streamUrl)) {
        pending.push(event);
        if (!streamFlushScheduled) {
          streamFlushScheduled = true;
          queueMicrotask(() => {
            streamFlushScheduled = false;
            const batch = pending.splice(0);
            flushStreamBatch(batch);
          });
        }
      }

      await Promise.resolve();
      if (pending.length > 0) {
        flushStreamBatch(pending.splice(0));
      }
    } catch {
      setTransportState("error");
      patchSession(activeSession.id, (session) => ({
        ...session,
        status: "error",
        messages: upsertMessage(session.messages, {
          id: `local-error-${Date.now()}`,
          role: "assistant",
          content: "消息发送失败，请检查网络或在 /settings 确认 LLM 配置后重试。",
          seq: Math.max(0, ...session.messages.map((message) => message.seq)) + 1,
          status: "error",
        }),
      }));
    }
  }, [activeSession, draft, patchSession]);

  const handleReorderStops = useCallback(
    async (
      dayId: string,
      orderedStopIds: string[],
      profile?: TrafficProfile,
      legProfilesOverride?: Array<TrafficProfile | null>,
    ) => {
      if (!activeSession) {
        return;
      }

      setIsReorderingPlan(true);
      setReorderError(null);

      try {
        const activeDay = activeSession.plan.days.find((day) => day.id === dayId);
        const coordinatesByStopId = Object.fromEntries(
          (activeDay?.stops ?? [])
            .filter(
              (stop): stop is typeof stop & { location: { latitude: number; longitude: number } } =>
                Boolean(stop.location),
            )
            .map((stop) => [
              stop.id,
              {
                latitude: stop.location.latitude,
                longitude: stop.location.longitude,
              },
            ]),
        );

        let legProfiles = legProfilesOverride;
        if (!legProfiles && activeDay?.routeMeta?.legs?.length) {
          const originalIdOrder = activeDay.stops.map((stop) => stop.id);
          const legByFromId = new Map<string, TrafficProfile>();
          activeDay.routeMeta.legs.forEach((leg) => {
            const fromId = originalIdOrder[leg.fromIndex];
            if (fromId && leg.profile) {
              legByFromId.set(fromId, leg.profile);
            }
          });

          legProfiles = orderedStopIds
            .slice(0, -1)
            .map((fromId) => legByFromId.get(fromId) ?? null);
        }

        const nextPlan = await reorderPlanStops({
          planId: activeSession.plan.id,
          dayId,
          orderedStopIds,
          coordinatesByStopId:
            Object.keys(coordinatesByStopId).length > 0 ? coordinatesByStopId : undefined,
          profile: profile ?? defaultTrafficProfile,
          legProfiles,
        });

        patchSession(activeSession.id, (session) => ({
          ...session,
          updatedAt: "刚刚",
          plan: nextPlan,
        }));
      } catch {
        setReorderError("路线重排失败，请稍后重试。");
      } finally {
        setIsReorderingPlan(false);
      }
    },
    [activeSession, patchSession, defaultTrafficProfile],
  );

  const handleUpdateLegProfile = useCallback(
    async (dayId: string, legIndex: number, legProfile: TrafficProfile) => {
      if (!activeSession) {
        return;
      }

      const day = activeSession.plan.days.find((item) => item.id === dayId);
      if (!day) {
        return;
      }

      const legCount = Math.max(0, day.stops.length - 1);
      if (legIndex < 0 || legIndex >= legCount) {
        return;
      }

      const currentLegProfiles: Array<TrafficProfile | null> = Array.from(
        { length: legCount },
        (_, index) =>
          day.routeMeta?.legs?.[index]?.profile ??
          day.routeMeta?.profile ??
          defaultTrafficProfile ??
          null,
      );

      currentLegProfiles[legIndex] = legProfile;

      await handleReorderStops(
        dayId,
        day.stops.map((stop) => stop.id),
        day.routeMeta?.profile ?? defaultTrafficProfile,
        currentLegProfiles,
      );
    },
    [activeSession, handleReorderStops, defaultTrafficProfile],
  );

  const handleInsertStop = useCallback(
    async (dayId: string, stop: EditableStopDraft, targetStopId?: string) => {
      if (!activeSession) {
        return;
      }

      setIsMutatingStops(true);
      setReorderError(null);

      try {
        const nextPlan = await mutatePlanStops({
          planId: activeSession.plan.id,
          dayId,
          action: "insert",
          targetStopId,
          stop,
        });

        patchSession(activeSession.id, (session) => ({
          ...session,
          updatedAt: "刚刚",
          plan: nextPlan,
        }));
      } catch {
        setReorderError("插入点位失败，请稍后重试。");
      } finally {
        setIsMutatingStops(false);
      }
    },
    [activeSession, patchSession],
  );

  const handleRemoveStop = useCallback(
    async (dayId: string, stopId: string) => {
      if (!activeSession) {
        return;
      }

      setIsMutatingStops(true);
      setReorderError(null);

      try {
        const nextPlan = await mutatePlanStops({
          planId: activeSession.plan.id,
          dayId,
          action: "remove",
          stopId,
        });

        patchSession(activeSession.id, (session) => ({
          ...session,
          updatedAt: "刚刚",
          plan: nextPlan,
        }));
      } catch {
        setReorderError("删除点位失败，请稍后重试。");
      } finally {
        setIsMutatingStops(false);
      }
    },
    [activeSession, patchSession],
  );

  const handleUpdateStop = useCallback(
    async (dayId: string, stopId: string, stop: EditableStopDraft) => {
      if (!activeSession) {
        return;
      }

      setIsMutatingStops(true);
      setReorderError(null);

      try {
        const nextPlan = await mutatePlanStops({
          planId: activeSession.plan.id,
          dayId,
          action: "update",
          stopId,
          stop,
        });

        patchSession(activeSession.id, (session) => ({
          ...session,
          updatedAt: "刚刚",
          plan: nextPlan,
        }));
      } catch {
        setReorderError("更新点位失败，请稍后重试。");
      } finally {
        setIsMutatingStops(false);
      }
    },
    [activeSession, patchSession],
  );

  const handleMoveStop = useCallback(
    async (dayId: string, stopId: string, targetDayId: string) => {
      if (!activeSession || !targetDayId || targetDayId === dayId) {
        return;
      }

      setIsMutatingStops(true);
      setReorderError(null);

      try {
        const nextPlan = await mutatePlanStops({
          planId: activeSession.plan.id,
          dayId,
          action: "move",
          stopId,
          targetDayId,
        });

        patchSession(activeSession.id, (session) => ({
          ...session,
          updatedAt: "刚刚",
          plan: nextPlan,
        }));
      } catch {
        setReorderError("跨天移动点位失败，请稍后重试。");
      } finally {
        setIsMutatingStops(false);
      }
    },
    [activeSession, patchSession],
  );

  const handleConfirmLocationPlan = useCallback(async () => {
    if (!activeSession || activeSession.plan.id === "plan-empty") {
      return;
    }

    setIsConfirmingLocations(true);
    setReorderError(null);

    try {
      const nextPlan = await confirmPlanLocations(activeSession.plan.id);
      patchSession(activeSession.id, (session) => ({
        ...session,
        updatedAt: "刚刚",
        plan: nextPlan,
      }));
    } catch {
      setReorderError("确认地点方案失败，请稍后重试。");
    } finally {
      setIsConfirmingLocations(false);
    }
  }, [activeSession, patchSession]);

  const handleReopenLocationPlan = useCallback(async () => {
    if (!activeSession) {
      return;
    }

    setIsConfirmingLocations(true);
    setReorderError(null);

    try {
      const nextPlan = await reopenPlanLocations(activeSession.plan.id);
      patchSession(activeSession.id, (session) => ({
        ...session,
        updatedAt: "刚刚",
        plan: nextPlan,
      }));
    } catch {
      setReorderError("返回地点方案失败，请稍后重试。");
    } finally {
      setIsConfirmingLocations(false);
    }
  }, [activeSession, patchSession]);

  const handleComputeRoutes = useCallback(async () => {
    if (!activeSession) {
      return;
    }

    setIsComputingRoutes(true);
    setReorderError(null);

    try {
      const nextPlan = await runPlanRoutePlanning(activeSession.plan.id);
      patchSession(activeSession.id, (session) => ({
        ...session,
        updatedAt: "刚刚",
        plan: nextPlan,
      }));
    } catch {
      setReorderError("生成路线规划失败，请确认已点击「确认地点方案」或稍后重试。");
    } finally {
      setIsComputingRoutes(false);
    }
  }, [activeSession, patchSession]);

  const handleApplyPoi = useCallback(
    async (payload: {
      dayId: string;
      stopId?: string;
      targetStopId?: string;
      poi: PoiApplyPayload;
    }) => {
      if (!activeSession) {
        return;
      }

      setIsMutatingStops(true);
      setReorderError(null);

      try {
        const nextPlan = await mutatePlanStops({
          planId: activeSession.plan.id,
          dayId: payload.dayId,
          action: "apply_poi",
          stopId: payload.stopId,
          targetStopId: payload.targetStopId,
          poi: payload.poi,
        });

        patchSession(activeSession.id, (session) => ({
          ...session,
          updatedAt: "刚刚",
          plan: nextPlan,
        }));
      } catch {
        setReorderError("写入搜索地点失败，请稍后重试。");
      } finally {
        setIsMutatingStops(false);
      }
    },
    [activeSession, patchSession],
  );

  const handleRefreshStopLocation = useCallback(
    async (dayId: string, stopId: string) => {
      if (!activeSession) {
        return;
      }

      setIsMutatingStops(true);
      setReorderError(null);

      try {
        const nextPlan = await refreshStopLocation(activeSession.plan.id, dayId, stopId);
        patchSession(activeSession.id, (session) => ({
          ...session,
          updatedAt: "刚刚",
          plan: nextPlan,
        }));
      } catch {
        setReorderError("刷新坐标失败，请检查标题或稍后重试。");
      } finally {
        setIsMutatingStops(false);
      }
    },
    [activeSession, patchSession],
  );

  const handleRefreshAllStopLocations = useCallback(async () => {
    if (!activeSession) {
      return;
    }

    setIsMutatingStops(true);
    setReorderError(null);

    try {
      const nextPlan = await refreshAllStopLocations(activeSession.plan.id);
      patchSession(activeSession.id, (session) => ({
        ...session,
        updatedAt: "刚刚",
        plan: nextPlan,
      }));
    } catch {
      setReorderError("全局刷新坐标失败，请稍后重试。");
    } finally {
      setIsMutatingStops(false);
    }
  }, [activeSession, patchSession]);

  return {
    activeSession,
    activeSessionId,
    draft,
    isHydrating,
    isMutatingStops,
    isConfirmingLocations,
    isComputingRoutes,
    isReorderingPlan,
    reorderError,
    sessions,
    defaultTrafficProfile,
    transportState,
    onCreateSession: handleCreateSession,
    onDeleteSession: handleDeleteSession,
    onRenameSession: handleRenameSession,
    onDraftChange: setDraft,
    onInsertStop: handleInsertStop,
    onMoveStop: handleMoveStop,
    onRemoveStop: handleRemoveStop,
    onUpdateStop: handleUpdateStop,
    onUpdateLegProfile: handleUpdateLegProfile,
    onConfirmLocationPlan: handleConfirmLocationPlan,
    onReopenLocationPlan: handleReopenLocationPlan,
    onApplyPoi: handleApplyPoi,
    onComputeRoutes: handleComputeRoutes,
    onRefreshAllStopLocations: handleRefreshAllStopLocations,
    onRefreshStopLocation: handleRefreshStopLocation,
    onReorderStops: handleReorderStops,
    onSelectSession: setActiveSessionId,
    onSendMessage: handleSendMessage,
  };
}
