import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createReaderMonitor } from "./reader_monitor.js";
import { verifyReader } from "./reader_session.js";

const flush = () => new Promise((resolve) => setImmediate(resolve));
const monitorEvents = (logs) => logs.filter((line) => line.startsWith("[reader-monitor] "))
  .map((line) => JSON.parse(line.slice("[reader-monitor] ".length)));

function fakeClock() {
  let current = 0;
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => current,
    schedule(callback, delay) {
      const id = ++sequence;
      timers.set(id, { callback, due: current + delay });
      return id;
    },
    cancel: (id) => timers.delete(id),
    pending: () => timers.size,
    async advance(milliseconds) {
      const end = current + milliseconds;
      for (let count = 0; count < 1000; count++) {
        await flush();
        const entry = [...timers.entries()].filter(([, timer]) => timer.due <= end)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (!entry) { current = end; await flush(); return; }
        const [id, timer] = entry;
        timers.delete(id);
        current = timer.due;
        timer.callback();
      }
      throw new Error("Unexpected timer loop");
    },
  };
}

class Page extends EventEmitter {
  constructor(clock) {
    super();
    this.clock = clock;
    this.frame = {};
    this.closed = false;
    this.evaluations = 0;
    this.counters = { documents: 1, scrolls: 0, topicTransitions: 0, likeAttempts: 0 };
  }
  mainFrame() { return this.frame; }
  url() { return "https://forum.test/t/topic/123/1"; }
  isClosed() { return this.closed; }
  state() {
    return { injected: true, read: "true", status: {
      started: true, lastTickAt: this.clock.now(), phase: "reading", counters: { ...this.counters },
    } };
  }
  async evaluate() { this.evaluations++; return this.state(); }
  event(type, extra = {}) {
    this.emit("console", { text: () => `[auto-read] ${JSON.stringify({ type, ...extra })}` });
  }
  response({ method = "POST", path = "/discourse-reactions/posts/1/custom-reactions/like/toggle.json",
    status = 200, frame = this.frame, origin = "https://forum.test" } = {}) {
    this.emit("response", {
      request: () => ({ method: () => method, frame: () => frame }),
      url: () => `${origin}${path}`, status: () => status,
    });
  }
}

function fixture(options = {}) {
  const clock = fakeClock();
  const page = new Page(clock);
  const browser = { connected: true };
  const failures = [];
  const logs = [];
  let current = page;
  const monitor = createReaderMonitor({
    label: "账号 #1", browser, getPage: () => current,
    onFailure: async (error) => failures.push(error), log: (message) => logs.push(message),
    ...clock, verify: async () => {}, ...options,
  });
  monitor.attach(page);
  return { clock, page, browser, failures, logs, monitor, setPage: (next) => { current = next; } };
}

test("monitor samples persistent activity counters without Runtime console events and matches main-frame POST/PUT responses", async () => {
  const { page, monitor, clock, logs, failures } = fixture();
  monitor.attach(page).start();
  assert.equal(page.listenerCount("console"), 0);
  Object.assign(page.counters, { documents: 1, scrolls: 4, topicTransitions: 1, likeAttempts: 2 });
  page.response();
  page.response({ path: "/post_actions", status: 201 });
  page.response({ method: "PUT" });
  page.response({ status: 429 });
  page.response({ status: 500 });
  page.response({ method: "GET" });
  page.response({ frame: {} });
  page.response({ path: "/session" });
  page.response({ origin: "https://unrelated.test" });
  await clock.advance(60000);
  assert.deepEqual(monitor.stop(), {
    documents: 1, scrolls: 4, topicTransitions: 1, likeAttempts: 2,
    likeAccepted: 3, rateLimits: 1, checks: 1, elapsedMillis: 60000,
  });
  assert.ok(logs.some((line) => line.includes("已运行 1 分钟") && line.includes("点赞 HTTP 2xx 3")));
  assert.ok(logs.every((line) => !line.includes("https://")));
  assert.deepEqual(failures, []);
});

test("a verified state snapshot needs no second evaluation of a possibly different document", async () => {
  const { page, monitor, clock, failures } = fixture({ verify: async (target) => target.state() });
  page.counters.scrolls = 27;
  monitor.start();
  await clock.advance(60000);
  assert.deepEqual(failures, []);
  assert.equal(page.evaluations, 0);
  assert.equal(monitor.stop().scrolls, 27);
});

