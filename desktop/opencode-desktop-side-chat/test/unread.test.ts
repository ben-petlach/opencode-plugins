import assert from "node:assert/strict"
import { test } from "node:test"
import { hasRunningDescendant, isSideTabUnread, markSeenIdle, observeWindowActive, sideTabStatus } from "../src/unread.ts"

function watchWindow(visibilityState: DocumentVisibilityState, focused: boolean) {
  const doc = Object.assign(new EventTarget(), { visibilityState, hasFocus: () => focused })
  const win = new EventTarget()
  const activity: boolean[] = []
  const stop = observeWindowActive(doc, win, active => activity.push(active))
  return { doc, win, activity, stop }
}

test("a window starts active only when visible and focused", () => {
  assert.deepEqual(watchWindow("visible", false).activity, [false])
  assert.deepEqual(watchWindow("visible", true).activity, [true])
  assert.deepEqual(watchWindow("hidden", true).activity, [false])
})

test("blur and focus update activity even if hasFocus is stale", () => {
  const blurred = watchWindow("visible", true)
  blurred.win.dispatchEvent(new Event("blur"))
  assert.deepEqual(blurred.activity, [true, false])

  const focused = watchWindow("visible", false)
  focused.win.dispatchEvent(new Event("focus"))
  focused.doc.visibilityState = "hidden"
  focused.win.dispatchEvent(new Event("focus"))
  assert.deepEqual(focused.activity, [false, true, false])
})

test("visibility changes recheck document focus", () => {
  const { doc, activity } = watchWindow("visible", true)
  doc.visibilityState = "hidden"
  doc.dispatchEvent(new Event("visibilitychange"))
  doc.visibilityState = "visible"
  doc.hasFocus = () => false
  doc.dispatchEvent(new Event("visibilitychange"))
  doc.hasFocus = () => true
  doc.dispatchEvent(new Event("visibilitychange"))
  assert.deepEqual(activity, [true, false, false, true])
})

test("stopping window observation removes all listeners", () => {
  const { doc, win, activity, stop } = watchWindow("visible", false)
  stop()
  doc.dispatchEvent(new Event("visibilitychange"))
  win.dispatchEvent(new Event("focus"))
  win.dispatchEvent(new Event("blur"))
  assert.deepEqual(activity, [false])
})

test("running side tabs and tabs with active workers are not unread", () => {
  assert.equal(isSideTabUnread({ running: true, idle: 20, tabViewedIdle: 10 }), false)
  assert.equal(isSideTabUnread({ running: false, hasActiveWorkers: true, idle: 20, tabViewedIdle: 10 }), false)
})

test("a side tab without a completion is not unread", () => {
  assert.equal(isSideTabUnread({ running: false }), false)
  assert.equal(isSideTabUnread({ running: false, viewed: 20, tabViewedIdle: 10 }), false)
})

test("parent read receipts do not clear a newer side tab completion", () => {
  assert.equal(isSideTabUnread({ running: false, idle: 20, viewed: 20, tabViewedIdle: 10 }), true)
  assert.equal(isSideTabUnread({ running: false, idle: 20, viewed: 30, tabViewedIdle: 0 }), true)
})

test("viewing a side tab clears unread until a later completion", () => {
  const tabViewedIdle = markSeenIdle(10, 20)
  assert.equal(tabViewedIdle, 20)
  assert.equal(isSideTabUnread({ running: false, idle: 20, viewed: 10, tabViewedIdle }), false)
  assert.equal(isSideTabUnread({ running: false, idle: 30, viewed: 30, tabViewedIdle }), true)
})

test("pre-upgrade threads use the server read receipt when no tab watermark exists", () => {
  assert.equal(isSideTabUnread({ running: false, idle: 20, viewed: 20 }), false)
  assert.equal(isSideTabUnread({ running: false, idle: 20, viewed: 30 }), false)
  assert.equal(isSideTabUnread({ running: false, idle: 20, viewed: 10 }), true)
  assert.equal(isSideTabUnread({ running: false, idle: 0 }), true)
})

test("marking a tab seen initializes its watermark and never moves it backward", () => {
  assert.equal(markSeenIdle(undefined, 20), 20)
  assert.equal(markSeenIdle(30, 20), 30)
})

test("working takes precedence over unread; otherwise seen and empty tabs are idle", () => {
  assert.equal(sideTabStatus({ running: true, idle: 20, tabViewedIdle: 10 }), "working")
  assert.equal(sideTabStatus({ running: false, hasActiveWorkers: true, idle: 20, tabViewedIdle: 10 }), "working")
  assert.equal(sideTabStatus({ running: false, hasActiveWorkers: true }), "working")
  assert.equal(sideTabStatus({ running: false, idle: 20, viewed: 20, tabViewedIdle: 10 }), "unread")
  assert.equal(sideTabStatus({ running: false, idle: 20, tabViewedIdle: 20 }), "idle")
  assert.equal(sideTabStatus({ running: false }), "idle")
})

const family = [
  { id: "nested", parentID: "worker" },
  { id: "deep", parentID: "nested" },
  { id: "worker", parentID: "side" },
  { id: "unrelated", parentID: "other-side" },
]

test("finds a running direct worker or a running multi-hop descendant", () => {
  assert.equal(hasRunningDescendant(family, "side", id => id === "worker"), true)
  assert.equal(hasRunningDescendant(family, "side", id => id === "deep"), true)
})

test("running unrelated sessions and the root do not count as workers", () => {
  assert.equal(hasRunningDescendant(family, "side", id => id === "unrelated" || id === "side"), false)
  assert.equal(hasRunningDescendant(family, "missing", () => true), false)
})

test("cyclic worker links are visited once without suppressing running descendants", () => {
  const cyclic = [...family, { id: "side", parentID: "deep" }, { id: "worker", parentID: "nested" }]
  const checked: string[] = []
  assert.equal(hasRunningDescendant(cyclic, "side", id => { checked.push(id); return false }), false)
  assert.deepEqual(checked.sort(), ["deep", "nested", "worker"])
  assert.equal(hasRunningDescendant(cyclic, "side", id => id === "deep"), true)
})
