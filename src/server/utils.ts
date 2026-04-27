import { customAlphabet } from "nanoid";

const nanoid = customAlphabet("1234567890abcdefghijklmnopqrstuvwxyz", 12);

export function createId(prefix: string) {
  return `${prefix}_${nanoid()}`;
}

export function nowIso() {
  return new Date().toISOString();
}

/**
 * 供系统提示词使用：明确「当前」时间锚点，减少联网检索时沿用错误年份或相对日期歧义。
 */
export function formatAgentClockContext(now = new Date()): string {
  const iso = now.toISOString();
  const beijing = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(now);
  return [
    "【当前时间（对话与检索锚点）】",
    `UTC（ISO）：${iso}`,
    `北京时间：${beijing}`,
    "构造 web_search 查询、理解「这周」「明年」「淡季」、航班/活动日期或任何依赖「现在」的年份时，必须以上述时间为基准，勿使用训练数据中的默认年份。",
  ].join("\n");
}
