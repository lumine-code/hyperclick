"use strict";

// Run against a fresh drive.js window. See README.md for setup.
const path = require("node:path");
const { parseArgs } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const assert = require("node:assert/strict");

async function install(home, runId) {
  const editors = lumine.workspace.getTextEditors();
  if (
    process.env.LUMINE_HOME !== home ||
    process.env.LUMINE_DISABLE_WINDOW_STATE_PERSISTENCE !== "1" ||
    window.hyperclickBenchmark ||
    editors.length > 1 ||
    editors.some((e) => e.getPath() || !e.isEmpty() || e.getFileState() !== "unmodified")
  ) {
    throw new Error("Launch an isolated, empty drive.js window with the specified home");
  }
  const main = lumine.packages.getActivePackage("hyperclick").mainModule;
  const previous = lumine.config.get("hyperclick.hoverDelay");
  const editor = await lumine.workspace.open();
  const element = editor.getElement();
  const view = element.getComponent();
  const controller = main.editors.get(editor);
  const frame = () => new Promise(requestAnimationFrame);
  const metrics = (values) => {
    const sorted = values.toSorted((a, b) => a - b);
    const quantile = (q) => Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(3));
    return { p50: quantile(0.5), p95: quantile(0.95), max: quantile(1) };
  };
  let lookups = 0,
    events = 0,
    animation,
    lease;
  const late = Promise.withResolvers();
  let signal;
  const count = (event) => {
    if (event.isTrusted && event.altKey) events++;
  };
  const dispose = () => {
    cancelAnimationFrame(animation);
    element.removeEventListener("mousemove", count);
    lease?.dispose();
    late.resolve();
    editor.destroy();
    if (previous === undefined) lumine.config.unset("hyperclick.hoverDelay");
    else lumine.config.set("hyperclick.hoverDelay", previous);
    delete window.hyperclickBenchmark;
  };
  window.hyperclickBenchmark = { dispose, runId };
  editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
  editor.setSoftWrapped(false);
  editor.setText("alpha.beta.gamma unclaimedSymbol late\n".repeat(400));
  editor.setCursorBufferPosition([0, 0]);
  element.setScrollTop(0);
  lease = main.consumeHyperclick({
    providerName: "benchmark",
    priority: Number.MAX_SAFE_INTEGER,
    getSuggestionForWord(source, text, range, context) {
      if (source !== editor) return;
      lookups++;
      if (text === "late") {
        signal = context.signal;
        return late.promise;
      }
      if (text === "alpha")
        return {
          range: range.constructor.fromObject([
            [0, 0],
            [0, 16],
          ]),
          callback() {},
        };
    },
  });
  lumine.config.set("hyperclick.hoverDelay", 0);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const idle = [];
  let last = await frame();
  for (let i = 0; i < 30; i++) {
    const now = await frame();
    idle.push(now - last);
    last = now;
  }
  element.setScrollTop(0);
  view.updateSync();
  const origin = view.refs.lineTiles.getBoundingClientRect();
  const positions = Array.from({ length: 36 }, (_, column) => {
    const { left, top } = view.pixelPositionForScreenPosition(
      editor.screenPositionForBufferPosition([0, column]),
    );
    const clientX = origin.left + left + 1,
      clientY = origin.top + top + view.getLineHeight() / 2;
    return { clientX, clientY, target: document.elementFromPoint(clientX, clientY), altKey: true };
  });
  if (positions.some((p) => !element.contains(p.target)))
    throw new Error("Pointer fixture is not visible");
  const move = (column) => controller.didMouseMove(positions[column]);
  move(1);
  await controller.request?.promise;
  await frame();
  if (!controller.suggestion || !document.hasFocus())
    throw new Error("Missing hover or window focus");
  const samples = [];
  for (let pass = 0; pass < 25; pass++) {
    const start = performance.now();
    for (let i = 0; i < 500; i++) move(1 + (i % 3));
    if (pass) samples.push(performance.now() - start);
  }
  const before = lookups;
  for (let i = 0; i < 10; i++) {
    move(18 + (i % 4));
    await controller.request?.promise;
  }
  const declines = lookups - before;
  if (controller.suggestion) throw new Error("A provider claimed the negative fixture");
  move(34);
  controller.didLeave();
  late.resolve({ range: editor.getBuffer().getRange(), callback() {} });
  await frame();
  const cancelled = signal?.aborted && !controller.suggestion;
  lumine.config.set("hyperclick.hoverDelay", 100);
  element.addEventListener("mousemove", count);
  const gaps = [];
  let missing = 0,
    replaced = 0;
  window.hyperclickBenchmark.start = async () => {
    for (
      let i = 0;
      i < 240 &&
      (!controller.markers.length || !element.querySelector(".highlights .hyperclick .region"));
      i++
    )
      await frame();
    const marker = controller.markers[0];
    if (!marker)
      throw new Error(
        "Trusted input did not show a link " +
          JSON.stringify({
            events,
            lookups,
            signal: signal?.aborted,
            point: controller.pointerPosition,
            focused: document.hasFocus(),
          }),
      );
    last = await frame();
    const sample = (now) => {
      gaps.push(now - last);
      last = now;
      const region = element.querySelector(".highlights .hyperclick .region");
      if (
        !region?.getBoundingClientRect().width ||
        getComputedStyle(view.refs.scrollContainer).cursor !== "pointer"
      )
        missing++;
      if (controller.markers[0] !== marker) replaced++;
      animation = requestAnimationFrame(sample);
    };
    animation = requestAnimationFrame(sample);
  };
  window.hyperclickBenchmark.finish = () => {
    cancelAnimationFrame(animation);
    const cadenceMs = metrics(idle).p50;
    return {
      electron: process.versions.electron,
      packages: lumine.packages.getActivePackages().length,
      themes: lumine.themes.getActiveThemeNames(),
      viewport: [element.clientWidth, element.clientHeight],
      wrap: editor.isSoftWrapped(),
      focused: document.hasFocus(),
      cadenceMs,
      moves500Ms: metrics(samples),
      declines,
      cancelled,
      events,
      frames: gaps.length,
      missing,
      replaced,
      frameMs: metrics(gaps),
      missed: gaps.reduce((sum, gap) => sum + Math.max(0, Math.round(gap / cadenceMs) - 1), 0),
    };
  };
  return [1, 3, 5, 7, 9, 10, 12, 14].map((i) => ({
    x: positions[i].clientX,
    y: positions[i].clientY,
  }));
}

