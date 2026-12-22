import assert from "node:assert/strict"
import test from "node:test"

test("dashboard decodes UTF-8 before rendering with the shared log viewer", async () => {
  let hooks
  globalThis.window = { atob, LiveDashboard: { registerCustomHooks: value => { hooks = value } } }
  try {
    await import("./dashboard.js")
    const payload = { entries: [{ kind: "info", message: "café 23 °C" }] }
    const logPayload = Buffer.from(JSON.stringify(payload)).toString("base64")
    const el = { dataset: { logPayload } }
    hooks.SharedE2ELogViewer.render.call({ el })
    const target = {}
    window.NixstasisE2ELogViewer.render(target, payload)
    assert.match(el.innerHTML, /café 23 °C/)
    assert.equal(el.innerHTML, target.innerHTML)
  } finally {
    delete globalThis.window
  }
})
