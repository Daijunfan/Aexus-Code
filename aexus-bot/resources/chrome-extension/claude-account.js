// Select the portal's visible account control and keep a receipt for the final Send click.
globalThis.aexusBindClaudeAccount = async (id, useClaudeModel) => {
  if (!['http://127.0.0.1:8766', 'http://localhost:8766'].includes(location.origin)) {
    throw Error('Claude 账号选择仅限本机工作台')
  }
  const response = await fetch('/api/status', { redirect: 'error', signal: AbortSignal.timeout(3000) })
  if (!response.ok) throw Error('无法读取 Claude 工作台账号')
  const { pools } = await response.json()
  const account = pools.find(pool => pool.id === id)
  if (!account?.label) throw Error('所选 Claude 账号已不可用')
  const accountButton = () => {
    const matches = [...document.querySelectorAll('#pools button.pool')].filter(button => {
      const label = [...(button.querySelector('.pool-name')?.childNodes ?? [])]
        .filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim()
      return label === account.label
    })
    return matches.length === 1 ? matches[0] : null
  }
  const claudeOption = () => document.querySelector('#model-menu [role="option"] img[alt="Claude"]')?.closest('button')
  const deadline = performance.now() + 3000
  while ((!accountButton() || (useClaudeModel && !claudeOption())) && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const button = accountButton()
  if (!button || button.disabled) throw Error('所选 Claude 账号当前不可用')
  if (button.getAttribute('aria-pressed') !== 'true') button.click()
  if (useClaudeModel && claudeOption()?.getAttribute('aria-selected') !== 'true') {
    if (document.querySelector('#model-menu')?.hidden) document.querySelector('button#model')?.click()
    claudeOption()?.click()
  }
  const verify = () => {
    if (accountButton()?.getAttribute('aria-pressed') !== 'true') throw Error('工作台未确认所选 Claude 账号，已停止发送')
    if (useClaudeModel && claudeOption()?.getAttribute('aria-selected') !== 'true') throw Error('工作台未确认 Claude 模型，已停止发送')
  }
  verify()
  return verify
}
