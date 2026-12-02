"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { createExportJobs } = require("../export-jobs");
const { makeDataDir, seedProject, startServer } = require("./helpers");

function fakeFfmpeg(dir) {
  const log = path.join(dir, "ffmpeg-invocations.log");
  const hook = path.join(dir, "fake-ffmpeg.cjs");
  fs.writeFileSync(hook, [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const childProcess = require("node:child_process");',
    'const { EventEmitter } = require("node:events");',
    'const { PassThrough } = require("node:stream");',
    'const isFfmpeg = (command) => path.basename(String(command)).toLowerCase().replace(/\\.(exe|cmd)$/, "") === "ffmpeg";',
    'const record = (kind) => fs.appendFileSync(process.env.FABLECUT_TEST_FFMPEG_LOG, kind + "\\n");',
    'const spawnSync = childProcess.spawnSync;',
    'childProcess.spawnSync = function(command, args, options) {',
    '  if (isFfmpeg(command)) { record("probe"); return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }; }',
    '  return spawnSync.call(this, command, args, options);',
    '};',
    'const spawn = childProcess.spawn;',
    'childProcess.spawn = function(command, args, options) {',
    '  if (isFfmpeg(command)) {',
    '    record("dry-run");',
    '    const child = new EventEmitter(); child.stderr = new PassThrough(); child.exitCode = null; child.signalCode = null;',
    '    child.kill = () => {};',
    '    setImmediate(() => { child.exitCode = 0; child.emit("exit", 0, null); child.emit("close", 0, null); });',
    '    return child;',
    '  }',
    '  return spawn.call(this, command, args, options);',
    '};',
  ].join("\n"));
  const env = {
    FABLECUT_TEST_FFMPEG_LOG: log,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${JSON.stringify(hook)}`].filter(Boolean).join(" "),
  };
  return { env, calls: () => { try { return fs.readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean); } catch { return []; } } };
}

function harness(t, { temporaryProfile = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fablecut-export-jobs-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let proc;
  let profileDir = null;
  const cleaned = [];
  const jobs = createExportJobs({
    url: (id) => `http://localhost/?exportJob=${id}`,
    broadcast() {},
    editors: () => 0,
    findBrowser: () => "fake-chrome",
    keepProfile: temporaryProfile ? null : () => path.join(dir, "browser-profile"),
    spawnBrowser: (_exe, args) => {
      profileDir = /--user-data-dir=(.*)/.exec(args.find((arg) => arg.startsWith("--user-data-dir=")) || "")?.[1] || null;
      proc = new EventEmitter();
      proc.stderr = new PassThrough();
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = () => {};
      proc.exit = (code, signal) => { proc.exitCode = code; proc.signalCode = signal; proc.emit("exit", code, signal); };
      return proc;
    },
    cleanupSessions: (jobId, sessionIds) => cleaned.push({ jobId, sessionIds }),
  });
  t.after(() => jobs.shutdown());
  const job = jobs.request({ kind: "export", where: "headless" });
  assert.equal(jobs.claim(job.id), true);
  return { dir, jobs, job, cleaned, proc: () => proc, profileDir: () => profileDir };
}

function fakeTab(t, base) {
  const tickets = [];
  const waiters = [];
  let buf = "";
  let connectedResolve;
  const connected = new Promise((resolve) => { connectedResolve = resolve; });
  const req = http.get(base + "/api/events", (res) => {
    connectedResolve();
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (!/^event: export$/m.test(block)) continue;
        const data = /^data: (.*)$/m.exec(block)?.[1];
        const waiter = waiters.shift();
        if (waiter) waiter(JSON.parse(data)); else tickets.push(JSON.parse(data));
      }
    });
  });
  req.on("error", () => {});
  t.after(() => req.destroy());
  return {
    next: () => tickets.length ? Promise.resolve(tickets.shift()) : new Promise((resolve) => waiters.push(resolve)),
    connected: async () => { await connected; await new Promise((resolve) => setTimeout(resolve, 20)); },
  };
}

