const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const repoRoot = path.join(__dirname, '..');
const workflowPath = path.join(repoRoot, '.github', 'workflows', 'release-windows.yml');

test('Windows release workflow publishes a version-matched NSIS installer', () => {
  assert.equal(fs.existsSync(workflowPath), true, 'release workflow must exist');
  const source = fs.readFileSync(workflowPath, 'utf8');

  for (const required of [
    'windows-latest',
    'actions/checkout@v4',
    'actions/setup-node@v4',
    'actions/setup-python@v5',
    'actions/upload-artifact@v4',
    'contents: write',
    'npm ci',
    'npm run build',
    'npm run dist',
    'pyinstaller',
    'desktop/dist/*.exe',
    'softprops/action-gh-release@v2',
    'generate_release_notes: true',
  ]) {
    assert.match(source, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `missing ${required}`);
  }

  assert.match(source, /tags:[\s\S]*v\*\.\*\.\*/);
  assert.match(source, /v\\d\+\\\.\\d\+\\\.\\d\+/);
  assert.match(source, /github\.ref_name/);
  assert.match(source, /desktop\/package\.json/);
  assert.match(source, /package\.json.*version|version.*package\.json/s);
  assert.match(source, /if-no-files-found:\s*error/);
  assert.match(source, /fail_on_unmatched_files:\s*true/);
});

test('Windows release workflow rejects prerelease and mismatched versions', () => {
  const source = fs.readFileSync(workflowPath, 'utf8');
  assert.match(source, /stable|semver|prerelease/i);
  assert.match(source, /throw\s+['"]|throw new Error|exit 1|process\.exit\(1\)/);
  assert.match(source, /tag.*version|version.*tag/i);
});

test('Windows release workflow caches and verifies the bundled whisper model', () => {
  const source = fs.readFileSync(workflowPath, 'utf8');

  // 145MB model download per release; the Hugging Face cache is content-addressed.
  assert.match(source, /actions\/cache@v4/);
  assert.match(source, /\.cache[\/\\]huggingface/);

  // The staged model must exist in the PyInstaller output and the release must
  // fail loudly if a model-less installer would otherwise be published.
  assert.match(source, /whisper-base/);
  assert.match(source, /model\.bin/);
  assert.match(source, /Test-Path/);
  assert.match(source, /throw /);

  const distIndex = source.indexOf('npm run dist');
  const verifyIndex = source.lastIndexOf('whisper-base');
  assert.ok(distIndex >= 0 && verifyIndex > distIndex, 'packaged model must be verified after the installer build');
});

test('Windows release workflow validates the packaged app before publishing', () => {
  const source = fs.readFileSync(workflowPath, 'utf8');
  const distIndex = source.indexOf('npm run dist');
  const gateIndex = source.indexOf('node verify-packaged-app.js');
  const uploadIndex = source.indexOf('uses: actions/upload-artifact@v4');
  const publishIndex = source.indexOf('softprops/action-gh-release');
  assert.ok(distIndex >= 0, 'installer build must run');
  assert.ok(gateIndex > distIndex, 'packaged app gate must run after the build');
  assert.ok(uploadIndex > gateIndex, 'archive validation must precede artifact upload');
  assert.ok(publishIndex > gateIndex, 'archive validation must precede publishing');
  assert.match(source, /working-directory: desktop\s+shell: pwsh\s+run: \|\s+node verify-packaged-app\.js --version \(\$env:GITHUB_REF_NAME\.Substring\(1\)\)/);
});

test('Windows release workflow reports packaged sizes after validation and before upload or publishing', () => {
  const source = fs.readFileSync(workflowPath, 'utf8');
  const reportIndex = source.indexOf('- name: Report packaged size breakdown');
  assert.ok(reportIndex > source.indexOf('npm run dist'), 'size report must follow packaging');
  assert.ok(reportIndex > source.indexOf('node verify-packaged-app.js'), 'size report must follow packaged app validation');
  assert.ok(source.indexOf('uses: actions/upload-artifact@v4') > reportIndex, 'size report must precede upload');
  assert.ok(source.indexOf('softprops/action-gh-release') > reportIndex, 'size report must precede publishing');
  assert.match(source, /- name: Report packaged size breakdown\s+shell: pwsh\s+working-directory: desktop\s+run: \|\s+node scripts\/report-package-size\.js build\/backend\s+node scripts\/report-package-size\.js dist\/win-unpacked/);
});

test('desktop CI runs the package size report tests explicitly', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(source, /node --test[^\n]*\breport-package-size\.test\.js\b/);
});

test('CI, release, and visual snapshot workflows configure Node.js 26', () => {
  const requiredJobs = {
    'ci.yml': ['frontend', 'desktop', 'e2e-playwright', 'e2e-visual', 'e2e-smoke'],
    'release-windows.yml': ['release'],
    'update-visual-snapshots.yml': ['update'],
  };

  for (const [workflowName, jobNames] of Object.entries(requiredJobs)) {
    const filePath = path.join(repoRoot, '.github', 'workflows', workflowName);
    const workflow = yaml.load(fs.readFileSync(filePath, 'utf8'));
    const jobs = workflow.jobs ?? {};

    for (const jobName of jobNames) {
      const setupNodeSteps = (jobs[jobName]?.steps ?? []).filter((step) =>
        String(step.uses ?? '').startsWith('actions/setup-node@'),
      );
      assert.ok(setupNodeSteps.length > 0, `${filePath} job "${jobName}" must configure setup-node`);
    }

    for (const [jobName, job] of Object.entries(jobs)) {
      for (const step of job.steps ?? []) {
        if (!String(step.uses ?? '').startsWith('actions/setup-node@')) continue;
        const nodeVersion = step.with?.['node-version'];
        assert.ok(
          nodeVersion === '26' || nodeVersion === 26,
          `${filePath} job "${jobName}" setup-node must use Node.js 26`,
        );
      }
    }
  }
});

test('frontend and desktop packages require Node.js 26 or newer', () => {
  for (const packagePath of [
    path.join(repoRoot, 'frontend', 'package.json'),
    path.join(repoRoot, 'desktop', 'package.json'),
  ]) {
    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    const nodeEngine = packageJson.engines?.node;
    assert.equal(nodeEngine, '>=26', `${packagePath} must require Node.js >=26`);

    const lockPath = path.join(path.dirname(packagePath), 'package-lock.json');
    const packageLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(
      packageLock.packages?.['']?.engines?.node,
      nodeEngine,
      `${lockPath} root package engines.node must match ${packagePath}`,
    );
  }

  assert.equal(fs.readFileSync(path.join(repoRoot, '.nvmrc'), 'utf8').trim(), '26');
});

test('Windows release workflow smoke-tests the packaged capture worker before publishing', () => {
  const source = fs.readFileSync(workflowPath, 'utf8');
  const distIndex = source.indexOf('npm run dist');
  const captureIndex = source.indexOf('node verify-backend-capture.js');
  const uploadIndex = source.indexOf('uses: actions/upload-artifact@v4');
  const publishIndex = source.indexOf('softprops/action-gh-release');
  assert.ok(captureIndex > distIndex, 'capture smoke must run after the frozen backend is built');
  assert.ok(uploadIndex > captureIndex, 'capture smoke must precede artifact upload');
  assert.ok(publishIndex > captureIndex, 'capture smoke must precede publishing');
  assert.match(source, /verify-backend-capture\.js --backend build\/backend/);
});

test('desktop CI runs the packaged capture gate tests explicitly', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(source, /node --test[^\n]*\bverify-backend-capture\.test\.js\b/);
});

