"use client";

/**
 * AI 对话视图
 * =====================
 * 功能：聊天输入框 + 消息窗口，流式逐字渲染大模型回答
 *
 * 流式方案（二期）：
 * - 使用 lib/chat-stream.ts 的 streamChatAnswer（fetch + ReadableStream），
 *   逐段读取后端 POST /chat 返回的文本流；
 * - 一期的 SSE 方案（EventSource + GET /chat/stream）保留在同一 lib 文件中
 *   （streamChatAnswerViaSSE），暂不启用；如需切回，替换 import 即可，
 *   后端两个接口都长期保留。
 *
 * 异常处理：
 * 1. 接收超时：两个分片间隔超过 30s 主动断开（lib 内实现），报"回答超时"；
 * 2. 组件卸载：AbortController 中断进行中的请求，避免内存泄漏和状态错乱；
 * 3. 手动停止：生成中点击"停止生成"按钮中止流，保留已生成的部分内容；
 * 4. 报错兜底 UI：失败后展示错误气泡 + "重试"按钮，一键重发上一次的问题。
 *
 * TODO(二期)：多轮对话上下文；消息历史本地缓存
 */

import { useEffect, useRef, useState } from "react";
import { streamChatAnswer } from "@/lib/chat-stream";
import MessageBubble, { type ChatMessage } from "@/components/MessageBubble";

/** 欢迎语：首次进入页面时展示 */
const WELCOME_MESSAGE: ChatMessage = {
  role: "assistant",
  content: "你好呀～我是猫咪记忆 AI，问我任何关于你猫咪的事吧！",
};

