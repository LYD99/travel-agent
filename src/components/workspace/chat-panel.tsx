"use client";

import { useEffect, useRef } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ChatMessage, ConversationSession } from "@/features/workspace/types";

type ChatPanelProps = {
  activeSession: ConversationSession | null;
  draft: string;
  onDraftChange: (value: string) => void;
  onSendMessage: () => void;
  transportState: "idle" | "connecting" | "streaming" | "synced" | "error";
};

/**
 * 针对 Agent 流式输出的 Markdown 渲染配置。
 * - 链接强制 target=_blank
 * - 代码块/表格等走 GFM
 * - 降级一下标题字号，避免在小气泡里显得突兀
 */
const MARKDOWN_COMPONENTS: Components = {
  a: ({ children, ...props }) => (
    <a {...props} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
};

const TOOL_DISPLAY: Record<string, string> = {
  create_trip_plan: "行程方案",
  web_search: "联网搜索",
  amap_poi_search: "地点检索",
};

function MessageContent({ message }: { message: ChatMessage }) {
  // 工具消息通常是 JSON / 结构化字符串，直接保留原文更可读；
  // 流式 streaming 态且内容为空时不要渲染 ReactMarkdown，避免闪烁。
  if (message.role === "tool") {
    return <p className="message-plain">{message.content}</p>;
  }
  if (!message.content) {
    return <p className="message-plain" aria-hidden />;
  }
  return (
    <div className="message-markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS}>
        {message.content}
      </ReactMarkdown>
    </div>
  );
}

function ToolRunDots() {
  return (
    <span className="tool-run-dots" aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

function ToolRunCard({ message }: { message: ChatMessage }) {
  const label =
    (message.toolName && TOOL_DISPLAY[message.toolName]) ?? message.toolName ?? "工具";
  const status = message.toolRunStatus ?? "running";
  const statusLabel =
    status === "running" ? "进行中" : status === "error" ? "未成功" : "已完成";

  return (
    <article className="message-row role-assistant tool-run-row">
      <div className="message-meta message-meta-plain">
        <span>助手</span>
      </div>
      <div className={`tool-run-card tool-run-status-${status}`}>
        <div className="tool-run-card-body">
          <header className="tool-run-head">
            <div className="tool-run-head-main">
              <span className="tool-run-kicker">工具</span>
              <h3 className="tool-run-title">{label}</h3>
            </div>
            <div className={`tool-run-tag tool-run-tag-${status}`}>
              {status === "running" ? <ToolRunDots /> : null}
              <span>{statusLabel}</span>
            </div>
          </header>
          {message.toolSummary ? <p className="tool-run-desc">{message.toolSummary}</p> : null}
          {message.toolResultSummary && status !== "running" ? (
            <p className="tool-run-outcome">{message.toolResultSummary}</p>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function MessageBubble({ message }: { message: ChatMessage }) {
  const roleLabel =
    message.role === "user" ? "你" : message.role === "tool" ? "工具" : "助手";

  if (message.id.startsWith("tool-run-")) {
    return <ToolRunCard message={message} />;
  }

  return (
    <article className={`message-row role-${message.role}`}>
      <div className="message-meta message-meta-plain">
        <span>{roleLabel}</span>
      </div>
      <div className={`message-bubble status-${message.status}`}>
        {message.toolName ? <p className="tool-name">{message.toolName}</p> : null}
        <MessageContent message={message} />
      </div>
    </article>
  );
}

export function ChatPanel(props: ChatPanelProps) {
  const { activeSession, draft, onDraftChange, onSendMessage, transportState } = props;
  const viewportRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }

    viewport.scrollTop = viewport.scrollHeight;
  }, [activeSession?.messages]);

  if (!activeSession) {
    return (
      <section className="workspace-panel chat-panel">
        <div className="empty-state">当前没有可用会话。</div>
      </section>
    );
  }

  return (
    <section className="workspace-panel chat-panel">
      <div className="panel-heading">
        <div>
          <p className="panel-eyebrow">Conversation</p>
          <h2>{activeSession.title}</h2>
          <p className="chat-subtitle">围绕当前需求继续补充偏好、删减点位或直接要求重排预算和节奏。</p>
        </div>
        <div className={`transport-chip transport-${transportState}`}>
          {transportState === "idle" && "就绪"}
          {transportState === "connecting" && "连接中"}
          {transportState === "streaming" && "生成中"}
          {transportState === "synced" && "已同步"}
          {transportState === "error" && "出错"}
        </div>
      </div>

      <div className="chat-status-bar">
        <span className="chat-status-dest">{activeSession.plan.destination}</span>
        <span className="chat-status-meta">{activeSession.plan.duration}</span>
      </div>

      <div className="message-viewport" ref={viewportRef}>
        {activeSession.messages.length > 0 ? (
          activeSession.messages.map((message) => (
            <MessageBubble key={message.id} message={message} />
          ))
        ) : (
          <div className="chat-empty-state">
            <p className="chat-empty-eyebrow">Ready</p>
            <strong>从一句需求开始</strong>
            <span>例如：五一从上海出发玩 3 天，不想太累，预算 3000，想看海和吃海鲜。</span>
          </div>
        )}
      </div>

      <div className="composer">
        <textarea
          className="composer-input"
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              onSendMessage();
            }
          }}
          placeholder="例如：酒店想离海边近一点，第二天不要早起。"
          rows={4}
          value={draft}
        />
        <div className="composer-footer">
          <p>回车发送需要按下 Ctrl/⌘+Enter；消息与方案都会持久化到本地。</p>
          <button className="primary-button" onClick={onSendMessage} type="button">
            发送
          </button>
        </div>
      </div>
    </section>
  );
}
