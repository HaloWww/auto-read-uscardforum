import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareLikeRotation, previewLikeRotation } from "./like_rotation.js";
import { getRotationAccountId } from "./weekly_rotation.js";

const accounts = Array.from({ length: 6 }, (_, index) => ({ username: `user-${index}`, password: `secret-${index}` }));
const options = { origin: "https://forum.test", targetUser: "target", now: Date.UTC(2026, 9, 26), random: () => 0.5 };

function store() {
  let value = null;
  const writes = [];
  return {
    writes, async load() { return structuredClone(value); },
    async save(next) { value = structuredClone(next); writes.push(value); },
  };
}

test("a failed initial save prevents returning accounts for browser launch", async () => {
  await assert.rejects(prepareLikeRotation(accounts, {
    ...options, store: { load: async () => null, save: async () => { throw new Error("no write permission"); } },
  }), /no write permission/);
});

test("only confirmed successes are persisted, and a same-week retry keeps the original unfinished draw", async () => {
  const persistence = store();
  const first = await prepareLikeRotation(accounts, { ...options, store: persistence });
  assert.equal(persistence.writes.length, 1);
  const completed = first.plan.selectedIds[0];
  await first.complete(completed);
  await first.flush();
  const retry = await prepareLikeRotation(accounts, { ...options, random: () => 0, store: persistence });
  assert.deepEqual(retry.plan.selectedIds, first.plan.selectedIds.slice(1));
  assert.equal(retry.plan.selectedAccounts.length, 1);
  assert.ok(retry.state.completedIds.includes(completed));
  const serialized = JSON.stringify(persistence.writes);
  for (const account of accounts) {
    assert.ok(!serialized.includes(account.username));
    assert.ok(!serialized.includes(account.password));
  }
});

test("a retry verifies current write access before returning its already saved draw", async () => {
  const persistence = store();
  await prepareLikeRotation(accounts, { ...options, store: persistence });
  persistence.save = async () => { throw new Error("write access revoked"); };
  await assert.rejects(prepareLikeRotation(accounts, { ...options, store: persistence }), /write access revoked/);
});

test("concurrent success callbacks save in order without losing either account", async () => {
  const persistence = store();
  let saving = 0;
  let maximum = 0;
  const save = persistence.save;
  persistence.save = async (state) => {
    maximum = Math.max(maximum, ++saving);
    await new Promise((resolve) => setImmediate(resolve));
    await save(state);
    saving--;
  };
  const rotation = await prepareLikeRotation(accounts, { ...options, store: persistence });
  await Promise.all(rotation.plan.selectedIds.map(rotation.complete));
  await rotation.flush();
  assert.equal(maximum, 1);
  assert.deepEqual(new Set(rotation.state.completedIds), new Set(rotation.plan.selectedIds));
  const writes = persistence.writes.length;
  await rotation.complete(rotation.plan.selectedIds[0]);
  assert.equal(persistence.writes.length, writes);
});

test("a completion-save failure is reported and cannot be overwritten by a later success", async () => {
  const persistence = store();
  const rotation = await prepareLikeRotation(accounts, { ...options, store: persistence });
  persistence.save = async () => { throw new Error("state conflict"); };
  await assert.rejects(rotation.complete(rotation.plan.selectedIds[0]), /state conflict/);
  await assert.rejects(rotation.complete(rotation.plan.selectedIds[1]), /state conflict/);
  await assert.rejects(rotation.flush(), /state conflict/);
  assert.deepEqual(rotation.state.completedIds, []);
});

test("preview covers all six accounts in four balanced weeks without persistence", () => {
  const preview = previewLikeRotation(accounts, options);
  assert.deepEqual(preview.map((week) => week.selectedIndexes.length), [2, 2, 1, 1]);
  assert.deepEqual(preview.flatMap((week) => week.selectedIndexes).sort(), [0, 1, 2, 3, 4, 5]);
});

test("preview accepts a Date or injected clock without depending on the host timezone", () => {
  for (const now of [new Date(options.now), () => options.now]) {
    assert.deepEqual(previewLikeRotation(accounts, { ...options, now }), previewLikeRotation(accounts, options));
  }
});

