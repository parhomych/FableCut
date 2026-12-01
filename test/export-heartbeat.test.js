/* Claimed exports must report while audio/preparation and final checks run,
   independently of frame progress. Exercise the browser job runner on a VM clock. */
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { ROOT } = require("./helpers");
const src = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
const runner = src.slice(src.indexOf("let exportJobReportAt = 0;"), src.indexOf("/* fablecut_track:"));
const watchdog = src.slice(src.indexOf("function exportWatchdog("), src.indexOf("/* Sequential /frame POSTs"));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function load({ kind = "export", deliveries, prep, deliveryPrep, audio, finalize, reportGate, ffmpeg = true, duration = 30 } = {}) {
  let now = 0, next = 1, reportsInFlight = 0, maxReportsInFlight = 0, cancelled = false;
  const timers = new Map(), reports = [], abort = new AbortController();
  const setTimer = (fn, ms, repeat, owner) => { const id = next++; timers.set(id, { fn, ms, at: now + ms, repeat, owner }); return id; };
  const serverModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "export-jobs.js"), "utf8"), {
    require, module: serverModule, process,
    Date: { now: () => now },
    setInterval: (fn, ms) => setTimer(fn, ms, true, "server"),
    clearInterval: (id) => timers.delete(id),
  });
  const jobs = serverModule.exports.createExportJobs({ editors: () => 1, broadcast() {} });
  const job = jobs.request({ kind: kind === "frame" ? "scopes" : kind, deliveries });
  const context = vm.createContext({
    performance: { now: () => now }, Date: { now: () => now },
    setInterval: (fn, ms) => setTimer(fn, ms, true, "client"),
    clearInterval: (id) => timers.delete(id),
    setTimeout: (fn, ms) => setTimer(fn, ms, false, "client"),
    clearTimeout: (id) => timers.delete(id),
    document: { hidden: false }, state: { ffmpeg }, project: { clips: [{}], revision: 1 }, runtime: {},
    renderCancelled: false, exportAbort: abort, exportRangeForced: null,
    exportBusy: () => false, syncFromServer: async () => {},
    fetchEncodeProfiles: async () => { if (prep) await prep.promise; }, probeMissingMeta: async () => {},
    hasWorkArea: () => false, exportRange: () => ({ frames: 1 }), projDur: () => duration,
    fetchDeliveryInfo: async () => { if (deliveryPrep) await deliveryPrep.promise; }, normalizeDelivery: (spec) => ({ spec }), projectFps: () => 30,
    runScopesJob: async () => { if (prep) await prep.promise; },
    runTrackJob: async () => { if (prep) await prep.promise; },
    runTranscribeJob: async () => { if (prep) await prep.promise; },
    fetch: async (url, opts) => {
      if (url.includes("/claim?")) return { ok: jobs.claim(job.id) };
      if (url === "/api/export/ffmpeg") return { json: async () => ({ available: ffmpeg }) };
      if (url.includes("/report?")) {
        reportsInFlight++; maxReportsInFlight = Math.max(maxReportsInFlight, reportsInFlight);
        const body = JSON.parse(opts.body); reports.push({ at: now, ...body });
        try {
          if (reportGate) await reportGate.promise;
          const result = jobs.report(job.id, body);
          return { json: async () => result };
        } finally { reportsInFlight--; }
      }
      if (url === "/api/export/end") { if (finalize) await finalize.promise; return { json: async () => ({ src: "/exports/out.mp4" }) }; }
      throw new Error("unexpected fetch: " + url);
    },
  });
  // A stand-in for fastExport's audio, frame report, and final verification.
  // The watchdog test below separately exercises its real production guard.
  vm.runInContext(`${watchdog}\n${runner}\nasync function fastExport(opts) {
    state.exporting = true; renderCancelled = false;
    try {
      await audioStep();
      if (renderCancelled) throw new Error("cancelled");
      if (opts.job) reportExportJob(opts.job, { progress: 0.73 }, true);
      else if (opts.onProgress) opts.onProgress(0.73);
      const end = await fetch("/api/export/end").then(r => r.json());
      if (renderCancelled) throw new Error("cancelled");
      if (opts.job) await reportExportJob(opts.job, { status: "done", src: end.src }, true);
      return { outputs: [{ ok: true, src: end.src }] };
    } catch (e) {
      if (opts.job) await reportExportJob(opts.job, { status: "failed", error: e.message }, true);
      return { error: e.message, cancelled: e.message === "cancelled" };
    } finally { state.exporting = false; }
  }`, context);
  context.audioStep = async () => { if (audio) await audio.promise; };
  abort.signal.addEventListener("abort", () => { cancelled = true; });
  // fablecut_frame is a scopes ticket with image:true, not a separate job kind.
  const ticket = { ...jobs.ticket(job.id), kind: kind === "frame" ? "scopes" : kind, image: kind === "frame" };
  const run = () => context.runExportJob(ticket);
  const advance = async (ms) => {
    const until = now + ms;
    await flush();
    while (true) {
      const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due; now = t.at;
      if (t.repeat) t.at += t.ms; else timers.delete(id);
      t.fn(); await flush();
    }
    now = until; await flush();
  };
  return { context, run, advance, reports, jobs, job,
    get cancelled() { return cancelled; }, get maxReportsInFlight() { return maxReportsInFlight; },
    clientTimers: () => [...timers.values()].filter((t) => t.owner === "client").length,
  };
}