test("API rejects an invalid job before running ffmpeg or reserving a session", async (t) => {
  const dir = makeDataDir(t, seedProject());
  const ffmpeg = fakeFfmpeg(dir);
  const { base } = await startServer(t, dir, {
    FABLECUT_NO_FS_WATCH: "1",
    FABLECUT_CHROME: path.join(dir, "no-such-browser"),
    ...ffmpeg.env,
  });
  assert.equal(ffmpeg.calls().length, 1, "server startup only probes for ffmpeg");
  const tab = fakeTab(t, base);
  await tab.connected();
  const request = await fetch(base + "/api/export/request", {
    method: "POST", body: JSON.stringify({ where: "tab" }),
  }).then((r) => r.json());
  const ticket = await tab.next();
  assert.equal(ticket.id, request.id);
  await fetch(base + "/api/export/job/claim?id=" + ticket.id, { method: "POST" });

  const begin = (name, job) => fetch(base + "/api/export/begin", {
    method: "POST",
    body: JSON.stringify({ fps: 30, name, profile: "draft", hasAudio: false, ...(job ? { job } : {}) }),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const owned = await begin("owned-session", ticket.id);
  assert.equal(owned.status, 200, JSON.stringify(owned.body));
  const callsBeforeInvalid = ffmpeg.calls().length;
  assert.equal(callsBeforeInvalid, 2, "the active session performed one settings dry-run");
  const invalid = await begin("invalid-session", "not-an-active-job");
  assert.equal(invalid.status, 409, "the API rejects caller-supplied job IDs that aren't active jobs");
  assert.equal(ffmpeg.calls().length, callsBeforeInvalid, "invalid job never starts the ffmpeg dry-run");
  const unrelated = await begin("unrelated-session");
  assert.equal(unrelated.status, 200, JSON.stringify(unrelated.body));
  const ownedPart = path.join(dir, "exports", "owned-session.part.mp4");
  const invalidPart = path.join(dir, "exports", "invalid-session.part.mp4");
  const unrelatedPart = path.join(dir, "exports", "unrelated-session.part.mp4");
  assert.equal(fs.existsSync(ownedPart), true);
  assert.equal(fs.existsSync(invalidPart), false, "a rejected session reservation is cleaned up");
  assert.equal(fs.existsSync(unrelatedPart), true);

  await fetch(base + "/api/export/job/cancel?id=" + ticket.id, { method: "POST" });
  assert.equal(fs.existsSync(ownedPart), false, "the job's part is removed immediately");
  assert.equal(fs.existsSync(unrelatedPart), true, "an unrelated export session is left alone");
});

test("headless browser exit reports bounded stderr and cleans only the job's sessions", (t) => {
  const { jobs, job, cleaned, proc } = harness(t);
  assert.equal(jobs.trackSession(job.id, "owned-session"), true);
  assert.equal(jobs.trackSession("not-a-job", "unrelated-session"), false);

  proc().stderr.write("x".repeat(20_000) + "final browser diagnostic");
  proc().exit(7, null);

  const failed = jobs.get(job.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /code 7/);
  assert.match(failed.error, /final browser diagnostic/);
  assert.ok(failed.error.length < 10_000, "diagnostic is bounded");
  assert.deepEqual(cleaned, [{ jobId: job.id, sessionIds: ["owned-session"] }]);
});

test("headless browser signal is included in the terminal failure", (t) => {
  const { jobs, job, proc } = harness(t);
  jobs.trackSession(job.id, "owned-session");

  proc().exit(null, "SIGKILL");

  assert.match(jobs.get(job.id).error, /signal SIGKILL/);
});

test("cancelling a running job immediately cleans its owned sessions", (t) => {
  const { jobs, job, cleaned, proc } = harness(t);
  jobs.trackSession(job.id, "owned-session");

  assert.equal(jobs.cancel(job.id).status, "cancelled");
  assert.deepEqual(cleaned, [{ jobId: job.id, sessionIds: ["owned-session"] }]);
  proc().exit(null, "SIGTERM");
  assert.equal(cleaned.length, 1, "a late browser exit cannot repeat cleanup");
});

test("unexpected browser exit removes its temporary profile directory", async (t) => {
  const { jobs, job, proc, profileDir } = harness(t, { temporaryProfile: true });
  jobs.trackSession(job.id, "owned-session");
  const profile = profileDir();
  t.after(() => { if (profile) fs.rmSync(profile, { recursive: true, force: true }); });
  assert.ok(profile && fs.existsSync(profile));

  proc().exit(9, null);

  for (let i = 0; i < 50 && fs.existsSync(profile); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fs.existsSync(profile), false, "the crash path removes its own throwaway profile");
  assert.equal(profile.startsWith(os.tmpdir()), true);
});

test("successful terminal jobs preserve their completed output", (t) => {
  const { dir, jobs, job, cleaned } = harness(t);
  const output = path.join(dir, "finished.mp4");
  fs.writeFileSync(output, "finished");
  jobs.trackSession(job.id, "completed-session");

  jobs.report(job.id, { status: "done", src: "/exports/finished.mp4" });

  assert.equal(jobs.get(job.id).status, "done");
  assert.equal(fs.readFileSync(output, "utf8"), "finished");
  assert.deepEqual(cleaned, []);
});