test("sampling before a one-minute heartbeat captures short runs and repeated samples do not double count", async () => {
  const { page, monitor, clock, failures } = fixture();
  monitor.start();
  Object.assign(page.counters, { documents: 2, scrolls: 25, topicTransitions: 1, likeAttempts: 3 });
  await clock.advance(12000);
  await monitor.sample();
  await monitor.sample();
  page.event("scroll", { count: 500 });
  const result = monitor.stop();
  assert.deepEqual(result, {
    documents: 2, scrolls: 25, topicTransitions: 1, likeAttempts: 3,
    likeAccepted: 0, rateLimits: 0, checks: 0, elapsedMillis: 12000,
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(await monitor.sample(), result);
  assert.equal(page.evaluations, 2);
});

test("counters survive document changes and invalid or regressed values cannot corrupt activity totals", async () => {
  const { page, monitor, clock } = fixture();
  monitor.start();
  Object.assign(page.counters, { documents: 2, scrolls: 25, topicTransitions: 1, likeAttempts: 3 });
  await monitor.sample();
  Object.assign(page.counters, { documents: 3, scrolls: 40, topicTransitions: 2, likeAttempts: 4 });
  await clock.advance(60000);
  Object.assign(page.counters, { documents: -1, scrolls: NaN, topicTransitions: 1, likeAttempts: "500" });
  await monitor.sample();
  assert.deepEqual(monitor.stop(), {
    documents: 3, scrolls: 40, topicTransitions: 2, likeAttempts: 4,
    likeAccepted: 0, rateLimits: 0, checks: 1, elapsedMillis: 60000,
  });
});

test("final sampling retries a transient navigation before reading persistent counters", async () => {
  let verifications = 0;
  const { page, monitor, clock } = fixture({ verify: async () => { verifications++; } });
  monitor.start();
  page.counters.scrolls = 12;
  page.evaluate = async () => {
    if (++page.evaluations === 1) throw new Error("Execution context was destroyed");
    return page.state();
  };
  await clock.advance(10000);
  await monitor.sample();
  assert.equal(monitor.stop().scrolls, 12);
  assert.equal(verifications, 1);
  assert.equal(page.evaluations, 2);
});

test("stop removes listeners, freezes the summary and prevents later checks or duplicate final logs", async () => {
  const { page, monitor, clock, logs } = fixture();
  monitor.start();
  await clock.advance(60000);
  const result = monitor.stop();
  assert.equal(page.listenerCount("console"), 0);
  assert.equal(page.listenerCount("response"), 0);
  page.event("scroll");
  page.response();
  monitor.start();
  await clock.advance(180000);
  assert.deepEqual(monitor.stop(), result);
  assert.equal(page.evaluations, 1);
  assert.equal(logs.filter((line) => line.includes("阅读统计")).length, 1);
  assert.deepEqual(monitorEvents(logs), [
    { event: "started", timestampUtc: "1970-01-01T00:00:00.000Z", slot: 1, elapsedMillis: 0, checks: 0 },
    { event: "stopped", timestampUtc: "1970-01-01T00:01:00.000Z", slot: 1, reason: "requested", elapsedMillis: 60000, checks: 1 },
  ]);
});

test("checks never overlap when the page responds more slowly than the heartbeat interval", async () => {
  const { page, monitor, clock, failures } = fixture({ intervalMillis: 1000 });
  let complete;
  page.evaluate = () => {
    page.evaluations++;
    if (page.evaluations === 1) return new Promise((resolve) => { complete = resolve; });
    return Promise.resolve(page.state());
  };
  monitor.start();
  await clock.advance(3500);
  assert.equal(page.evaluations, 1);
  complete(page.state());
  await clock.advance(0);
  await clock.advance(1000);
  assert.equal(page.evaluations, 2);
  assert.deepEqual(failures, []);
  monitor.stop();
});

test("stopping during an unfinished check cancels its deadline and ignores the late response", async () => {
  const { page, monitor, clock, failures, logs } = fixture();
  let complete;
  page.evaluate = () => new Promise((resolve) => { complete = resolve; });
  monitor.start();
  await clock.advance(60000);
  const result = monitor.stop();
  assert.equal(clock.pending(), 0);
  complete(page.state());
  await clock.advance(180000);
  assert.deepEqual(monitor.summary(), result);
  assert.deepEqual(failures, []);
  assert.equal(logs.filter((line) => line.includes("已运行")).length, 0);
});

test("stopping an in-flight final sample releases its caller without waiting for an unresponsive page", async () => {
  const { page, monitor, clock } = fixture();
  let complete;
  page.evaluate = () => new Promise((resolve) => { complete = resolve; });
  monitor.start();
  const pending = monitor.sample();
  const result = monitor.stop();
  assert.deepEqual(await pending, result);
  assert.equal(clock.pending(), 0);
  page.counters.scrolls = 100;
  complete(page.state());
  await flush();
  assert.deepEqual(monitor.summary(), result);
});

test("a stale reader fails once and cannot keep reporting successful heartbeats", async () => {
  const { page, monitor, clock, failures, logs } = fixture();
  page.state = () => ({ injected: true, read: "true", status: { started: true, lastTickAt: -120001, phase: "reading" } });
  monitor.start();
  await clock.advance(240000);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /两分钟没有活动/);
  assert.equal(monitor.summary().checks, 1);
  assert.equal(logs.filter((line) => line.includes("已运行")).length, 0);
  assert.equal(page.listenerCount("console"), 0);
});

test("an active cooldown permits old ticks but an expired cooldown cannot mask a stalled reader", async () => {
  const { page, monitor, clock, failures } = fixture();
  page.state = () => ({ injected: true, read: "true", status: { started: true, lastTickAt: 0, phase: "cooldown", retryAt: 240001 } });
  monitor.start();
  await clock.advance(240000);
  assert.deepEqual(failures, []);
  assert.equal(monitor.summary().checks, 4);
  await clock.advance(60000);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /两分钟没有活动/);
});

