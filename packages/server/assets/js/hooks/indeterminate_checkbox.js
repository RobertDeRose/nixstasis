export default {
  mounted() {
    this.updateState()
  },
  updated() {
    this.updateState()
  },
  updateState() {
    const selectedCount = parseInt(this.el.dataset.selectedCount) || 0
    const totalCount = parseInt(this.el.dataset.totalCount) || 0

    this.el.checked = totalCount > 0 && selectedCount === totalCount
    this.el.indeterminate = selectedCount > 0 && !this.el.checked
  }
}