test('desktop CI runs the packaged app gate tests explicitly', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(source, /node --test[^\n]*\bverify-packaged-app\.test\.js\b/);
});

test('Windows release workflow smoke-tests the packaged backend startup before publishing', () => {
  const source = fs.readFileSync(workflowPath, 'utf8');
  const distIndex = source.indexOf('npm run dist');
  const startupIndex = source.indexOf('node verify-backend-startup.js');
  const uploadIndex = source.indexOf('uses: actions/upload-artifact@v4');
  const publishIndex = source.indexOf('softprops/action-gh-release');
  assert.ok(startupIndex > distIndex, 'startup smoke must run after the frozen backend is built');
  assert.ok(uploadIndex > startupIndex, 'startup smoke must precede artifact upload');
  assert.ok(publishIndex > startupIndex, 'startup smoke must precede publishing');
  assert.match(source, /verify-backend-startup\.js --backend build\/backend/);
});

test('desktop CI runs the packaged backend startup gate tests explicitly', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(source, /node --test[^\n]*\bverify-backend-startup\.test\.js\b/);
});

test('Windows release workflow smoke-tests soundcard import before publishing', () => {
  const source = fs.readFileSync(workflowPath, 'utf8');
  const distIndex = source.indexOf('npm run dist');
  const audioIndex = source.indexOf('node verify-backend-audio.js');
  const uploadIndex = source.indexOf('uses: actions/upload-artifact@v4');
  const publishIndex = source.indexOf('softprops/action-gh-release');
  assert.ok(audioIndex > distIndex, 'audio probe must run after the frozen backend is built');
  assert.ok(uploadIndex > audioIndex, 'audio probe must precede artifact upload');
  assert.ok(publishIndex > audioIndex, 'audio probe must precede publishing');
  assert.match(source, /verify-backend-audio\.js --backend build\/backend/);
});

test('desktop CI runs the packaged audio gate tests explicitly', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(source, /node --test[^\n]*\bverify-backend-audio\.test\.js\b/);
});

test('Windows release workflow gates publishing on the artifact validator', () => {
  const source = fs.readFileSync(workflowPath, 'utf8');

  // The validator CLI must run against the freshly built dist before upload.
  const distIndex = source.indexOf('npm run dist');
  const validatorIndex = source.indexOf('node release-artifacts.js');
  const publishIndex = source.indexOf('softprops/action-gh-release');
  assert.ok(distIndex >= 0, 'installer build must run');
  assert.ok(validatorIndex > distIndex, 'validator must run after the build');
  assert.ok(publishIndex > validatorIndex, 'publish must happen only after validation');
  assert.match(source, /release-artifacts\.js\s+--version/);

  // Differential updates need the blockmap and metadata next to the EXE, or the
  // SDK silently falls back to full downloads (or fails to see any release).
  for (const required of ['desktop/dist/\\*\\.exe\\.blockmap', 'desktop/dist/latest\\.yml']) {
    assert.match(source, new RegExp(required), `release must upload ${required}`);
  }
});