test("a recorded script error fails even when its tick is fresh and cooldown is valid", async () => {
  const { page, monitor, clock, failures, logs } = fixture();
  page.state = () => ({ injected: true, read: "true", status: {
    started: true, lastTickAt: clock.now(), phase: "cooldown", retryAt: 300000,
    error: "topic navigation failed",
  } });
  monitor.start();
  await clock.advance(180000);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /阅读脚本错误：topic navigation failed/);
  assert.equal(monitor.summary().checks, 1);
  assert.equal(logs.filter((line) => line.includes("已运行")).length, 0);
});

test("an initialization recovery may close the old page without falsely failing the live replacement", async () => {
  const { page, monitor, clock, failures, setPage } = fixture();
  monitor.start();
  page.closed = true;
  page.emit("close");
  const replacement = new Page(clock);
  setPage(replacement);
  monitor.attach(replacement);
  page.event("started");
  replacement.event("started");
  await clock.advance(60000);
  assert.deepEqual(failures, []);
  assert.equal(monitor.summary().documents, 1);
  assert.equal(replacement.evaluations, 1);
  monitor.stop();
});

test("closed pages, disconnected browsers and stopped readers each produce a single failure", async () => {
  for (const type of ["closed", "disconnected", "stopped", "evaluation-error"]) {
    const { page, browser, monitor, clock, failures, logs } = fixture();
    if (type === "closed") page.closed = true;
    else if (type === "disconnected") browser.connected = false;
    else if (type === "stopped") page.state = () => ({ injected: true, read: "false", status: { started: true } });
    else page.evaluate = async () => { throw new Error("CDP connection failure"); };
    monitor.start();
    await clock.advance(180000);
    assert.equal(failures.length, 1, type);
    assert.equal(logs.filter((line) => line.includes("已运行")).length, 0, type);
    assert.equal(monitor.summary().checks, 1, type);
  }
});

test("navigation during a check re-verifies the real reader before logging success", async () => {
  let recoveries = 0;
  const { page, monitor, clock, failures } = fixture({ verify: async (target, timeout) => {
    assert.equal(target, page);
    assert.equal(timeout, 15000);
    recoveries++;
  } });
  page.evaluate = async () => {
    page.evaluations++;
    if (page.evaluations === 1) throw new Error("Execution context was destroyed");
    return page.state();
  };
  monitor.start();
  await clock.advance(60000);
  assert.equal(recoveries, 2);
  assert.equal(page.evaluations, 2);
  assert.deepEqual(failures, []);
  monitor.stop();
});

test("lost authentication fails verification before an otherwise active reader can log success", async () => {
  let verifications = 0;
  const { page, monitor, clock, failures, logs } = fixture({ verify: async () => {
    verifications++;
    throw new Error("登录状态已丢失");
  } });
  monitor.start();
  await clock.advance(180000);
  assert.equal(verifications, 1);
  assert.equal(page.evaluations, 0);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /登录状态已丢失/);
  assert.equal(logs.filter((line) => line.includes("已运行")).length, 0);
  assert.equal(monitor.summary().checks, 1);
});

test("an unresponsive page has a bounded check and fails instead of reporting activity", async () => {
  const { page, monitor, clock, failures, logs } = fixture();
  page.evaluate = () => new Promise(() => {});
  monitor.start();
  await clock.advance(75000);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /响应超时/);
  assert.equal(logs.filter((line) => line.includes("已运行")).length, 0);
  assert.equal(monitorEvents(logs).at(-1).reason, "response_timeout");
});

