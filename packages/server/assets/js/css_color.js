// Resolve a colour through the cascade to red, green, blue and alpha from 0 to
// 1, without alpha if it is opaque. Mixing 100% of the colour with "transparent"
// keeps it the same, but the browser then returns every notation, such as
// oklch(...), as "color(srgb <red> <green> <blue> / <alpha>)", with 0 for
// missing channels.
const srgb = (color) => {
  const probe = document.createElement("span")
  probe.style.display = "none"
  probe.style.color = `color-mix(in srgb, ${color} 100%, transparent)`
  document.body.appendChild(probe)
  const channels = getComputedStyle(probe).color.match(/-?\d*\.?\d+(e-?\d+)?/g)
  probe.remove()
  return channels?.map((channel) => Math.min(1, Math.max(0, Number(channel))))
}

// Return a theme colour as opaque hex. Reading the custom property directly
// returns its raw text, such as light-dark(...), which ApexCharts and canvas
// cannot parse. ApexCharts also misreads translucent hex in gradients, so blend
// translucent colours with the page background, where charts and bars appear.
export const cssColor = (name, fallback) => {
  const color = srgb(`var(${name}, ${fallback})`)

  if (!color) {
    return fallback
  }

  const [red, green, blue, alpha = 1] = color
  const page = srgb("var(--color-base-100, white)")
  const hex = (channel, index) =>
    Math.round((channel * alpha + page[index] * (1 - alpha)) * 255).toString(16).padStart(2, "0")
  return `#${[red, green, blue].map(hex).join("")}`
}
