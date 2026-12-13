import { appendFileSync } from "node:fs";
import { connect } from "puppeteer-real-browser";
import { readerSource } from "./index.js";
import { parseAccounts, positiveInteger } from "./src/accounts.js";
import { loginDiscourse, openForum } from "./src/discourse_login.js";
import { runAccountBatches } from "./src/account_runner.js";
import { getProxyConfig, getPuppeteerProxyArgs } from "./src/proxy_config.js";
import { startReader, pauseLikes } from "./src/reader_session.js";
import { createReaderMonitor } from "./src/reader_monitor.js";
import { createRotationStore } from "./src/rotation_store.js";
import { getRotationAccountId } from "./src/weekly_rotation.js";
import { prepareLikeRotation, previewLikeRotation } from "./src/like_rotation.js";
import { createSpecificLikeObserver } from "./src/specific_like_observer.js";

const configuredAccounts = parseAccounts(process.env.USERNAMES, process.env.PASSWORDS);
let accounts = configuredAccounts;
let rotation;
const runTimeMillis = positiveInteger(process.env.RUN_TIME_LIMIT_MINUTES, 100, "RUN_TIME_LIMIT_MINUTES") * 60000;
const maxConcurrentAccounts = positiveInteger(process.env.MAX_CONCURRENT_ACCOUNTS, 3, "MAX_CONCURRENT_ACCOUNTS");
const navigationTimeout = positiveInteger(process.env.NAV_TIMEOUT_MS, 60000, "NAV_TIMEOUT_MS");
const loginUrl = new URL(process.env.WEBSITE || "https://www.uscardforum.com").origin;
const autoLike = process.env.AUTO_LIKE !== "false";
const specificUser = (process.env.SPECIFIC_USER || "halowang").trim();
const likeSpecificUser = process.env.LIKE_SPECIFIC_USER === "true";
const script = readerSource(likeSpecificUser);
const proxyConfig = getProxyConfig();
const activeBrowsers = new Set();
const runtimeErrors = new Map();
const monitors = new Map();
const likeObservers = new Map();
const closingBrowsers = new WeakMap();
const readingStats = new WeakMap();
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

// Only pass aggregate counts and configuration numbers to the Actions summary.
function report(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
    } catch {
      console.warn("无法写入 Actions 摘要，请查看步骤日志");
    }
  }
}

for (const event of ["unhandledRejection", "uncaughtException"]) {
  process.on(event, (error) => {
    process.exitCode = 1;
    console.error(`[${event}]`, error?.message || String(error));
  });
}

async function notify(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: message }),
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok && (await response.json()).ok) return;
    } catch {
      // Do not log the request URL, since it contains the bot token.
    }
    if (attempt < 3) await sleep(1500 * attempt);
  }
  console.warn("Telegram 通知发送失败");
}

function closeBrowser(browser) {
  if (!browser) return Promise.resolve();
  // A monitor failure and the batch deadline can close the same browser.
  if (!closingBrowsers.has(browser)) closingBrowsers.set(browser, finishBrowser(browser));
  return closingBrowsers.get(browser);
}

