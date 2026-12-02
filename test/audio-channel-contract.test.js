"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const ProjectOps = require("../project-ops.js");
const SeqLib = require("../sequences.js");
const { makeDataDir, readProject, seedProject, startMcp } = require("./helpers");

const boot = async (t, project) => {
  const dir = makeDataDir(t, project);
  const mcp = startMcp(t, dir);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });
  return { dir, mcp };
};

const channelClip = (audioChannel) => ({
  id: "c_channel", mediaId: "m_a", kind: "video", track: "V1", start: 5, duration: 1,
  props: { audioChannel, channelMode: "stereo", keepMe: true },
});

test("addClip and updateClip reject top-level audioChannel atomically, but allow legacy clips to be edited", async (t) => {
  const project = seedProject();
  project.clips[0].audioChannel = 1; // Legacy data is tolerated unless this operation adds the field anew.
  const { dir, mcp } = await boot(t, project);
  const before = readProject(dir);

  const badOps = [
    { op: "addClip", clip: { ...channelClip(0), audioChannel: 0 } },
    { op: "updateClip", id: "c_a", set: { audioChannel: 0 } },
  ];
  for (const op of badOps) {
    const result = await mcp.callTool("fablecut_patch_project", { ops: [
      { op: "setProject", set: { name: "must not be saved" } }, op,
    ] });
    assert.equal(result.isError, true, `${op.op} must refuse the legacy field`);
    assert.match(result.text, /use props\.audioChannel/);
    assert.deepEqual(readProject(dir), before, "a rejected batch must not be saved");
  }

  const edited = await mcp.callTool("fablecut_patch_project", {
    ops: [{ op: "updateClip", id: "c_a", set: { name: "Legacy clip edit" } }],
  });
  assert.equal(edited.isError, false, edited.text);
  const after = readProject(dir).clips[0];
  assert.equal(after.name, "Legacy clip edit");
  assert.equal(after.audioChannel, 1, "unrelated edits keep existing legacy data untouched");
});

test("audioChannel is null or a nonnegative integer in props on addClip and updateClip", () => {
  for (const invalid of [-1, 1.5, "0"]) {
    const added = seedProject();
    assert.throws(() => ProjectOps.applyPatch(added, [
      { op: "addClip", clip: channelClip(invalid) },
    ], {}), /props\.audioChannel must be null or a nonnegative integer/);
    assert.equal(added.clips.some((c) => c.id === "c_channel"), false);

    const updated = seedProject();
    updated.clips[0].props = { audioChannel: 0, keepMe: true };
    const before = JSON.stringify(updated);
    assert.throws(() => ProjectOps.applyPatch(updated, [
      { op: "updateClip", id: "c_a", set: { props: { audioChannel: invalid } } },
    ], {}), /props\.audioChannel must be null or a nonnegative integer/);
    assert.equal(JSON.stringify(updated), before, "invalid values must not be merged in");
  }

  const accepted = seedProject();
  ProjectOps.applyPatch(accepted, [
    { op: "addClip", clip: channelClip(null) },
    { op: "updateClip", id: "c_a", set: { props: { audioChannel: 0 } } },
  ], {});
  assert.equal(accepted.clips.find((c) => c.id === "c_channel").props.audioChannel, null);
  assert.equal(accepted.clips[0].props.audioChannel, 0);

  ProjectOps.applyPatch(accepted, [
    { op: "updateClip", id: "c_a", set: { props: { audioChannel: null } } },
  ], {});
  assert.equal(Object.hasOwn(accepted.clips[0].props, "audioChannel"), false, "null clears a prop on update");
});

test("canonical channel zero and sibling props survive a copied sequence and JSON save roundtrip", () => {
  const doc = seedProject();
  ProjectOps.applyPatch(doc, [
    { op: "addClip", clip: channelClip(0) },
    { op: "addSequence", id: "copy", name: "Copy", from: "open" },
  ], {});

  const saved = JSON.parse(JSON.stringify(doc));
  ProjectOps.checkProject(saved);
  for (const clip of [saved.clips.find((c) => c.id === "c_channel"), SeqLib.find(saved, "copy").clips.find((c) => c.id === "c_channel")]) {
    assert.equal(clip.props.audioChannel, 0);
    assert.equal(clip.props.channelMode, "stereo");
    assert.equal(clip.props.keepMe, true);
  }
});
