'use strict'

const query = new URLSearchParams(location.search)
document.body.dataset.theme = query.get('theme') === 'light' ? 'light' : 'dark'
if (query.get('extra') === '1') {
  document.title = '配置额外供应商 API'
  document.querySelector('label[for="key"]').textContent = '供应商 API Key'
}
const form = document.querySelector('#key-form')
const field = document.querySelector('#key')
const save = document.querySelector('#save')
const error = document.querySelector('#key-error')

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (save.disabled) return
  save.disabled = true
  error.hidden = true
  try {
    const result = await window.glmKeyDialog.save(field.value)
    if (result.ok) {
      field.value = ''
      window.glmKeyDialog.cancel()
      return
    }
    error.textContent = result.error
  } catch {
    error.textContent = query.get('extra') === '1' ? '无法保存供应商 API Key' : '无法保存 GLM API Key'
  }
  error.hidden = false
  save.disabled = false
  field.focus()
})

document.querySelector('#cancel').addEventListener('click', () => window.glmKeyDialog.cancel())
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.glmKeyDialog.cancel()
})
