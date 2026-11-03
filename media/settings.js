// Settings page script. Every change is sent to the extension, which saves it and sends the new state back,
// so the page always shows what is really saved.
;(() => {
  const vscode = acquireVsCodeApi()
  const $ = (id) => document.getElementById(id)
  const send = (msg) => vscode.postMessage(msg)
  const set = (key, value) => send({ type: 'set', key, value })
  let state

  function message(el, text, ok) {
    el.textContent = text
    el.className = 'message ' + (text ? (ok ? 'ok' : 'bad') : '')
  }

  // Switches and choice groups are found by data-setting, so new ones need no extra wiring.
  document.querySelectorAll('.switch[data-setting]').forEach((el) => {
    el.addEventListener('click', () => set(el.dataset.setting, el.getAttribute('aria-checked') !== 'true'))
  })
  document.querySelectorAll('[role="radiogroup"][data-setting]').forEach((group) => {
    const radios = [...group.querySelectorAll('[role="radio"]')]
    radios.forEach((r, i) => {
      r.addEventListener('click', () => set(group.dataset.setting, r.dataset.value))
      // Arrow keys move between options, as in a native radio group.
      r.addEventListener('keydown', (e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
        if (!step) return
        e.preventDefault()
        const next = radios[(i + step + radios.length) % radios.length]
        next.focus()
        next.click()
      })
    })
  })
  document.querySelectorAll('select[data-setting]').forEach((el) => {
    el.addEventListener('change', () => set(el.dataset.setting, 'number' in el.dataset ? Number(el.value) : el.value))
  })
  document.querySelectorAll('input[data-setting]').forEach((el) => {
    el.addEventListener('change', () => set(el.dataset.setting, el.value.trim()))
  })

  $('showKey').addEventListener('click', () => {
    const shown = $('apiKey').type === 'text'
    $('apiKey').type = shown ? 'password' : 'text'
    $('showKey').textContent = shown ? 'Show' : 'Hide'
  })
  $('saveKey').addEventListener('click', () => {
    const value = $('apiKey').value.trim()
    if (!value) return message($('keyMessage'), 'Paste a key first.', false)
    send({ type: 'saveKey', value })
  })
  $('apiKey').addEventListener('keydown', (e) => e.key === 'Enter' && $('saveKey').click())
  $('removeKey').addEventListener('click', () => send({ type: 'removeKey' }))
  $('testBtn').addEventListener('click', () => {
    $('testBtn').disabled = true
    message($('testMessage'), 'Testing…', true)
    send({ type: 'test' })
  })
  $('connectBtn').addEventListener('click', () => {
    $('connectBtn').disabled = true
    $('connectBtn').textContent = 'Connecting…'
    send({ type: 'connect' })
  })
  $('openJson').addEventListener('click', () => send({ type: 'openJson' }))
  $('tryBtn').addEventListener('click', () => {
    const text = $('tryText').value
    if (!text.trim()) return
    $('tryBtn').disabled = true
    $('tryResult').hidden = true
    message($('tryMessage'), 'Correcting…', true)
    send({ type: 'try', text })
  })

  function render(s) {
    const st = s.settings
    document.querySelectorAll('.switch[data-setting]').forEach((el) => {
      const key = el.dataset.setting
      el.setAttribute('aria-checked', String(key === 'history.enabled' ? st.historyEnabled : st[key]))
    })
    document.querySelectorAll('[role="radiogroup"][data-setting]').forEach((group) => {
      const value = st[group.dataset.setting]
      group.querySelectorAll('[role="radio"]').forEach((r) => {
        const on = r.dataset.value === value
        r.setAttribute('aria-checked', String(on))
        r.tabIndex = on ? 0 : -1
      })
    })
    document.querySelectorAll('select[data-setting]').forEach((el) => {
      const value = String(st[el.dataset.setting])
      // A value set by hand in settings.json still shows, as an extra option.
      if (![...el.options].some((o) => o.value === value)) el.add(new Option(value, value))
      el.value = value
    })

    $('masterLabel').textContent = `PromptPilot is ${st.enabled ? 'ON' : 'OFF'}`
    const custom = st.provider === 'openai-compatible'
    $('baseUrlField').hidden = !custom
    if (document.activeElement !== $('baseUrl')) $('baseUrl').value = st.baseUrl
    $('effortField').hidden = st.provider !== 'anthropic'
    if (document.activeElement !== $('model')) $('model').value = st.model
    $('modelList').replaceChildren(...s.models.map((m) => new Option(m, m)))

    $('apiKey').placeholder = s.hasKey ? 'Key saved. Paste a new one to replace it.' : st.provider === 'nvidia' ? 'Paste your nvapi- key' : 'Paste your API key'
    $('removeKey').hidden = !s.hasKey
    $('keyHelp').textContent =
      'Stored in your OS keychain, never in settings files.' +
      (st.provider === 'nvidia' && !s.hasKey ? ' No key yet? Get a free one at build.nvidia.com.' : '')

    $('claudeDot').className = 'dot ' + (s.claudeConnected ? 'ok' : 'bad')
    $('claudeTitle').textContent = s.claudeConnected ? 'Claude Code connected' : 'Claude Code not connected'
    $('claudeText').textContent = s.claudeConnected
      ? 'Prompts you send are corrected automatically.'
      : 'Connect once so prompts you send in Claude Code get corrected.'
    $('connectBtn').textContent = s.claudeConnected ? 'Reconnect' : 'Connect'
    $('connectBtn').disabled = false

    $('keyDot').className = 'dot ' + (s.hasKey ? 'ok' : 'bad')
    $('keyTitle').textContent = s.hasKey ? 'API key saved' : 'No API key yet'
    $('keyText').textContent = s.hasKey ? `${s.providerLabel} · stored in your OS keychain` : `Add your ${s.providerLabel} key below to start.`

    $('privacy').textContent = `Only your prompt text goes to ${s.providerLabel}, using your key. Code, file paths, commands and names are masked first. No PromptPilot server, no tracking.`
  }

  function showResult(r) {
    $('tryBtn').disabled = false
    if (!r.ok) {
      $('tryResult').hidden = true
      return message($('tryMessage'), r.message, false)
    }
    message($('tryMessage'), r.message, true)
    // Highlight protected tokens with text nodes only: prompt text is never parsed as HTML.
    const out = $('tryOutput')
    out.replaceChildren()
    const tokens = [...new Set(r.protected)].filter(Boolean).sort((a, b) => b.length - a.length)
    let rest = r.text
    while (rest) {
      let at = -1
      let hit = ''
      for (const t of tokens) {
        const i = rest.indexOf(t)
        if (i >= 0 && (at < 0 || i < at)) [at, hit] = [i, t]
      }
      if (at < 0) {
        out.append(rest)
        break
      }
      out.append(rest.slice(0, at))
      const mark = document.createElement('mark')
      mark.textContent = hit
      out.append(mark)
      rest = rest.slice(at + hit.length)
    }
    $('tryResult').hidden = false
  }

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'state') {
      state = data
      render(state)
    } else if (data.type === 'keyResult') {
      message($('keyMessage'), data.message, data.ok)
      if (data.ok) {
        $('apiKey').value = ''
        $('apiKey').type = 'password'
        $('showKey').textContent = 'Show'
      }
    } else if (data.type === 'testResult') {
      $('testBtn').disabled = false
      message($('testMessage'), data.message, data.ok)
    } else if (data.type === 'tryResult') {
      showResult(data)
    } else if (data.type === 'error') {
      // Any action that failed: put the buttons back so it can be retried.
      document.querySelectorAll('button:disabled').forEach((b) => (b.disabled = false))
      if (state) render(state)
    }
  })

  send({ type: 'ready' })
})()
