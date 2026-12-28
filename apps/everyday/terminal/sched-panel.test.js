"use strict";
// Where the schedule form goes on a phone: between the tabs and the soft keyboard.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC = fs.readFileSync(path.join(__dirname, "terminals.html"), "utf8");
const FN = SRC.match(/  function placeSched\(\) \{[\s\S]*?\n  \}\n/)[0];

function place({ touch = true, visible, offset = 0, frameTop = 25, height = 375 }) {
  const style = {}, body = {};
  const window = { innerHeight: height, frameElement: { getBoundingClientRect: () => ({ top: frameTop }) },
    top: { visualViewport: { height: visible, offsetTop: offset } } };
  vm.runInNewContext(FN + "placeSched();", { window, isTouch: touch, Math,
    document: { body, activeElement: body }, schedBtn: { getBoundingClientRect: () => ({ bottom: 33 }) },
    schedPanel: { style, contains: () => false, classList: { toggle: (c, on) => { style.tight = on; } } } });
  const top = parseInt(style.top, 10);
  return { top, tight: style.tight, bottom: top + parseInt(style.maxHeight, 10) };
}

test("the form ends above the keyboard, and keeps clear of the tabs when it can", () => {
  const up = place({ visible: 478, height: 750 });
  assert.equal(up.top, 37);
  assert.equal(up.tight, false);
  assert.equal(place({ visible: 384, height: 700 }).tight, true, "the explanation makes room");
  assert.ok(up.bottom <= 478 - 25, String(up.bottom));
  const sideways = place({ visible: 148 });
  assert.ok(sideways.top < 33, "no room to spare for the tabs");
  assert.ok(sideways.bottom <= 148 - 25, String(sideways.bottom));
});

test("a page iOS has scrolled up still shows the whole form", () => {
  const p = place({ visible: 200, offset: 100 });
  assert.ok(p.top >= 100 - 25 && p.bottom <= 300 - 25, JSON.stringify(p));
});

test("a desktop window goes by the frame alone", () => {
  assert.deepEqual(place({ touch: false, visible: 100, height: 700 }), { top: 37, tight: false, bottom: 692 });
});

test("a second click on a date field closes its calendar", () => {
  const fn = SRC.match(/  function clickCloses\(field\) \{[\s\S]*?\n  \}\n/)[0];
  const on = {}, field = { open: false, matches: () => field.open, blur: () => { field.open = false; },
    addEventListener: (n, f) => { on[n] = f; } };
  vm.runInNewContext(fn + "clickCloses(field);", { field });
  const click = () => {                 // Safari: a click opens it, and leaves an open one open
    on.mousedown();
    field.open = true;
    on.click({ preventDefault() {} });
    return field.open;
  };
  assert.deepEqual([click(), click(), click(), click()], [true, false, true, false]);
  field.matches = () => { throw new Error("unknown selector"); };
  assert.deepEqual([click(), click()], [true, true], "an older browser keeps its own way");
});

test("the time panel changes the hour, the minute or the half day, and nothing else", () => {
  const fn = SRC.match(/  function pickTime\([\s\S]*?\n  \}\n/)[0] + SRC.match(/  function pad2\(.*\n/)[0];
  const pick = vm.runInNewContext("(function () {" + fn + "return pickTime; })()");
  const _ = undefined;
  assert.equal(pick("18:48", "7", _, _, true), "19:48");
  assert.equal(pick("06:48", "7", _, _, true), "07:48");
  assert.equal(pick("18:48", "12", _, _, true), "12:48");
  assert.equal(pick("06:48", "12", _, _, true), "00:48");
  assert.equal(pick("18:48", _, "05", _, true), "18:05");
  assert.deepEqual(["00:10", "12:10", "18:10", "06:10"].map((v) => pick(v, _, _, "AM", true)), ["00:10", "00:10", "06:10", "06:10"]);
  assert.deepEqual(["00:10", "12:10", "18:10", "06:10"].map((v) => pick(v, _, _, "PM", true)), ["12:10", "12:10", "18:10", "18:10"]);
  assert.equal(pick("18:48", "07", _, _, false), "07:48");
  assert.equal(pick("", _, _, "PM", true), "12:00");
});
