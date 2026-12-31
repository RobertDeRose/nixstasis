// Resolve a theme colour to hex through the cascade. Reading the custom property
// directly returns its raw text, such as light-dark(...), which ApexCharts and
// canvas cannot parse. Mixing 100% of the colour with "transparent" keeps it the
// same, but the browser then returns every notation, such as oklch(...), as
// "color(srgb <red> <green> <blue>)", with 0 for missing channels.
export const cssColor = (name, fallback) => {
  const probe = document.createElement("span")
  probe.style.display = "none"
  probe.style.color = `color-mix(in srgb, var(${name}, ${fallback}) 100%, transparent)`
  document.body.appendChild(probe)
  const channels = getComputedStyle(probe).color.match(/-?\d*\.?\d+(e-?\d+)?/g)
  probe.remove()

  if (!channels) {
    return fallback
  }

  const hex = (channel) =>
    Math.round(Math.min(1, Math.max(0, Number(channel))) * 255).toString(16).padStart(2, "0")
  return `#${channels.slice(0, 3).map(hex).join("")}`
}
