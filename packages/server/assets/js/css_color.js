// Resolve a theme colour to hex through the cascade. Reading the custom property
// directly returns its raw text, such as light-dark(...), which ApexCharts and
// canvas cannot parse. Mixing the colour with itself makes the browser convert
// every notation, such as oklch(...), to "color(srgb <red> <green> <blue>)",
// where a channel can be "none", which means 0.
export const cssColor = (name, fallback) => {
  const color = `var(${name}, ${fallback})`
  const probe = document.createElement("span")
  probe.style.display = "none"
  probe.style.color = `color-mix(in srgb, ${color}, ${color})`
  document.body.appendChild(probe)
  const channels = getComputedStyle(probe).color.match(/none|-?\d*\.?\d+(e-?\d+)?/g)
  probe.remove()

  if (!channels) {
    return fallback
  }

  const hex = (channel) =>
    Math.round(Math.min(1, Math.max(0, Number(channel) || 0)) * 255).toString(16).padStart(2, "0")
  return `#${channels.slice(0, 3).map(hex).join("")}`
}