export default function ChatView() {
  const [messages, setMessages] = useState<ChatMessage[]>([WELCOME_MESSAGE]);
  const [input, setInput] = useState("");           // 输入框内容
  const [asking, setAsking] = useState(false);      // 流式接收进行中
  const [lastError, setLastError] = useState<string>("");  // 失败原因（非空时展示重试按钮）

  // 消息窗口底部锚点：消息变化时滚动到底部
  const bottomRef = useRef<HTMLDivElement>(null);

  // ---- 跨回调共享的 ref（不触发重渲染）----
  const abortRef = useRef<AbortController | null>(null); // 当前请求的中止控制器
  const lastQuestionRef = useRef("");                    // 最近一次提问（供"重试"按钮复用）

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  /** 组件卸载时中断进行中的请求，防止后台僵尸流和对已卸载组件 setState */
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  /** 追加文本到最后一条 AI 消息（流式逐字渲染的核心） */
  function appendToLastAssistant(chunk: string) {
    setMessages((prev) => {
      const next = [...prev];
      next[next.length - 1] = {
        role: "assistant",
        content: next[next.length - 1].content + chunk,
      };
      return next;
    });
  }

  /** 把错误写入"最后一条 AI 气泡"并结束加载态（报错兜底 UI 的一部分） */
  function showErrorAsBubble(text: string) {
    setMessages((prev) => {
      const next = [...prev];
      next[next.length - 1] = { role: "assistant", content: `生成失败：${text}` };
      return next;
    });
    setLastError(text);
    setAsking(false);
  }

  /** 发送问题：追加用户气泡 + 空的 AI 气泡，然后发起 fetch 流式请求 */
  function handleSend(questionOverride?: string) {
    const question = (questionOverride ?? input).trim();
    if (!question || asking) return; // 空消息 / 正在生成时不发送

    lastQuestionRef.current = question; // 记录提问，供重试按钮使用
    setMessages((prev) => [...prev, { role: "user", content: question }, { role: "assistant", content: "" }]);
    if (!questionOverride) setInput(""); // 点击"重试"时不重复清空输入框
    setLastError("");
    setAsking(true);

    // 本次请求独立的中止控制器：组件卸载时 abort，避免泄漏
    const controller = new AbortController();
    abortRef.current = controller;

    // 发起 fetch 流式请求；分片到达时逐字拼进最后一个气泡
    streamChatAnswer(question, appendToLastAssistant, { signal: controller.signal })
      .then(() => {
        // 流正常结束：结束加载态，清除错误
        setAsking(false);
        setLastError("");
      })
      .catch((err: unknown) => {
        // 外部主动中止（组件卸载/重新发送）：静默忽略，不算错误
        if (controller.signal.aborted) return;
        showErrorAsBubble(err instanceof Error ? err.message : "未知错误");
      });
  }

  /** 回车发送（Shift+Enter 换行） */
  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }

  /**
   * 停止生成：abort 当前的 fetch 流。
   * lib 内的超时计时器与 reader 会在 finally 中清理；
   * catch 分支检测到 signal.aborted 会静默忽略，因此只需在这里收尾 UI。
   */
  function handleStop() {
    abortRef.current?.abort();
    setAsking(false);
    // 已生成的部分内容原样保留；若一个字都还没生成，给个"已停止"提示，避免留空气泡
    setMessages((prev) => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (last?.role === "assistant" && !last.content) {
        next[next.length - 1] = { role: "assistant", content: "（已停止生成）" };
      }
      return next;
    });
  }

  return (
    <div className="flex h-[calc(100vh-8.5rem)] flex-col space-y-4">
      {/* 页面标题 */}
      <div>
        <h1 className="text-2xl font-semibold text-stone-800">和 AI 聊聊你的猫</h1>
        <p className="mt-1 text-sm text-stone-500">
          回答基于你保存过的记忆，没有记录的事情 AI 会如实告诉你。
        </p>
      </div>

      {/* 消息展示窗口：占满剩余高度，超出滚动 */}
      <section className="flex-1 overflow-y-auto rounded-2xl border border-orange-100 bg-white p-4 shadow-sm">
        <div className="space-y-3">
          {messages.map((msg, index) => (
            <MessageBubble
              key={index}
              message={msg}
              // 只有"最后一条 AI 消息"且正在生成时，才显示打字占位
              generating={asking && index === messages.length - 1 && msg.role === "assistant"}
            />
          ))}
          {/* 报错兜底 UI：彻底失败后允许一键重试（重发上一次的问题） */}
          {lastError && !asking && (
            <div className="flex flex-col items-center gap-2">
              <p className="text-xs text-stone-400">上一次回答未能完成</p>
              <button
                type="button"
                onClick={() => handleSend(lastQuestionRef.current)}
                className="rounded-full border border-orange-300 bg-orange-50 px-4 py-1.5 text-xs text-orange-600 transition-colors hover:bg-orange-100"
              >
                重试回答
              </button>
            </div>
          )}
          {/* 滚动锚点 */}
          <div ref={bottomRef} />
        </div>
      </section>

      {/* 输入区：textarea + 发送按钮 */}
      <section className="flex items-end gap-3">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          rows={2}
          maxLength={2000}
          placeholder="问问它今天干了什么…（Enter 发送，Shift+Enter 换行）"
          className="flex-1 resize-none rounded-2xl border border-orange-100 bg-white px-4 py-3 text-sm text-stone-700 shadow-sm placeholder:text-stone-400 focus:border-orange-300 focus:outline-none focus:ring-2 focus:ring-orange-200"
        />
        {/* 生成中显示"停止生成"，空闲时显示"发送"（无输入时禁用） */}
        {asking ? (
          <button
            type="button"
            onClick={handleStop}
            className="rounded-2xl border border-orange-300 bg-white px-6 py-3 text-sm font-medium text-orange-500 shadow-sm transition-colors hover:bg-orange-50"
          >
            停止生成
          </button>
        ) : (
          <button
            type="button"
            onClick={() => handleSend()}
            disabled={!input.trim()}
            className="rounded-2xl bg-orange-400 px-6 py-3 text-sm font-medium text-white shadow-sm transition-colors hover:bg-orange-500 disabled:cursor-not-allowed disabled:bg-orange-200"
          >
            发送
          </button>
        )}
      </section>
    </div>
  );
}
