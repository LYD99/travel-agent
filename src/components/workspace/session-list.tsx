"use client";

import { useState } from "react";
import type { ConversationSession } from "@/features/workspace/types";

type SessionListProps = {
  activeSessionId: string;
  onCreateSession: () => void;
  onDeleteSession: (sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => void;
  onSelectSession: (sessionId: string) => void;
  sessions: ConversationSession[];
};

/** 侧栏窄时避免整段 ISO 时间把卡片撑破 */
function formatSessionListTime(value: string): string {
  const v = value.trim();
  if (!v || v === "刚刚") {
    return v || "刚刚";
  }
  const parsed = Date.parse(v);
  if (!Number.isFinite(parsed)) {
    return v.length > 14 ? `${v.slice(0, 10)}…` : v;
  }
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(parsed));
}

export function SessionList(props: SessionListProps) {
  const {
    activeSessionId,
    onCreateSession,
    onDeleteSession,
    onRenameSession,
    onSelectSession,
    sessions,
  } = props;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");

  function beginEdit(session: ConversationSession) {
    setEditingId(session.id);
    setEditingTitle(session.title);
  }

  function commitEdit(sessionId: string) {
    const title = editingTitle.trim();
    if (title) {
      onRenameSession(sessionId, title);
    }
    setEditingId(null);
    setEditingTitle("");
  }

  return (
    <aside className="workspace-panel session-panel">
      <div className="panel-heading">
        <div>
          <p className="panel-eyebrow">Sessions</p>
          <h2>旅行会话</h2>
        </div>
        <button className="ghost-button" onClick={onCreateSession} type="button">
          新建
        </button>
      </div>

      <div className="session-hero-card">
        <p>行前工作台</p>
        <strong>{sessions.length} 个会话</strong>
        <span>左侧切换主题，中间对话修改，右侧地图和方案同步更新。</span>
      </div>

      <div className="session-list">
        {sessions.map((session) => {
          const isActive = session.id === activeSessionId;
          const isEditing = editingId === session.id;

          return (
            <div
              key={session.id}
              className={`session-card${isActive ? " is-active" : ""}`}
            >
              <button
                className="session-card-main"
                onClick={() => onSelectSession(session.id)}
                type="button"
              >
                <div className="session-card-top">
                  {isEditing ? (
                    <input
                      autoFocus
                      className="session-title-input"
                      onBlur={() => commitEdit(session.id)}
                      onChange={(event) => setEditingTitle(event.target.value)}
                      onClick={(event) => event.stopPropagation()}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitEdit(session.id);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          setEditingId(null);
                          setEditingTitle("");
                        }
                      }}
                      value={editingTitle}
                    />
                  ) : (
                    <strong
                      className="session-card-title"
                      title="双击修改标题"
                      onDoubleClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        beginEdit(session);
                      }}
                    >
                      {session.title}
                    </strong>
                  )}
                  <span className="session-time">{formatSessionListTime(session.updatedAt)}</span>
                </div>
                <p>{session.subtitle}</p>
                <div className="session-card-meta">
                  <span className={`status-dot status-${session.status}`} />
                  <span>{session.status === "streaming" ? "生成中" : "已同步"}</span>
                  {session.unread > 0 ? (
                    <span className="session-badge">{session.unread}</span>
                  ) : null}
                </div>
              </button>
              <div className="session-card-actions">
                <button
                  className="session-action-button"
                  onClick={(event) => {
                    event.stopPropagation();
                    beginEdit(session);
                  }}
                  type="button"
                  title="重命名（也可双击标题）"
                >
                  重命名
                </button>
                <button
                  className="session-action-button is-danger"
                  onClick={(event) => {
                    event.stopPropagation();
                    if (window.confirm(`删除会话「${session.title}」？此操作不可恢复。`)) {
                      onDeleteSession(session.id);
                    }
                  }}
                  type="button"
                  title="删除"
                >
                  删除
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
