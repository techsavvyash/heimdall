(() => {
  const panel = document.querySelector(".install")
  const command = panel.querySelector("code")
  const hint = panel.querySelector(".hint")
  const buttons = panel.querySelectorAll("[data-sdk]")
  const status = panel.querySelector("output")
  const typescript = command.textContent
  const go = "go get github.com/techsavvyash/heimdall/sdk/go@v0.6.0"
  let timer

  for (const button of buttons) {
    button.addEventListener("click", () => {
      for (const tab of buttons) tab.setAttribute("aria-pressed", String(tab === button))
      const isGo = button.dataset.sdk === "go"
      command.textContent = isGo ? go : typescript
      hint.hidden = isGo
      status.value = ""
    })
  }

  panel.querySelector(".copy").addEventListener("click", async () => {
    clearTimeout(timer)
    try {
      await navigator.clipboard.writeText(command.textContent)
      status.value = "Copied!"
    } catch {
      const range = document.createRange()
      range.selectNodeContents(command)
      window.getSelection().removeAllRanges()
      window.getSelection().addRange(range)
      status.value = "Selected — press Ctrl/Cmd+C"
    }
    timer = setTimeout(() => { status.value = "" }, 2400)
  })
})()
