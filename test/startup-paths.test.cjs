'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { configurePaths } = require('../desktop/startup-paths.cjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-deck-path-test-'))
const app = { getPath: () => root, setPath: (key, value) => { assert.equal(key, 'userData'); assert.ok(fs.statSync(value).isDirectory()); app.target = value } }
test('creates a new isolated directory and accepts an existing one', () => {
  const dir = path.join(root, 'new', 'profile')
  for (let i = 0; i < 2; i++) assert.equal(configurePaths(app, { env: { QUOTA_DECK_USER_DATA_DIR: dir, QUOTA_DECK_HOME_DIR: path.join(root, 'fictional-home') } }), path.join(root, 'fictional-home'))
  assert.equal(app.target, dir)
})
test('uses distinct default and demo directories', () => {
  configurePaths(app, { env: {} }); assert.equal(app.target, path.join(root, 'quota-deck-community'))
  configurePaths(app, { demo: true, env: { QUOTA_DECK_HOME_DIR: 'relative' } }); assert.equal(app.target, path.join(root, 'quota-deck-community-demo'))
})
test('rejects invalid active paths, but smoke ignores both overrides', () => {
  assert.throws(() => configurePaths(app, { env: { QUOTA_DECK_USER_DATA_DIR: 'relative' } }), /QUOTA_DECK_USER_DATA_DIR/)
  assert.throws(() => configurePaths(app, { env: { QUOTA_DECK_HOME_DIR: 'relative' } }), /QUOTA_DECK_HOME_DIR/)
  const file = path.join(root, 'file'); fs.writeFileSync(file, '')
  assert.throws(() => configurePaths(app, { env: { QUOTA_DECK_USER_DATA_DIR: file } }))
  const dir = path.join(root, 'smoke')
  assert.equal(configurePaths(app, { smoke: true, demo: true, smokeUserData: dir, env: { QUOTA_DECK_USER_DATA_DIR: 'relative', QUOTA_DECK_HOME_DIR: 'relative' } }), undefined)
  assert.equal(app.target, dir)
})