for (const stage of ["prep", "audio", "finalize"]) {
  test(`export heartbeat: ${stage} remains running beyond the server's 120 s report limit`, async () => {
    const gate = deferred(), h = load({ [stage]: gate });
    const running = h.run();
    await h.advance(131000);
    assert.equal(h.jobs.get(h.job.id).status, "running");
    assert.ok(h.reports.length >= 3, "reports continue without new frames");
    assert.equal(h.jobs.get(h.job.id).progress, stage === "finalize" ? 0.73 : 0, "heartbeat retains real progress");
    gate.resolve(); await running;
    assert.equal(h.jobs.get(h.job.id).status, "done");
    assert.equal(h.clientTimers(), 0);
    const count = h.reports.length; await h.advance(131000);
    assert.equal(h.reports.length, count, "no late reports after success");
  });
}

test("export heartbeat: multiple frame-rate groups keep aggregate progress through final checks", async () => {
  const finalize = deferred(), h = load({ finalize, deliveries: [{ fps: 24 }, { fps: 30 }] });
  const running = h.run(); await h.advance(131000);
  assert.equal(h.jobs.get(h.job.id).status, "running");
  assert.equal(h.jobs.get(h.job.id).progress, 0.365);
  finalize.resolve(); await running;
  assert.equal(h.jobs.get(h.job.id).status, "done");
  assert.equal(h.clientTimers(), 0);
});

test("export heartbeat: slow report requests never overlap progress, heartbeat, or terminal reports", async () => {
  const reportGate = deferred(), finalize = deferred(), h = load({ reportGate, finalize });
  const running = h.run(); await h.advance(31000);
  assert.equal(h.maxReportsInFlight, 1);
  finalize.resolve(); await flush();
  assert.equal(h.clientTimers(), 0, "completion stops the timer even while its report waits");
  reportGate.resolve(); await running;
  assert.equal(h.maxReportsInFlight, 1);
  assert.equal(h.jobs.get(h.job.id).status, "done");
  assert.equal(h.clientTimers(), 0);
});

test("export heartbeat: a failed audio step clears the timer", async () => {
  const audio = deferred(), h = load({ audio }), running = h.run();
  await h.advance(11000); audio.reject(new Error("audio failed")); await running;
  assert.equal(h.jobs.get(h.job.id).status, "failed");
  assert.equal(h.clientTimers(), 0);
});

