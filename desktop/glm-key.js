'use strict'

document.body.dataset.theme = new URLSearchParams(location.search).get('theme') === 'light' ? 'light' : 'dark'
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
    error.textContent = '无法保存 GLM API Key'
  }
  error.hidden = false
  save.disabled = false
  field.focus()
})

document.querySelector('#cancel').addEventListener('click', () => window.glmKeyDialog.cancel())
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.glmKeyDialog.cancel()
})
