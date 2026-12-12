import "../../../shared/e2e_log_viewer/viewer.js"
import IndeterminateCheckbox from "./hooks/indeterminate_checkbox.js"

window.LiveDashboard.registerCustomHooks({
  SharedE2ELogViewer: {
    mounted() {
      this.render()
    },
    updated() {
      this.render()
    },
    render() {
      if (!window.NixstasisE2ELogViewer) {
        return
      }

      const encoded = this.el.dataset.logPayload || ""
      if (!encoded) {
        this.el.innerHTML = ""
        return
      }

      try {
        const bytes = Uint8Array.from(window.atob(encoded), char => char.charCodeAt(0))
        const payload = JSON.parse(new TextDecoder().decode(bytes))
        window.NixstasisE2ELogViewer.render(this.el, payload)
      } catch (_err) {
        this.el.innerHTML = "<div class=\"text-danger\">Failed to render journey log.</div>"
      }
    }
  },
  IndeterminateCheckbox,
  PersistDetailsState: {
    mounted() {
      this.openKeys = new Set()
      this.restoreOpenState()
    },
    beforeUpdate() {
      this.captureOpenState()
    },
    updated() {
      this.restoreOpenState()
    },
    captureOpenState() {
      this.openKeys = new Set(
        Array.from(this.el.querySelectorAll("details[data-details-key][open]"))
          .map((details) => details.dataset.detailsKey)
      )
    },
    restoreOpenState() {
      if (!this.openKeys) {
        return
      }

      this.el.querySelectorAll("details[data-details-key]").forEach((details) => {
        details.open = this.openKeys.has(details.dataset.detailsKey)
      })
    }
  },
  PairDetailsPanels: {
    mounted() {
      this.bind()
    },
    updated() {
      this.bind()
    },
    destroyed() {
      this.unbind()
    },
    bind() {
      this.unbind()
      this.syncing = false
      this.listeners = []

      const detailsElements = Array.from(this.el.querySelectorAll("details[data-pair-group]"))

      detailsElements.forEach((details) => {
        const handler = () => {
          if (this.syncing) {
            return
          }

          const group = details.dataset.pairGroup
          if (!group) {
            return
          }

          this.syncing = true
          detailsElements.forEach((peer) => {
            if (peer === details || peer.dataset.pairGroup !== group) {
              return
            }
            peer.open = details.open
          })
          this.syncing = false
        }

        details.addEventListener("toggle", handler)
        this.listeners.push([details, handler])
      })
    },
    unbind() {
      if (!this.listeners) {
        return
      }

      this.listeners.forEach(([details, handler]) => {
        details.removeEventListener("toggle", handler)
      })
      this.listeners = []
    }
  },
  LocaleDuration: {
    mounted() {
      this.format()
    },
    updated() {
      this.format()
    },
    format() {
      const durationMs = Number(this.el.dataset.durationMs)
      if (!Number.isFinite(durationMs)) {
        return
      }

      if (Math.abs(durationMs) < 1000) {
        const formatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })
        this.el.textContent = `${formatter.format(Math.round(durationMs))} ms`
        return
      }

      const formatter = new Intl.NumberFormat(undefined, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1
      })
      this.el.textContent = `${formatter.format(durationMs / 1000)} s`
    }
  },
  ScrollIntoViewOnMount: {
    mounted() {
      window.requestAnimationFrame(() => {
        const yOffset = 96
        const top = this.el.getBoundingClientRect().top + window.pageYOffset - yOffset
        window.scrollTo({ top, behavior: "smooth" })
      })
    }
  }
})