test("export heartbeat: failed final checks stop reports without inventing progress", async () => {
  const finalize = deferred(), h = load({ finalize }), running = h.run();
  await h.advance(131000); finalize.reject(new Error("verification failed")); await running;
  assert.equal(h.jobs.get(h.job.id).status, "failed");
  assert.equal(h.jobs.get(h.job.id).progress, 0.73);
  assert.equal(h.clientTimers(), 0);
});

test("export heartbeat: deliveries sharing a frame rate stay alive during audio", async () => {
  const audio = deferred(), h = load({ audio, deliveries: [{ fps: 30 }, { fps: 30 }] }), running = h.run();
  await h.advance(131000);
  assert.equal(h.jobs.get(h.job.id).status, "running");
  assert.equal(h.jobs.get(h.job.id).progress, 0);
  audio.resolve(); await running;
  assert.equal(h.jobs.get(h.job.id).status, "done");
  assert.equal(h.clientTimers(), 0);
});

test("export heartbeat: preparation exceptions and early validation failures clear the timer", async () => {
  const prep = deferred(), h = load({ prep }), running = h.run();
  const rejected = assert.rejects(running, /probe failed/);
  await h.advance(11000); prep.reject(new Error("probe failed")); await rejected;
  assert.equal(h.clientTimers(), 0);
  const invalid = load({ ffmpeg: false }); await invalid.run();
  assert.equal(invalid.jobs.get(invalid.job.id).status, "failed");
  assert.equal(invalid.clientTimers(), 0);
});

test("export heartbeat: server cancellation is received during audio and stops reports immediately", async () => {
  const audio = deferred(), h = load({ audio }), running = h.run();
  await h.advance(11000); h.jobs.cancel(h.job.id); await h.advance(11000);
  assert.equal(h.cancelled, true);
  assert.equal(h.clientTimers(), 0, "cancellation stops the heartbeat before audio returns");
  audio.resolve(); await running;
  assert.equal(h.jobs.get(h.job.id).status, "cancelled");
  assert.equal(h.clientTimers(), 0);
});

for (const deliveries of [undefined, [{ fps: 30 }], [{ fps: 24 }, { fps: 30 }]]) {
  for (const stage of deliveries ? ["prep", "deliveryPrep"] : ["prep"]) {
    test(`export heartbeat: cancellation during ${stage} prevents ${deliveries?.length || 0} delivery render starts`, async () => {
      const gate = deferred(), h = load({ deliveries, [stage]: gate });
      let starts = 0;
      h.context.audioStep = async () => { starts++; };
      const running = h.run(); await h.advance(11000);
      h.jobs.cancel(h.job.id); await h.advance(11000);
      assert.equal(h.cancelled, true);
      gate.resolve(); await running;
      assert.equal(starts, 0, "cancelled preparation must never enter the renderer that resets cancellation");
      assert.equal(h.jobs.get(h.job.id).status, "cancelled");
      assert.equal(h.reports.some((r) => r.status === "done"), false);
      assert.equal(h.clientTimers(), 0);
    });
  }
}

test("export heartbeat: cancellation between frame-rate groups prevents the next render", async () => {
  const h = load({ deliveries: [{ fps: 24 }, { fps: 30 }] });
  let starts = 0;
  h.context.audioStep = async () => { starts++; };
  h.context.cancelBetweenGroups = async () => {
    h.jobs.cancel(h.job.id);
    await h.context.reportExportJob(h.job.id, { progress: .5 }, true);
  };
  vm.runInContext(`const renderGroup = fastExport;
    fastExport = async (opts) => { const result = await renderGroup(opts); await cancelBetweenGroups(); return result; };`, h.context);
  await h.run();
  assert.equal(starts, 1, "a cancelled job must not reset cancellation for the next frame rate");
  assert.equal(h.jobs.get(h.job.id).status, "cancelled");
  assert.equal(h.reports.some((r) => r.status === "done"), false);
  assert.equal(h.clientTimers(), 0);
});

