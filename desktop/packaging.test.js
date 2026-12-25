const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

test('desktop package defines a safe electron-builder layout', () => {
  const pkg = require('./package.json')
  assert.strictEqual(pkg.scripts.dist, 'npm run build:backend && electron-builder --win nsis --x64 --publish never')
  assert.strictEqual(pkg.scripts['dist:dir'], 'npm run build:backend && electron-builder --win --x64 --dir --publish never')
  assert.ok(pkg.scripts['build:backend'])

  const build = pkg.build
  assert.ok(build)
  assert.strictEqual(build.appId, 'com.interviewassistant.desktop')
  assert.strictEqual(build.productName, 'Peanuts DS')
  assert.strictEqual(pkg.appDisplayName, 'Peanuts DS')
  assert.strictEqual(build.win.icon, 'icon.ico')
  assert.ok(build.files.includes('icon.png'), 'window/taskbar icon must ship inside the app')
  assert.ok(build.files.includes('tray-icon.png'), 'tray icon must ship inside the app')
  assert.deepStrictEqual(build.directories, { output: 'dist' })
  for (const file of ['main.js', 'startupWindow.js', 'preload.js', 'runtimePaths.js', 'updater-notify.js', 'update-transport.js', 'update-cleanup.js', 'overlayInput.js', 'shortcutRegistry.js', 'bootstrap.js', 'singleInstance.js', 'log-redact.js', 'fatal-log.js', 'backend-lifecycle.js', 'lan-access.js', 'web-cache.js', 'displayGeometry.js']) {
    assert.ok(build.files.includes(file), `${file} must ship inside the app`)
  }
  for (const testOnly of ['update-fixtures.js', 'release-artifacts.js', 'release-artifacts.test.js', 'verify-packaged-app.js', 'verify-packaged-app.test.js', 'update-transport.test.js']) {
    assert.ok(!build.files.includes(testOnly), `${testOnly} is test/build-only and must not ship`)
  }
  assert.strictEqual(pkg.dependencies['electron-updater'], '6.8.11', 'runtime SDK version must be pinned')
  assert.strictEqual(pkg.devDependencies['electron-builder'], '26.15.3', 'blockmap validator pins the builder that wrote the map')

  // GitHub publish target + a fixed artifact name keep metadata, upload and the
  // actual file name in agreement (the SDK resolves latest.yml by that name).
  assert.deepStrictEqual(build.publish, [{ provider: 'github', owner: 'Checkzsy', repo: 'interview-assistant' }])
  assert.strictEqual(build.nsis.artifactName, 'Peanuts.DS.Setup.${version}.exe')

  const resources = build.extraResources
  assert.ok(resources.some((item) => item.to === 'backend'))
  assert.ok(!resources.some((item) => item.from === '../backend' && !item.filter))

  const frontend = resources.find((item) => item.to === 'frontend/dist')
  assert.strictEqual(frontend.from, '../frontend/dist')
  const starter = resources.find((item) => item.to === 'start.py')
  assert.strictEqual(starter.from, '../start.py')

  assert.deepStrictEqual(build.win.target, ['nsis'])
  assert.strictEqual(build.nsis.oneClick, false)
  assert.strictEqual(build.nsis.perMachine, false)
  assert.deepStrictEqual(build.electronLanguages, ['zh-CN', 'en-US'])
})

test('NSIS installer lets the user pick the installation directory', () => {
  const pkg = require('./package.json')

  assert.strictEqual(pkg.build.nsis.allowToChangeInstallationDirectory, true)
  // The appId (NSIS upgrade code) and the package name (userData folder) are the
  // upgrade identity; productName may change without creating a parallel install.
  assert.strictEqual(pkg.build.appId, 'com.interviewassistant.desktop')
  assert.strictEqual(pkg.build.productName, 'Peanuts DS')
  assert.strictEqual(pkg.build.nsis.oneClick, false)
  assert.strictEqual(pkg.build.nsis.perMachine, false)
})

test('installer script migrates the legacy in-install knowledge base before uninstalling', () => {
  // 1.2.x/1.3.0 stored kb.sqlite under resources/backend/.../data, which NSIS
  // deletes with $INSTDIR during an upgrade. The custom include must move it to
  // userData first, and customInit is the only hook that runs before that.
  const pkg = require('./package.json')
  assert.strictEqual(pkg.build.nsis.include, 'nsis/installer.nsh')

  const script = fs.readFileSync(path.join(__dirname, 'nsis', 'installer.nsh'), 'utf8')
  assert.match(script, /!macro\s+customInit/)
  assert.match(script, /\$APPDATA\\\$\{APP_PACKAGE_NAME\}\\data/, 'must target the Electron userData data dir')
  assert.match(script, /\\_internal\\data\\kb\.sqlite/, 'must recognise the packaged legacy layout')
  assert.match(script, /robocopy/, 'must copy rather than print a warning')
  assert.match(script, /\$\{IfNot\}\s+\$\{FileExists\}/, 'must not clobber an existing userData copy')

  // NSIS reads included files with the system ANSI code page, not -INPUTCHARSET.
  // A UTF-8 comment that cannot map to cp936/cp1252 aborts the installer build.
  const bytes = fs.readFileSync(path.join(__dirname, 'nsis', 'installer.nsh'))
  const nonAscii = bytes.findIndex((byte) => byte > 0x7f)
  assert.strictEqual(nonAscii, -1, `installer.nsh must stay ASCII-only; non-ASCII byte at offset ${nonAscii}`)
})

