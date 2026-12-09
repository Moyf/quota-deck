'use strict'
const { createHash } = require('node:crypto')

// Display, visibility and response mapping never change where a credential is sent.
// The effective HTTP method is fixed to GET by the request implementation.
function requestIdentity(config) {
  return createHash('sha256').update(JSON.stringify([
    config.id, 'GET', config.request.url, config.request.allowPrivate ?? null,
    config.auth.env, config.auth.header, config.auth.prefix ?? ''
  ])).digest('hex')
}
module.exports = { requestIdentity }
