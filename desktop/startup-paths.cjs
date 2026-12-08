'use strict'

const fs = require('node:fs')
const path = require('node:path')

function configurePaths(app, { smoke, demo, env, smokeUserData }) {
  const userData = smoke ? smokeUserData : env.QUOTA_DECK_USER_DATA_DIR
  const home = smoke || demo ? undefined : env.QUOTA_DECK_HOME_DIR
  if (!smoke && userData && !path.isAbsolute(userData)) throw new Error('QUOTA_DECK_USER_DATA_DIR must be absolute')
  if (home && !path.isAbsolute(home)) throw new Error('QUOTA_DECK_HOME_DIR must be absolute')
  const target = userData || path.join(app.getPath('appData'), demo ? 'quota-deck-community-demo' : 'quota-deck-community')
  fs.mkdirSync(target, { recursive: true })
  app.setPath('userData', target)
  return home
}

module.exports = { configurePaths }