test('backend build stages the bundled whisper model before PyInstaller', () => {
  const pkg = require('./package.json')
  const stageScript = pkg.scripts['bundle:whisper']
  const verifyScript = pkg.scripts['verify:whisper']
  const script = pkg.scripts['build:backend']

  assert.ok(stageScript, 'bundle:whisper script must exist')
  assert.match(stageScript, /bundle_whisper_base\.py"?\s+stage\s+--dest/)
  assert.match(stageScript, /backend\\assets\\whisper-base/)
  assert.ok(verifyScript, 'verify:whisper script must exist')
  assert.match(verifyScript, /verify-packaged/)

  const stageIndex = script.indexOf('npm run bundle:whisper')
  const pyinstallerIndex = script.indexOf('PyInstaller')
  const verifyIndex = script.indexOf('npm run verify:whisper')

  assert.ok(stageIndex >= 0, 'build:backend must stage the bundled whisper model')
  assert.ok(pyinstallerIndex > stageIndex, 'model staging must run before PyInstaller')
  assert.ok(verifyIndex > pyinstallerIndex, 'packaged output must be verified after PyInstaller')
  assert.match(script, /--add-data\s+"%CD%\\\.\.\\backend\\assets;assets"/)
})

test('both dist entry points cannot skip the model staging step', () => {
  const pkg = require('./package.json')
  for (const name of ['dist', 'dist:dir']) {
    assert.match(pkg.scripts[name], /^npm run build:backend && electron-builder /, `${name} must build the backend first`)
  }
  // The backend build is what stages and verifies the model, so both targets
  // inherit the guarantee from this shared pre-step.
  const build = pkg.scripts['build:backend']
  assert.ok(build.includes('npm run bundle:whisper'))
  assert.ok(build.includes('npm run verify:whisper'))
})

test('frozen backend bundles the cffi runtime that soundcard imports', () => {
  // soundcard reaches Windows loopback (system audio) through cffi. PyInstaller
  // picked up _cffi_backend but not the cffi/pycparser modules, so the packaged
  // app silently lost every loopback device and only listed microphones.
  const pkg = require('./package.json')
  const script = pkg.scripts['build:backend']
  for (const mod of ['cffi', 'pycparser']) {
    assert.ok(
      script.includes(`--hidden-import ${mod}`) || script.includes(`--collect-all ${mod}`),
      `build:backend must bundle ${mod}; without it soundcard cannot import in the frozen app`
    )
  }
})

test('every first-party module transitively required by the entry points ships', () => {  // Walking the real require graph stops the failure mode where a new helper
  // (e.g. update-transport.js) is required by main.js but never packaged, so the
  // app only breaks in a built installer.
  const pkg = require('./package.json')
  const packaged = new Set(pkg.build.files)
  // electron-builder always rewrites package.json into the asar itself.
  packaged.add('package.json')
  const seen = new Set()
  const missing = []
  const queue = [pkg.main, 'preload.js']
  while (queue.length) {
    const name = queue.shift()
    if (seen.has(name)) continue
    seen.add(name)
    if (!packaged.has(name)) missing.push(name)
    if (!name.endsWith('.js')) continue
    const source = fs.readFileSync(path.join(__dirname, name), 'utf8')
    for (const match of source.matchAll(/require\(['"]\.\/([^'"]+)['"]\)/g)) {
      const dep = path.extname(match[1]) ? match[1] : `${match[1]}.js`
      if (!queue.includes(dep)) queue.push(dep)
    }
  }
  assert.deepStrictEqual(missing, [], 'build.files must include every first-party runtime module')
  assert.ok(seen.has('update-transport.js'), 'updater transport must be reachable from the packaged entry points')
})

test('application icon assets are present and match the display name', () => {
  const pkg = require('./package.json')
  const title = require('./app-title.json')
  assert.strictEqual(title.appDisplayName, pkg.appDisplayName, 'app-title.json must track package.json')

  const ico = fs.readFileSync(path.join(__dirname, 'icon.ico'))
  assert.strictEqual(ico.readUInt16LE(2), 1, 'icon.ico must be a Windows icon resource')
  assert.ok(ico.readUInt16LE(4) >= 4, 'icon.ico must embed several sizes for taskbar and installer')

  const pngSize = (file) => {
    const png = fs.readFileSync(path.join(__dirname, file))
    assert.deepStrictEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47], `${file} must be a PNG`)
    return [png.readUInt32BE(16), png.readUInt32BE(20)]
  }
  assert.deepStrictEqual(pngSize('icon.png'), [256, 256])
  assert.deepStrictEqual(pngSize('tray-icon.png'), [32, 32])
})

test('bundled model weights stay out of git', () => {
  const ignore = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8')
  const lines = ignore.split(/\r?\n/).map((line) => line.trim())
  assert.ok(
    lines.includes('backend/assets/whisper-base/'),
    '.gitignore must ignore the staged whisper model directory',
  )
})
