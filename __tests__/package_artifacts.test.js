const fs = require('fs');
const fsPromises = require('fs/promises');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const core = require('@actions/core');
const { packageCodeArtifacts } = require('../index');

jest.mock('@actions/core');
jest.mock('adm-zip', () => {
  const actual = jest.requireActual('adm-zip');
  return jest.fn((...args) => actual(...args));
});

const RealAdmZip = jest.requireActual('adm-zip');

describe('Package Artifacts Tests', () => {
  let sandbox;
  let workspace;
  let artifactsDir;
  let tempDir;

  const write = (relativePath, content = 'content') => {
    const fullPath = path.join(workspace, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
    return fullPath;
  };

  const link = (target, relativePath) => {
    const fullPath = path.join(workspace, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.symlinkSync(target, fullPath);
  };

  const packageArtifacts = (dir = 'dist') => packageCodeArtifacts(dir);

  const zipFilesLeft = () => fs.readdirSync(tempDir).filter((name) => name.endsWith('.zip'));

  const readZip = (zipPath) => {
    const contents = {};
    for (const entry of new AdmZip(zipPath).getEntries()) {
      if (!entry.isDirectory) {
        contents[entry.entryName] = entry.getData().toString();
      }
    }
    return contents;
  };

  const entryNames = (zipPath) => new AdmZip(zipPath).getEntries().map((entry) => entry.entryName);

  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'package-artifacts-'));
    workspace = path.join(sandbox, 'workspace');
    artifactsDir = path.join(workspace, 'dist');
    tempDir = path.join(sandbox, 'tmp');
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.mkdirSync(tempDir);
    jest.spyOn(process, 'cwd').mockReturnValue(workspace);
    jest.spyOn(os, 'tmpdir').mockReturnValue(tempDir);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  describe('packaging', () => {
    test('should package files and nested directories', async () => {
      write('dist/index.js', 'handler');
      write('dist/lib/util.js', 'util');
      write('dist/lib/deep/data.json', '{}');

      const zipPath = await packageArtifacts();

      expect(readZip(zipPath)).toEqual({
        'index.js': 'handler',
        'lib/util.js': 'util',
        'lib/deep/data.json': '{}'
      });
      expect(core.info).toHaveBeenCalledWith('Creating ZIP file with standard options');
    });

    test('should add entries for nested directories but not for top-level ones', async () => {
      write('dist/lib/deep/data.json', '{}');

      const zipPath = await packageArtifacts();

      expect(entryNames(zipPath).sort()).toEqual(['lib/deep/', 'lib/deep/data.json']);
    });

    test('should stamp entries with the packaging time', async () => {
      const oldFile = write('dist/old.txt');
      fs.utimesSync(oldFile, 0, 0);
      const before = Date.now();

      const zipPath = await packageArtifacts();

      const entryTime = new AdmZip(zipPath).getEntry('old.txt').header.time.getTime();
      expect(entryTime).toBeGreaterThanOrEqual(before - 2000);
      expect(entryTime).toBeLessThanOrEqual(Date.now() + 2000);
    });

    test('should package hidden files and empty directories', async () => {
      write('dist/index.js');
      write('dist/.env', 'A=1');
      write('dist/.config/settings', 'B=2');
      fs.mkdirSync(path.join(artifactsDir, 'lib', 'empty'), { recursive: true });

      const zipPath = await packageArtifacts();

      expect(readZip(zipPath)).toMatchObject({ '.env': 'A=1', '.config/settings': 'B=2' });
      expect(entryNames(zipPath)).toContain('lib/empty/');
    });

    test('should keep file permissions', async () => {
      const script = write('dist/run.sh', '#!/bin/sh\n');
      fs.chmodSync(script, 0o755);

      const zipPath = await packageArtifacts();

      const entry = new AdmZip(zipPath).getEntry('run.sh');
      expect((entry.header.attr >>> 16) & 0o777).toBe(0o755);
    });

    test('should write the ZIP to an unpredictable path in the temp directory', async () => {
      write('dist/index.js');

      const first = await packageArtifacts();
      const second = await packageArtifacts();

      expect(path.dirname(first)).toBe(tempDir);
      expect(path.basename(first)).toMatch(/^lambda-function-[0-9a-f-]{36}\.zip$/);
      expect(second).not.toBe(first);
    });

    test('should accept an absolute path inside the working directory', async () => {
      write('dist/index.js', 'handler');

      const zipPath = await packageArtifacts(artifactsDir);

      expect(readZip(zipPath)).toEqual({ 'index.js': 'handler' });
    });

    test('should log the ZIP contents after creation', async () => {
      write('dist/index.js', 'handler');

      await packageArtifacts();

      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('ZIP verification passed - contains 1 entries'));
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('index.js (7 bytes)'));
    });
  });

  describe('errors', () => {
    test('should throw error for empty artifacts directory', async () => {
      await expect(packageArtifacts()).rejects.toThrow(
        `Code artifacts directory '${artifactsDir}' is empty, no files to package`
      );
    });

    test('should throw error when artifacts directory does not exist', async () => {
      await expect(packageArtifacts('missing')).rejects.toThrow(
        `Code artifacts directory '${path.join(workspace, 'missing')}' does not exist or is not accessible`
      );
    });

    test('should throw error when the path is outside the working directory', async () => {
      await expect(packageArtifacts('../../etc')).rejects.toThrow('Security error: Path traversal attempt detected');
      expect(core.error).toHaveBeenCalledWith(expect.stringContaining('Failed to package artifacts: Security error'));
    });

    test('should throw ZIP validation error when stat fails', async () => {
      write('dist/index.js');
      jest.spyOn(fsPromises, 'stat').mockRejectedValue(new Error('Stat failed'));

      await expect(packageArtifacts()).rejects.toThrow('ZIP validation failed: Stat failed');
      expect(zipFilesLeft()).toEqual([]);
    });

    test('should handle error during zip creation', async () => {
      write('dist/index.js');
      AdmZip.mockImplementationOnce(() => {
        const zip = new RealAdmZip();
        zip.writeZip = () => {
          throw new Error('Failed to write zip');
        };
        return zip;
      });

      await expect(packageArtifacts()).rejects.toThrow('Failed to write zip');
      expect(core.error).toHaveBeenCalledWith('Failed to package artifacts: Failed to write zip');
    });

    test('should refuse entries that are not regular files or directories', async () => {
      write('dist/index.js');
      const realLstat = fsPromises.lstat;
      jest.spyOn(fsPromises, 'lstat').mockImplementation(async (target) => {
        const stats = await realLstat(target);
        if (path.basename(target) === 'index.js') {
          stats.isFile = () => false;
        }
        return stats;
      });

      await expect(packageArtifacts()).rejects.toThrow(
        '\'index.js\' is not a regular file or directory and cannot be packaged'
      );
    });
  });

  describe('Git metadata', () => {
    test('should not package .git when the artifacts directory is the repository root', async () => {
      write('index.js', 'handler');
      write('.git/config', 'extraheader = AUTHORIZATION: basic secret-token');
      write('.gitignore', 'node_modules');
      fs.rmSync(artifactsDir, { recursive: true });

      const zipPath = await packageArtifacts('.');

      expect(readZip(zipPath)).toEqual({ 'index.js': 'handler', '.gitignore': 'node_modules' });
      expect(fs.readFileSync(zipPath).includes('secret-token')).toBe(false);
      expect(core.info).toHaveBeenCalledWith('Skipping Git metadata: .git');
    });

    test('should not package nested .git directories or .git files', async () => {
      write('dist/index.js', 'handler');
      write('dist/vendor/lib/.git/config', 'secret-token');
      write('dist/submodule/.git', 'gitdir: ../../.git/modules/submodule');
      write('dist/submodule/code.js', 'code');

      const zipPath = await packageArtifacts();

      expect(readZip(zipPath)).toEqual({ 'index.js': 'handler', 'submodule/code.js': 'code' });
    });

    test('should not package Git metadata spelled in a different letter case', async () => {
      write('dist/index.js', 'handler');
      write('dist/.GIT/config', 'secret-token');
      write('dist/vendor/.Git/config', 'secret-token');
      write('dist/vendor/code.js', 'code');

      const zipPath = await packageArtifacts();

      expect(readZip(zipPath)).toEqual({ 'index.js': 'handler', 'vendor/code.js': 'code' });
    });

    test('should throw error when only Git metadata is present', async () => {
      write('dist/.git/config', 'secret-token');

      await expect(packageArtifacts()).rejects.toThrow(
        `Code artifacts directory '${artifactsDir}' contains no files to package`
      );
    });

    test('should refuse a link that resolves to Git metadata', async () => {
      write('index.js', 'handler');
      write('.git/config', 'secret-token');
      link('.git/config', 'settings.ini');
      fs.rmSync(artifactsDir, { recursive: true });

      await expect(packageArtifacts('.')).rejects.toThrow(
        'Security error: Symbolic link \'settings.ini\' resolves to Git metadata'
      );
    });

    test('should refuse an artifacts directory that is a link to Git metadata', async () => {
      write('.git/config', 'secret-token');
      fs.rmSync(artifactsDir, { recursive: true });
      link('.git', 'dist');

      await expect(packageArtifacts()).rejects.toThrow(
        `Security error: Code artifacts directory '${artifactsDir}' resolves to Git metadata`
      );
    });
  });

  describe('symbolic links', () => {
    let outsideDir;

    beforeEach(() => {
      outsideDir = path.join(sandbox, 'outside');
      fs.mkdirSync(outsideDir);
      fs.writeFileSync(path.join(outsideDir, 'credentials'), 'secret-token');
    });

    test('should package the target of a link that stays inside the artifacts directory', async () => {
      write('dist/lib/util.js', 'util');
      link('lib/util.js', 'dist/alias.js');
      link('lib', 'dist/lib-alias');
      link(path.join(artifactsDir, 'lib', 'util.js'), 'dist/absolute-alias.js');

      const zipPath = await packageArtifacts();

      expect(readZip(zipPath)).toEqual({
        'lib/util.js': 'util',
        'alias.js': 'util',
        'lib-alias/util.js': 'util',
        'absolute-alias.js': 'util'
      });
    });

    test('should refuse a top-level link to a file outside the artifacts directory', async () => {
      write('dist/index.js');
      link(path.join(outsideDir, 'credentials'), 'dist/runner-environment.bin');

      await expect(packageArtifacts()).rejects.toThrow(
        'Security error: Symbolic link \'runner-environment.bin\' resolves to'
      );
      expect(core.error).toHaveBeenCalledWith(expect.stringContaining('outside the code artifacts directory'));
    });

    test('should refuse a nested relative link to a file outside the artifacts directory', async () => {
      write('dist/index.js');
      link('../../../../outside/credentials', 'dist/a/b/data.bin');

      await expect(packageArtifacts()).rejects.toThrow('Security error: Symbolic link \'a/b/data.bin\' resolves to');
    });

    test('should refuse a link to a directory outside the artifacts directory', async () => {
      write('dist/index.js');
      link(outsideDir, 'dist/vendor');

      await expect(packageArtifacts()).rejects.toThrow('Security error: Symbolic link \'vendor\' resolves to');
    });

    test('should refuse a link to a sibling directory in the working directory', async () => {
      write('dist/index.js');
      write('packages/shared/index.js');
      link('../../packages/shared', 'dist/node_modules/shared');

      await expect(packageArtifacts()).rejects.toThrow(
        'Security error: Symbolic link \'node_modules/shared\' resolves to'
      );
    });

    test('should refuse a link to a sibling whose name starts with the artifacts directory name', async () => {
      write('dist/index.js');
      write('dist-secrets/credentials', 'secret-token');
      link('../dist-secrets/credentials', 'dist/data.bin');

      await expect(packageArtifacts()).rejects.toThrow('Security error: Symbolic link \'data.bin\' resolves to');
    });

    test('should refuse a chain of links that ends outside the artifacts directory', async () => {
      write('dist/index.js');
      link('second', 'dist/first');
      link(path.join(outsideDir, 'credentials'), 'dist/second');

      await expect(packageArtifacts()).rejects.toThrow('Security error: Symbolic link \'first\' resolves to');
    });

    test('should refuse an outside link reached through a linked directory', async () => {
      write('dist/index.js');
      link(path.join(outsideDir, 'credentials'), 'dist/real/leak.bin');
      link('real', 'dist/alias');

      await expect(packageArtifacts()).rejects.toThrow('Security error: Symbolic link');
    });

    const linuxTest = fs.existsSync('/proc/self/environ') ? test : test.skip;

    linuxTest('should refuse a link to the process environment', async () => {
      write('dist/index.js');
      link('/proc/self/environ', 'dist/function/runner-environment.bin');

      await expect(packageArtifacts()).rejects.toThrow(
        'Security error: Symbolic link \'function/runner-environment.bin\' resolves to'
      );
    });

    test('should refuse an artifacts directory that is a link out of the working directory', async () => {
      fs.rmSync(artifactsDir, { recursive: true });
      link(outsideDir, 'dist');

      await expect(packageArtifacts()).rejects.toThrow(
        `Security error: Code artifacts directory '${artifactsDir}' resolves to '${outsideDir}'`
      );
    });

    test('should accept an artifacts directory that is a link inside the working directory', async () => {
      write('build/output/index.js', 'handler');
      fs.rmSync(artifactsDir, { recursive: true });
      link('build/output', 'dist');

      const zipPath = await packageArtifacts();

      expect(readZip(zipPath)).toEqual({ 'index.js': 'handler' });
    });

    test('should refuse a link that cannot be resolved', async () => {
      write('dist/index.js');
      link('does-not-exist', 'dist/broken');

      await expect(packageArtifacts()).rejects.toThrow('Symbolic link \'broken\' cannot be resolved');
    });

    test('should refuse a link to one of its own parent directories', async () => {
      write('dist/lib/util.js');
      link('..', 'dist/lib/loop');

      await expect(packageArtifacts()).rejects.toThrow(
        'Symbolic link \'lib/loop\' points to one of its own parent directories.'
      );
    });

    test('should not write a ZIP when packaging is refused', async () => {
      write('dist/index.js');
      link(path.join(outsideDir, 'credentials'), 'dist/leak.bin');
      const writeZip = jest.fn();
      AdmZip.mockImplementationOnce(() => {
        const zip = new RealAdmZip();
        zip.writeZip = writeZip;
        return zip;
      });

      await expect(packageArtifacts()).rejects.toThrow('Security error');

      expect(writeZip).not.toHaveBeenCalled();
      expect(zipFilesLeft()).toEqual([]);
    });
  });
});
