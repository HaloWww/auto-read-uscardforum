import { readReaderState, verifyReader } from "./reader_session.js";

class MonitorDeadlineError extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

export function createReaderMonitor({
  label, browser, getPage, onFailure, intervalMillis = 60000,
  log = console.log, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout, verify = verifyReader,
}) {
  const counts = {
    documents: 0, scrolls: 0, topicTransitions: 0, likeAttempts: 0,
    likeAccepted: 0, checks: 0, rateLimits: 0,
  };
  const attached = new Map();
  const evaluationTimers = new Map();
  const slot = /^账号 #([1-9]\d{0,5})$/.exec(label)?.[1];
  const pageTimeout = 15000;
  let startedAt;
  let stoppedAt;
  let timer;
  let running = false;
  let stopped = false;
  let failed = false;
  let printed = false;

  function summary() {
    return {
      ...counts,
      elapsedMillis: startedAt === undefined ? 0 : (stoppedAt ?? now()) - startedAt,
    };
  }

  // Emit only fixed event/reason values and primitive counters. In particular,
  // never include an exception, page data, a URL, or an arbitrary account label.
  function logEvent(event, { reason, checkElapsedMillis } = {}) {
    const timestamp = event === "started" ? startedAt : event === "stopped" ? stoppedAt : now();
    log(`[reader-monitor] ${JSON.stringify({
      event, timestampUtc: new Date(timestamp).toISOString(), slot: slot && Number(slot), reason,
      elapsedMillis: summary().elapsedMillis, checks: counts.checks, checkElapsedMillis,
    })}`);
  }

  function stopWithReason(reason, checkElapsedMillis) {
    stopped = true;
    running = false;
    stoppedAt ??= now();
    if (timer !== undefined) cancel(timer);
    for (const [timeout, finish] of evaluationTimers) {
      cancel(timeout);
      finish();
    }
    evaluationTimers.clear();
    for (const [page, listeners] of attached) {
      for (const [event, listener] of Object.entries(listeners)) page.off(event, listener);
    }
    attached.clear();
    const result = summary();
    if (!printed) {
      printed = true;
      log(`${label}：阅读统计 ${JSON.stringify(result)}`);
      logEvent("stopped", { reason, checkElapsedMillis });
    }
    return result;
  }

  function stop() {
    return stopWithReason("requested");
  }

  function attach(page) {
    if (stopped || attached.has(page)) return api;
    const onResponse = (response) => {
      if (page !== getPage()) return;
      try {
        const request = response.request();
        if (!["POST", "PUT"].includes(request.method()) || request.frame() !== page.mainFrame()) return;
        const url = new URL(response.url());
        if (url.origin !== new URL(page.url()).origin || !/reaction|post_actions|\/like/i.test(url.pathname)) return;
        const status = response.status();
        if (status >= 200 && status < 300) counts.likeAccepted++;
        else if (status === 429) counts.rateLimits++;
      } catch {
        // A response can outlive its frame; it cannot prove a successful like.
      }
    };
    page.on("response", onResponse);
    attached.set(page, { response: onResponse });
    return api;
  }

  async function boundedPageRead(operation, timeoutMessage, reason) {
    if (stopped) return;
    const controller = new AbortController();
    let timeout;
    try {
      const deadline = new Promise((resolve, reject) => {
        // Promise.race alone leaves the losing verification polling the page.
        // Settle the deadline first so cancellation cannot obscure the cause.
        timeout = schedule(() => {
          reject(new MonitorDeadlineError(timeoutMessage(), reason));
          controller.abort();
        }, pageTimeout);
        evaluationTimers.set(timeout, () => {
          resolve();
          controller.abort();
        });
      });
      return await Promise.race([deadline, operation(controller.signal)]);
    } finally {
      if (timeout !== undefined) {
        cancel(timeout);
        evaluationTimers.delete(timeout);
      }
    }
  }

  function readState(page) {
    return boundedPageRead(() => readReaderState(page), () => "阅读页面响应超时", "response_timeout");
  }

  function verifyPage(page) {
    // Keep the existing hard deadline even when a browser call never settles.
    // Report only fixed labels, never page content, URLs or raw exceptions.
    let observation = "尚未收到页面响应";
    return boundedPageRead(
      (signal) => verify(page, pageTimeout, {
        signal, observe: (label) => { observation = label; },
      }),
      () => `阅读页面验证超时（${pageTimeout}ms，${observation}）`,
      "verification_timeout",
    );
  }

  function collect(state) {
    // The real-browser transport deliberately skips Runtime.enable, so CDP
    // console events are absent even while the page scrolls and navigates.
    // These counters persist across documents and must be sampled, not summed.
    for (const key of ["documents", "scrolls", "topicTransitions", "likeAttempts"]) {
      const value = state?.status?.counters?.[key];
      if (Number.isSafeInteger(value) && value >= 0) counts[key] = Math.max(counts[key], value);
    }
  }

  async function sample() {
    if (stopped) return summary();
    const page = getPage();
    if (!page || page.isClosed() || !browser.connected) return summary();
    let state;
    try {
      state = await readState(page);
    } catch (error) {
      if (stopped) return summary();
      if (!/execution context was destroyed|cannot find context|context.*not found|net::ERR_ABORTED/i.test(error.message)) throw error;
      state = await verifyPage(page) ?? await readState(page);
    }
    if (!stopped && page === getPage()) collect(state);
    return summary();
  }

  async function fail(error, checkStartedAt) {
    if (failed || stopped) return;
    failed = true;
    const reason = error instanceof MonitorDeadlineError ? error.reason : "check_error";
    const result = stopWithReason(reason, now() - checkStartedAt);
    try {
      await onFailure(error, result);
    } catch {
      logEvent("cleanup_failed", { reason: "failure_callback" });
    }
  }

  async function check() {
    if (!running) return;
    const checkStartedAt = now();
    counts.checks++;
    try {
      const page = getPage();
      if (!browser.connected) throw new Error("阅读浏览器连接已断开");
      if (!page || page.isClosed()) throw new Error("阅读页面已关闭");
      // Reuse the verified document's counters instead of issuing another
      // browser command that may run on a different document after navigation.
      let state = await verifyPage(page);
      if (!running) return;
      try {
        state ??= await readState(page);
      } catch (error) {
        if (!/execution context was destroyed|cannot find context|context.*not found|net::ERR_ABORTED/i.test(error.message)) throw error;
      }
      if (!running) return;
      if (!state?.injected || !state.status?.started) {
        state = await verifyPage(page) ?? await readState(page);
      }
      if (!running) return;
      if (!browser.connected || page.isClosed()) throw new Error("阅读页面或浏览器已断开");
      if (!state?.injected || !state.status?.started || state.read !== "true") {
        throw new Error("阅读脚本未运行或阅读状态已停止");
      }
      collect(state);
      const status = state.status;
      if (status.error) {
        const message = typeof status.error === "string" ? status.error : status.error.message || "未知错误";
        throw new Error(`阅读脚本错误：${message}`);
      }
      if (!["reading", "fetching", "cooldown"].includes(status.phase) || !Number.isFinite(status.lastTickAt)) {
        throw new Error("阅读脚本状态无效");
      }
      const coolingDown = status.phase === "cooldown" && Number.isFinite(status.retryAt) && status.retryAt > now();
      if (!coolingDown && now() - status.lastTickAt > 120000) throw new Error("阅读脚本超过两分钟没有活动");
      const minutes = Math.floor(summary().elapsedMillis / 60000);
      log(`${label}：已运行 ${minutes} 分钟，换页 ${counts.topicTransitions}，滚动 ${counts.scrolls}，点赞请求 ${counts.likeAttempts}，点赞 HTTP 2xx ${counts.likeAccepted}，状态 ${status.phase}`);
    } catch (error) {
      await fail(error, checkStartedAt);
    }
    if (running) timer = schedule(() => { void check(); }, intervalMillis);
  }

  function start() {
    if (running || stopped) return api;
    running = true;
    startedAt = now();
    logEvent("started");
    timer = schedule(() => { void check(); }, intervalMillis);
    return api;
  }

  const api = { attach, start, stop, sample, summary };
  return api;
}
