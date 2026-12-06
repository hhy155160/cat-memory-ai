"use client";

/**
 * 流式聊天请求封装
 * ================
 * 同一份"提问 → 逐段回调文本"的契约，提供两套流式实现：
 *
 * ① streamChatAnswer        —— fetch + ReadableStream（二期启用 ✅）
 *    走 POST /chat，请求体为 JSON，读取方便、可控性强；
 *    手动实现"接收超时"（两个分片间隔超过阈值主动断开）。
 *
 * ② streamChatAnswerViaSSE  —— EventSource（一期方案，保留但未启用 🔒）
 *    走 GET /chat/stream（SSE 标准协议），浏览器自带断线自动重连。
 *    如需切回 SSE：把 ChatView 中的 streamChatAnswer 换成本函数即可，
 *    后端接口一直保留着，无需任何后端改动。
 *
 * 两套实现失败时都会抛出 Error（消息可直接展示给用户）。
 */

import { API_BASE_URL } from "./api";

/** 接收超时：两个分片之间最多允许的静默间隔（模型卡死/网络黑洞时主动断开） */
const RECV_TIMEOUT_MS = 30_000;

// ===================== 方案①：fetch 流式（启用） =====================

export interface FetchStreamOptions {
  /** 外部中止信号：组件卸载/重新发起时用来中断进行中的请求 */
  signal?: AbortSignal;
}

/**
 * fetch 版流式问答。
 *
 * @param question 用户问题
 * @param onChunk  每收到一段文本的回调（逐字渲染就靠它）
 * @param opts     可选配置（外部 AbortSignal）
 * @throws Error   请求失败 / 后端报错 / 接收超时 / 被外部中止
 */
export async function streamChatAnswer(
  question: string,
  onChunk: (text: string) => void,
  opts: FetchStreamOptions = {},
): Promise<void> {
  // 每次请求独立的 AbortController：超时或外部中止都会走它
  const controller = new AbortController();
  // 外部 signal 中止时，联动内部 controller 一起取消
  if (opts.signal) {
    opts.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }

  // 接收超时计时器：每收到一个分片就续期（滑动窗口），超时则主动 abort
  let timer: ReturnType<typeof setTimeout> | null = null;
  const resetTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), RECV_TIMEOUT_MS);
  };

  resetTimer(); // 开始计算"首字节超时"

  try {
    // POST /chat：后端返回 text/plain 流（StreamingResponse）
    const response = await fetch(`${API_BASE_URL}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question }),
      signal: controller.signal,
    });

    if (!response.ok || !response.body) {
      // 非 2xx（如 503 未配 key / 400 空问题）：尝试读取 FastAPI 的 detail 错误信息
      const detail = await response.json().catch(() => null);
      throw new Error(detail?.detail ?? `请求失败（HTTP ${response.status}）`);
    }

    // 逐块读取流：reader.read() 循环 + TextDecoder 处理 UTF-8 边界
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let done = false;
    while (!done) {
      const { value, done: finished } = await reader.read();
      done = finished;
      if (value) {
        resetTimer(); // 收到数据，续期超时计时器
        // stream: true 让解码器保留不完整的 UTF-8 字节，等下一个分片拼齐
        const chunk = decoder.decode(value, { stream: true });
        if (chunk) onChunk(chunk);
      }
    }
  } catch (err) {
    // 区分三种中止来源，转成用户可读的错误信息
    if (controller.signal.aborted) {
      // 外部主动中止（组件卸载/切换会话）：静默抛出，由调用方忽略
      if (opts.signal?.aborted) throw err;
      // 超时中止：给出明确提示
      throw new Error("回答超时：服务器长时间没有返回数据");
    }
    throw err; // 网络错误等原样上抛
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ===================== 方案②：SSE 流式（保留未启用） =====================

/** SSE 版回调集合 */
export interface SSEStreamHandlers {
  onChunk: (text: string) => void;                 // 收到文本分片
  onReconnecting?: () => void;                     // 断线自动重连中（可展示提示条）
  onError: (message: string) => void;              // 彻底失败（含超时/重连次数用尽）
  onDone: () => void;                              // 正常结束
}

/**
 * SSE 版流式问答（保留未启用）。
 *
 * 与 fetch 版的差异：
 * - 走 GET /chat/stream，问题放 query 参数（EventSource 只支持 GET）；
 * - 浏览器在连接意外断开时会自动重连，这里限制最多 3 次；
 * - 收到后端 [DONE] 结束标记后必须手动 close，否则 EventSource 会重发请求。
 *
 * @returns close 函数：主动断开连接并清理计时器（组件卸载时必须调用）
 */
export function streamChatAnswerViaSSE(
  question: string,
  handlers: SSEStreamHandlers,
): () => void {
  /** 自动重连上限：超过后停止等待，转 onError */
  const MAX_AUTO_RETRIES = 3;

  let retryCount = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const resetTimer = (es: EventSource) => {
    clearTimer();
    timer = setTimeout(() => {
      es.close();
      handlers.onError("回答超时：服务器长时间没有返回数据");
    }, RECV_TIMEOUT_MS);
  };

  // 若已有连接先关掉，保证同一时刻只有一条流
  const es = new EventSource(
    `${API_BASE_URL}/chat/stream?question=${encodeURIComponent(question)}`,
  );

  es.onopen = () => {
    retryCount = 0;
    resetTimer(es);
  };

  es.onmessage = (event) => {
    resetTimer(es);
    if (event.data === "[DONE]") {
      es.close(); // 必须 close！否则浏览器会自动重发 GET 导致后端重复生成
      clearTimer();
      handlers.onDone();
      return;
    }
    handlers.onChunk(event.data);
  };

  es.onerror = () => {
    clearTimer();
    if (es.readyState === EventSource.CLOSED) {
      // 服务端拒绝（如 503）或连接彻底失败：浏览器不会自动重试
      es.close();
      handlers.onError("连接失败，请检查后端服务是否运行");
      return;
    }
    // readyState === CONNECTING：浏览器正在自动重连
    retryCount += 1;
    if (retryCount > MAX_AUTO_RETRIES) {
      es.close();
      handlers.onError(`连接中断（已自动重试 ${MAX_AUTO_RETRIES} 次）`);
      return;
    }
    handlers.onReconnecting?.();
  };

  // 返回 close：外部（组件卸载/重新发送）用来主动断开
  return () => {
    es.close();
    clearTimer();
  };
}