async function finishBrowser(browser) {
  const observer = likeObservers.get(browser);
  if (observer) {
    observer.stop();
    await observer.flush().catch((error) => {
      if (!runtimeErrors.has(browser)) runtimeErrors.set(browser, error);
    });
    likeObservers.delete(browser);
  }
  const monitor = monitors.get(browser);
  if (monitor) {
    await monitor.sample().catch((error) => {
      if (!runtimeErrors.has(browser)) runtimeErrors.set(browser, error);
    });
    const progress = monitor.stop();
    readingStats.set(browser, progress);
    if (!runtimeErrors.has(browser) && (!progress.documents || progress.scrolls + progress.topicTransitions === 0)) {
      runtimeErrors.set(browser, new Error("运行期间没有确认到实际滚动或换帖"));
    }
    monitors.delete(browser);
  }
  activeBrowsers.delete(browser);
  let timer;
  try {
    await Promise.race([
      browser.close(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("关闭浏览器超时")), 10000);
      }),
    ]);
  } catch (error) {
    // real-browser terminates its Chrome process tree when disconnected.
    browser.disconnect();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function launchAccount({ username, password }, index) {
  const label = `账号 #${index + 1}`;
  let browser;
  let page;
  try {
    console.log(`${label}：启动浏览器`);
    const options = {
      headless: "auto",
      connectOption: { protocolTimeout: navigationTimeout },
      args: ["--no-sandbox", "--disable-setuid-sandbox", ...getPuppeteerProxyArgs(proxyConfig)],
    };
    if (proxyConfig?.username && proxyConfig.password) {
      options.proxy = {
        host: proxyConfig.host, port: proxyConfig.port,
        username: proxyConfig.username, password: proxyConfig.password,
      };
    }
    const connection = await connect(options);
    browser = connection.browser;
    page = connection.page;
    activeBrowsers.add(browser);
    browser.on("disconnected", () => {
      if (activeBrowsers.has(browser)) runtimeErrors.set(browser, new Error("浏览器意外断开连接"));
    });
    const configurePage = async (targetPage) => {
      targetPage.on("error", (error) => runtimeErrors.set(browser, error));
      targetPage.on("pageerror", (error) => console.error(`${label} 页面错误：${error.message}`));
      targetPage.setDefaultNavigationTimeout(navigationTimeout);
      await targetPage.setExtraHTTPHeaders({ "accept-language": "en-US,en;q=0.9" });
    };
    await configurePage(page);
    await openForum(page, loginUrl, navigationTimeout, () => console.warn(`${label}：首次访问首页超时，重试一次`));
    const challengeDeadline = Date.now() + 35000;
    while (/Just a moment|请稍候/.test(await page.title())) {
      if (Date.now() >= challengeDeadline) throw new Error("Cloudflare 验证超时");
      await sleep(2000);
    }
    await sleep(8000);
    await loginDiscourse(page, username, password, {
      timeout: navigationTimeout, origin: loginUrl,
      onRetry: (attempt, error) => console.warn(`${label}：登录重试 ${attempt}/2：${error.message}`),
    });
    console.log(`${label}：已验证当前用户菜单，登录成功`);
    const monitor = createReaderMonitor({
      label, browser, getPage: () => page,
      onFailure: (error) => {
        runtimeErrors.set(browser, error);
        console.error(`${label}：持续阅读检查失败：${error.message}`);
        void closeBrowser(browser).catch((closeError) => console.warn(`${label}：${closeError.message}`));
      },
    });
    monitors.set(browser, monitor);
    let rateLimited = false;
    const onResponse = (response) => {
      if (rateLimited || response.status() !== 429 || new URL(response.url()).origin !== loginUrl) return;
      rateLimited = true;
      console.warn(`${label}：网站返回 429，暂停自动点赞`);
      if (!page.isClosed()) void pauseLikes(page).catch((error) => console.warn(`${label}：暂停点赞失败：${error.message}`));
    };
    const topicPath = new URL(loginUrl).hostname === "www.uscardforum.com" ? "/t/topic/438315/1" : "/t/topic/1";
    const reader = await startReader(page, {
      source: script, user: specificUser, enabled: autoLike,
      topicUrl: new URL(topicPath, loginUrl).href, timeout: navigationTimeout,
      configurePage: async (targetPage) => {
        if (targetPage !== page) await configurePage(targetPage);
        page = targetPage;
        targetPage.on("response", onResponse);
        monitor.attach(targetPage);
        if (rotation) {
          const previous = likeObservers.get(browser);
          previous?.stop();
          await previous?.flush();
          const accountId = getRotationAccountId(username, loginUrl);
          likeObservers.set(browser, createSpecificLikeObserver(targetPage, {
            targetUser: specificUser, origin: loginUrl,
            onConfirmed: async () => {
              try {
                await rotation.complete(accountId);
                console.log(`${label}：服务端已确认给指定用户点赞，本周期完成记录已保存`);
              } catch (error) {
                runtimeErrors.set(browser, error);
                console.error(`${label}：点赞成功但轮换记录保存失败：${error.message}`);
                throw error;
              }
            },
          }));
        }
      },
      onRecovery: (error) => console.warn(`${label}：阅读初始化异常，保留当前会话重新打开页面一次：${error.message}`),
    });
    page = reader.page;
    console.log(`${label}：阅读脚本初始化成功`);
    monitor.start();
    await notify(`${label} 登录成功`);
    return browser;
  } catch (error) {
    console.error(`${label} 失败：${error.message} (browserConnected=${browser?.connected ?? false}, pageClosed=${page?.isClosed() ?? true})`);
    await closeBrowser(browser).catch((closeError) => console.warn(`${label}：${closeError.message}`));
    await notify(`${label} 失败：${error.message}`);
    throw error;
  }
}

async function main() {
  if (likeSpecificUser) {
    const options = { origin: loginUrl, targetUser: specificUser };
    if (process.env.PREVIEW_LIKE_ROTATION === "true") {
      const preview = previewLikeRotation(configuredAccounts, options);
      const total = preview.flatMap((plan) => plan.selectedIndexes).length;
      report(`仅预览新四周轮换：配置 ${configuredAccounts.length} 个账号，排除目标本人后 ${total} 个参与，不登录、不点赞、不保存进度`);
      for (const plan of preview) {
        report(`第 ${plan.week} 周：${plan.selectedIndexes.length} 个账号，配置序号 ${plan.selectedIndexes.map((index) => index + 1).join(", ") || "无，全部休眠"}`);
      }
      return;
    }
    if (!autoLike) {
      console.log("特定用户自动点赞已关闭，本次不启动账号、不推进四周轮换");
      return;
    }
    rotation = await prepareLikeRotation(configuredAccounts, { ...options, store: createRotationStore() });
    accounts = rotation.plan.selectedAccounts;
    const { plan } = rotation;
    const period = plan.overdue ? "四周轮换补跑" : `四周轮换第 ${plan.weekIndex} 周`;
    report(`${period}：配置 ${configuredAccounts.length} 个账号，跳过目标本人 ${plan.excludedIndexes.length} 个，本周期已完成 ${plan.completed}/${plan.total}，本次执行 ${accounts.length} 个`);
    report(`本周执行的配置序号：${plan.selectedIndexes.map((index) => index + 1).join(", ") || "无"}`);
    if (rotation.plan.overdue) console.warn("本周期仍有未完成账号，本次先补齐，不清空已有完成记录");
    if (!accounts.length) {
      console.log("本周没有待执行账号，不启动浏览器");
      return;
    }
  }
  console.log(`正式阅读：${accounts.length} 个账号，并发 ${maxConcurrentAccounts}，总时长 ${runTimeMillis / 60000} 分钟 (${runTimeMillis}ms)`);
  console.log(`计划结束时间：${new Date(Date.now() + runTimeMillis).toISOString()}`);
  const watchdog = setTimeout(() => {
    console.error("运行预算及清理宽限期已耗尽");
    process.exit(1);
  }, runTimeMillis + 120000);
  try {
    const results = await runAccountBatches(accounts, {
      maxConcurrentAccounts, runTimeMillis,
      launch: (account) => launchAccount(account, configuredAccounts.indexOf(account)), close: closeBrowser,
      onBatch: ({ startIndex, endIndex }) => console.log(`当前批次：${startIndex + 1} - ${endIndex}`),
    });
    const failed = [];
    if (rotation) await rotation.flush();
    for (const result of results) {
      const index = configuredAccounts.indexOf(result.account) + 1;
      const error = result.error || result.closeError || runtimeErrors.get(result.value);
      const unconfirmed = rotation && !rotation.state.completedIds.includes(getRotationAccountId(result.account, loginUrl));
      if (error || unconfirmed) failed.push(index);
      if (error) console.error(`账号 #${index} 失败：${error.message}`);
      if (unconfirmed) {
        const stats = readingStats.get(result.value);
        const cause = !stats ? "未取得阅读统计" : stats.rateLimits ? "收到点赞限流响应"
          : !stats.likeAttempts ? "未观察到点赞尝试" : "已尝试但未取得指定用户点赞确认";
        report(`账号 #${index}：${cause}，保留在未完成列表中`);
      }
    }
    report(`账号任务完成：${results.length - failed.length} 成功，${failed.length} 失败${failed.length ? "，失败序号 " + failed.join(", ") : ""}`);
    if (failed.length) process.exitCode = 1;
  } catch (error) {
    console.error("账号任务失败：", error.message);
    process.exitCode = 1;
  } finally {
    await Promise.allSettled([...activeBrowsers].map(closeBrowser));
    clearTimeout(watchdog);
  }
}

await main().catch((error) => {
  console.error(`任务启动失败：${error.message}`);
  process.exitCode = 1;
});