test("a verification that ignores its timeout fails at the 15-second deadline", async () => {
  const { monitor, page, clock, failures, logs } = fixture({
    verify: (target, timeout) => {
      assert.equal(target, page);
      assert.equal(timeout, 15000);
      return new Promise(() => {});
    },
  });
  monitor.start();
  await clock.advance(74999);
  assert.deepEqual(failures, []);
  await clock.advance(1);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /验证超时/);
  assert.equal(page.evaluations, 0);
  assert.equal(clock.pending(), 0);
  assert.deepEqual(monitorEvents(logs).at(-1), {
    event: "stopped", timestampUtc: "1970-01-01T00:01:15.000Z", slot: 1,
    reason: "verification_timeout", elapsedMillis: 75000, checks: 1, checkElapsedMillis: 15000,
  });
});

test("structured failure logs exclude arbitrary labels and raw errors", async () => {
  const { clock, monitor, logs } = fixture({
    label: "untrusted label",
    verify: async () => { throw new Error("sensitive runtime error"); },
    onFailure: async () => { throw new Error("sensitive cleanup error"); },
  });
  monitor.start();
  await clock.advance(60000);
  const events = monitorEvents(logs);
  assert.deepEqual(events.map(({ event, reason }) => [event, reason]), [
    ["started", undefined], ["stopped", "check_error"], ["cleanup_failed", "failure_callback"],
  ]);
  assert.ok(events.every((event) => !("slot" in event)));
  assert.doesNotMatch(JSON.stringify(events), /sensitive|untrusted/);
});

for (const [reason, expected] of [
  ["no response", "尚未收到页面响应"],
  ["pending status", "页面已响应，等待状态结果"],
  ["not ready", "页面尚未就绪"],
  ["navigation", "检查期间发生页面切换"],
]) {
  test(`a verification timeout reports only the last safe observation: ${reason}`, async () => {
    const { monitor, page, clock, failures, logs } = fixture({ verify: verifyReader });
    page.evaluate = async () => {
      page.evaluations++;
      if (reason === "no response") return new Promise(() => {});
      if (reason === "pending status") return page.evaluations === 1 ? "success" : new Promise(() => {});
      if (reason === "navigation") throw new Error("Execution context was destroyed: private text");
      return "private text";
    };
    monitor.start();
    await clock.advance(74999);
    assert.deepEqual(failures, []);
    await clock.advance(1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].message, `阅读页面验证超时（15000ms，${expected}）`);
    assert.equal(logs.some((line) => line.includes("已运行")), false);
    assert.equal(clock.pending(), 0);
  });
}

test("standalone verification keeps its own timeout and does not require a signal", async () => {
  const page = { isClosed: () => false, evaluate: async () => false };
  await assert.rejects(verifyReader(page, 50), { code: "READER_INIT_TIMEOUT" });
});

for (const mode of ["deadline", "stop"]) {
  test(`a late browser response cannot start another command after ${mode}`, async () => {
    const { monitor, page, clock, failures } = fixture({ verify: verifyReader });
    let finish;
    page.evaluate = () => {
      page.evaluations++;
      return new Promise((resolve) => { finish = resolve; });
    };
    monitor.start();
    await clock.advance(60000);
    assert.equal(page.evaluations, 1);
    if (mode === "deadline") await clock.advance(15000);
    else monitor.stop();
    finish("success");
    await flush();
    assert.equal(page.evaluations, 1);
    assert.equal(failures.length, mode === "deadline" ? 1 : 0);
    assert.equal(clock.pending(), 0);
  });
}

for (const mode of ["heartbeat", "final sample"]) {
  test(`stopping during ${mode} navigation verification does not launch a late state read`, async () => {
    let finishVerification;
    let calls = 0;
    const { clock, page, monitor, failures } = fixture({ verify: () => {
      calls++;
      if (mode === "heartbeat" && calls === 1) return;
      return new Promise((resolve) => { finishVerification = resolve; });
    } });
    page.evaluate = async () => {
      page.evaluations++;
      throw new Error("Execution context was destroyed");
    };
    monitor.start();
    const sample = mode === "final sample" ? monitor.sample() : undefined;
    await clock.advance(mode === "heartbeat" ? 60000 : 0);
    assert.equal(typeof finishVerification, "function");
    const result = monitor.stop();
    if (sample) assert.deepEqual(await sample, result);
    assert.equal(clock.pending(), 0);
    finishVerification();
    await clock.advance(60000);
    assert.equal(page.evaluations, 1);
    assert.equal(clock.pending(), 0);
    assert.deepEqual(failures, []);
  });
}

test("a verification transport error retains its original failure and prevents state sampling", async () => {
  const error = new Error("transport disconnected");
  let calls = 0;
  const { monitor, page, clock, failures } = fixture({ verify: async () => {
    calls++;
    throw error;
  } });
  monitor.start();
  await clock.advance(90000);
  assert.equal(calls, 1);
  assert.equal(page.evaluations, 0);
  assert.deepEqual(failures, [error]);
  assert.equal(clock.pending(), 0);
});