test("the four-week preview excludes the target while retaining original configuration indexes", () => {
  const configured = [accounts[0], { username: " TARGET " }, ...accounts.slice(1)];
  const preview = previewLikeRotation(configured, options);
  assert.deepEqual(preview.map((row) => row.week), [1, 2, 3, 4]);
  assert.deepEqual(preview.flatMap((row) => row.selectedIndexes).sort(), [0, 2, 3, 4, 5, 6]);
});

test("the Actions preview reports the seven eligible slots without disclosing identities or accessing GitHub", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rotation-preview-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = join(dir, "summary.md");
  const output = execFileSync(process.execPath, [fileURLToPath(new URL("../bypasscf.js", import.meta.url))], {
    encoding: "utf8", timeout: 15000,
    env: {
      ...process.env, USERNAMES: "a1,a2,a3,a4,a5,SelfOnly,a7,a8", PASSWORDS: Array(8).fill("test-password").join(","),
      SPECIFIC_USER: " SELfOnly ", WEBSITE: "https://forum.invalid", AUTO_LIKE: "false",
      PREVIEW_LIKE_ROTATION: "true", LIKE_SPECIFIC_USER: "true", GITHUB_STEP_SUMMARY: summary,
      GITHUB_TOKEN: "", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", PROXY_URL: "", PROXY_HOST: "", PROXY_PORT: "",
    },
  });
  const markdown = readFileSync(summary, "utf8");
  assert.doesNotMatch(output + markdown, /SelfOnly|a[1-8]|test-password/i);
  assert.match(markdown, /配置 8 个账号，排除目标本人后 7 个参与/);
  const rows = [...markdown.matchAll(/第 \d 周：(\d+) 个账号，配置序号 ([\d, ]+)/g)];
  assert.deepEqual(rows.map((row) => Number(row[1])), [2, 2, 2, 1]);
  assert.deepEqual(rows.flatMap((row) => row[2].split(", ").map(Number)).sort(), [1, 2, 3, 4, 5, 7, 8]);
});

test("week seven persists cleanup of a legacy cycle with only the target pending; week eight starts a fresh cycle", async () => {
  const persistence = store();
  const eligible = accounts.slice(0, 2);
  const self = { username: options.targetUser };
  const configured = [self, ...eligible];
  const { state } = await prepareLikeRotation(eligible, { ...options, store: persistence });
  const completedIds = eligible.map((account) => getRotationAccountId(account, options.origin)).sort();
  const selfId = getRotationAccountId(self, options.origin);
  const lastWeek = state.startWeek + 6;
  const legacy = {
    ...state, lastWeek, accountIds: [...completedIds, selfId].sort(), completedIds,
    plans: { [state.startWeek]: completedIds, [lastWeek]: [selfId] },
  };
  await persistence.save(legacy);
  const day = 86400000;
  const weekSeven = { ...options, now: options.now + 42 * day, store: persistence };
  const cleanup = await prepareLikeRotation(configured, weekSeven);
  assert.equal(cleanup.plan.weekIndex, 4);
  assert.equal(cleanup.plan.overdue, false);
  assert.equal(cleanup.plan.total, 2);
  assert.deepEqual(cleanup.plan.excludedIndexes, [0]);
  assert.deepEqual(cleanup.plan.selectedAccounts, []);
  assert.equal(cleanup.state.startWeek, state.startWeek);
  const saved = await persistence.load();
  assert.deepEqual(saved.accountIds, completedIds);
  assert.deepEqual(saved.completedIds, completedIds);
  assert.ok(!Object.values(saved.plans).flat().includes(selfId));
  const retry = await prepareLikeRotation(configured, weekSeven);
  assert.deepEqual(retry.plan.selectedAccounts, []);
  assert.deepEqual(retry.state, saved);

  // First deployment may also occur in the next week with no manual rerun.
  for (const snapshot of [saved, legacy]) {
    await persistence.save(snapshot);
    const next = await prepareLikeRotation(configured, { ...weekSeven, now: weekSeven.now + 7 * day });
    assert.equal(next.plan.weekIndex, 1);
    assert.equal(next.plan.overdue, false);
    assert.equal(next.state.startWeek, state.startWeek + 7);
    assert.deepEqual(next.state.completedIds, []);
    assert.deepEqual(next.state.accountIds, completedIds);
    assert.equal(next.plan.selectedIndexes.length, 1);
    assert.notEqual(next.plan.selectedIndexes[0], 0);
  }
});