async function run() {
  const {
    values: { home, port },
  } = parseArgs({ options: { home: { type: "string" }, port: { type: "string" } } });
  assert.ok(
    home && port && process.env.LUMINE_RESOURCE_PATH,
    "Pass --home and --port and set LUMINE_RESOURCE_PATH",
  );
  const { connect } = require(path.resolve(process.env.LUMINE_RESOURCE_PATH, "script/drive.js"));
  const client = await connect({ port: Number(port) });
  const runId = JSON.stringify(crypto.randomUUID());
  const move = (point) =>
    client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      button: "none",
      buttons: 0,
      modifiers: 1,
      ...point,
    });
  try {
    const [first, ...rest] = await client.evaluate(
      `(${install})(${JSON.stringify(path.resolve(home))}, ${runId})`,
    );
    await move(first);
    await client.evaluate("window.hyperclickBenchmark.start()");
    for (const point of rest) {
      await move(point);
      await delay(19);
    }
    await delay(160);
    const report = await client.evaluate("window.hyperclickBenchmark.finish()");
    console.log(JSON.stringify(report));
    assert.ok(
      report.focused && report.cancelled && report.events >= 8 && report.frames > 0,
      "Incomplete gesture",
    );
    assert.equal(report.missing, 0, "Missing link frames");
    assert.equal(report.replaced, 0, "Replaced link markers");
  } finally {
    try {
      await client.evaluate(
        `if (window.hyperclickBenchmark?.runId === ${runId}) window.hyperclickBenchmark.dispose()`,
      );
    } finally {
      client.close();
    }
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