test("export heartbeat: local cancellation stops the timer while audio unwinds", async () => {
  const audio = deferred(), h = load({ audio }), running = h.run();
  await h.advance(11000); h.context.renderCancelled = true; h.context.exportAbort.abort();
  await h.advance(11000);
  assert.equal(h.clientTimers(), 0);
  audio.resolve(); await running;
  assert.equal(h.jobs.get(h.job.id).status, "failed");
  assert.equal(h.jobs.get(h.job.id).error, "cancelled");
});

for (const kind of ["transcribe", "track", "scopes", "frame"]) {
  test(`export heartbeat: ${kind} jobs do not acquire the export timer`, async () => {
    const prep = deferred(), h = load({ kind, prep }), running = h.run();
    await h.advance(11000);
    assert.equal(h.clientTimers(), 0);
    assert.equal(h.reports.length, 0);
    prep.resolve(); await running;
  });
}

test("export heartbeat: a genuinely hung render still fails its production watchdog", async () => {
  const audio = deferred(), h = load({ audio });
  h.context.audioStep = () => {
    const w = h.context.exportWatchdog(45, () => {});
    return w.guard(new Promise(() => {})).finally(() => w.stop());
  };
  const running = h.run(); await h.advance(61000); await running;
  assert.equal(h.jobs.get(h.job.id).status, "failed");
  assert.match(h.jobs.get(h.job.id).error, /the export stalled: nothing moved on for 60 s/);
  assert.equal(h.clientTimers(), 0);
});

test("export heartbeat: a tab that stops reporting still fails the unchanged server deadline", async () => {
  const h = load(); assert.equal(h.jobs.claim(h.job.id), true);
  await h.advance(121000);
  assert.equal(h.jobs.get(h.job.id).status, "failed");
  assert.match(h.jobs.get(h.job.id).error, /stopped reporting progress/);
});

for (const stage of ["prep", "finalize"]) {
  for (const duration of [30, 600]) {
    test(`export heartbeat: never-settling ${stage} expires after a duration-aware idle budget (${duration} s project)`, async () => {
      const h = load({ [stage]: { promise: new Promise(() => {}) }, duration });
      let settled = false;
      h.run().then(() => { settled = true; });
      const idleMs = Math.max(15 * 60 * 1000, duration * 2000);
      await h.advance(idleMs - 1000);
      assert.equal(h.jobs.get(h.job.id).status, "running", "healthy waiting gets its entire budget");
      assert.equal(h.jobs.get(h.job.id).progress, stage === "finalize" ? 0.73 : 0);
      await h.advance(132000);
      assert.equal(h.jobs.get(h.job.id).status, "failed", "unchanged server deadline eventually expires it");
      assert.match(h.jobs.get(h.job.id).error, /stopped reporting progress/);
      assert.equal(h.clientTimers(), 0, "no timer leaks even though the external promise never settled");
      assert.equal(settled, false, "the bounded heartbeat does not pretend to cancel an external promise");
      const count = h.reports.length; await h.advance(131000);
      assert.equal(h.reports.length, count, "no report leaks after budget exhaustion");
    });
  }
}

test("export heartbeat: real frame progress permits healthy jobs longer than the idle budget", async () => {
  const finalize = deferred(), h = load({ finalize }), running = h.run();
  for (const progress of [0.8, 0.85, 0.9, 0.95]) {
    await h.advance(800000);
    assert.equal(h.jobs.get(h.job.id).status, "running");
    await h.context.reportExportJob(h.job.id, { progress }, true);
  }
  finalize.resolve(); await running;
  assert.equal(h.jobs.get(h.job.id).status, "done");
  assert.equal(h.clientTimers(), 0);
});

test("export heartbeat: repeated reports of unchanged progress never renew the idle budget", async () => {
  const finalize = deferred(), h = load({ finalize }), running = h.run();
  for (let i = 0; i < 3; i++) {
    await h.advance(300000);
    await h.context.reportExportJob(h.job.id, { progress: 0.73 }, true);
  }
  await h.advance(131000);
  assert.equal(h.jobs.get(h.job.id).status, "failed");
  assert.equal(h.clientTimers(), 0);
  finalize.resolve(); await running;
});
