import { setTimeout as waitForPoll } from "node:timers/promises";
import { isLoggedIn } from "./discourse_login.js";

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const navigationChanged = (error) => /execution context was destroyed|cannot find context|context.*not found|net::ERR_ABORTED/i.test(error.message);
const sessionClosed = (error) => /target closed|session closed|connection closed|frame.*detached|detached frame/i.test(error.message);

function injectReader(origin, user, enabled, start) {
  if (window.top !== window || location.origin !== origin || window.__autoInjected) return;
  localStorage.setItem("read", "true");
  localStorage.setItem("specificUser", user);
  localStorage.setItem("autoLikeEnabled", String(enabled && localStorage.getItem("autoReadLikesPaused") !== "true"));
  start();
}

export async function pauseLikes(page) {
  for (let attempt = 0; ; attempt++) {
    try {
      await page.evaluate(() => {
        localStorage.setItem("autoReadLikesPaused", "true");
        localStorage.setItem("autoLikeEnabled", "false");
      });
      return;
    } catch (error) {
      if (attempt >= 9 || !navigationChanged(error)) throw error;
      await sleep(200);
    }
  }
}

export async function verifyReader(page, timeout = 60000, { signal, observe } = {}) {
  const deadline = Date.now() + timeout;
  let authenticated = false;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (page.isClosed()) throw new Error("Target closed during reading initialization");
    try {
      authenticated = await isLoggedIn(page);
      signal?.throwIfAborted();
      if (authenticated) {
        observe?.("页面已响应，等待状态结果");
        const state = await readReaderState(page);
        signal?.throwIfAborted();
        if (state.status?.error) throw new Error(`阅读循环失败：${state.status.error}`);
        if (state.injected && state.status?.started === true && state.read === "true") return state;
      }
      observe?.("页面尚未就绪");
    } catch (error) {
      if (!navigationChanged(error)) throw error;
      observe?.("检查期间发生页面切换");
    }
    await waitForPoll(200, undefined, { signal });
  }
  const error = new Error(`阅读初始化超时：${authenticated ? "已登录但阅读循环未启动" : "未确认当前用户登录状态"}`);
  error.code = "READER_INIT_TIMEOUT";
  throw error;
}

export function readReaderState(page) {
  return page.evaluate(() => ({
    injected: window.__autoInjected === true,
    read: localStorage.getItem("read"),
    status: window.__autoReadStatus,
  }));
}

export async function startReader(page, {
  source, user = "halowang", enabled = true, topicUrl, timeout = 60000,
  configurePage = async () => {}, onRecovery = () => {},
}) {
  const browser = page.browser();
  const context = page.browserContext();
  const origin = new URL(topicUrl).origin;
  const preload = `(${injectReader.toString()})(${JSON.stringify(origin)},${JSON.stringify(user)},${JSON.stringify(enabled)},() => {\n${source}\n});`;
  let current = page;
  for (let attempt = 0; attempt < 2; attempt++) {
    let session;
    try {
      if (!browser.connected) throw new Error("Browser connection closed");
      if (current.isClosed()) throw new Error("Target closed before reading initialization");
      await configurePage(current);
      // Puppeteer's evaluateOnNewDocument broadcasts to every OOPIF. A detached
      // ad/challenge iframe can reject that call even when the main page lives.
      // Register on the main target only and retain this session until close.
      session = await current.createCDPSession();
      await session.send("Page.enable");
      await session.send("Page.addScriptToEvaluateOnNewDocument", { source: preload });
      await current.goto(topicUrl, { waitUntil: "domcontentloaded", timeout }).catch((error) => {
        if (!navigationChanged(error)) throw error;
      });
      if (new URL(current.url()).origin !== origin) throw new Error("阅读页面已离开配置的论坛站点");
      await current.evaluate(preload).catch((error) => {
        if (!navigationChanged(error)) throw error;
      });
      await verifyReader(current, timeout);
      return { page: current, session };
    } catch (error) {
      await session?.detach().catch(() => {});
      const recoverable = sessionClosed(error) || navigationChanged(error) ||
        (error.code === "READER_INIT_TIMEOUT" && new URL(current.url()).origin === origin);
      if (attempt || !browser.connected || !recoverable) throw error;
      onRecovery(error);
      // Keep the authenticated browser context and its cookies. A dead CDP
      // session can leave isClosed() false, so always obtain a fresh Page.
      const previous = current;
      current = await context.newPage();
      if (!previous.isClosed()) await previous.close().catch(() => {});
    }
  }
}
