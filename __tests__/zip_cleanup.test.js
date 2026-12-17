const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('@actions/core');
const { LambdaClient, UpdateFunctionCodeCommand } = require('@aws-sdk/client-lambda');
const mainModule = require('../index');
const validations = require('../validations');

jest.mock('@actions/core');
jest.mock('@aws-sdk/client-lambda');
jest.mock('@aws-sdk/client-s3');
jest.mock('@aws-sdk/client-sts');

describe('ZIP Cleanup Tests', () => {
  let sandbox;
  let tempDir;
  let send;
  let zipFilesDuringUpdate;

  const zipFilesLeft = () => fs.readdirSync(tempDir).filter((name) => name.endsWith('.zip'));

  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zip-cleanup-'));
    tempDir = path.join(sandbox, 'tmp');
    const workspace = path.join(sandbox, 'workspace');
    fs.mkdirSync(tempDir);
    fs.mkdirSync(path.join(workspace, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'dist', 'index.js'), 'handler');

    jest.spyOn(os, 'tmpdir').mockReturnValue(tempDir);
    jest.spyOn(process, 'cwd').mockReturnValue(workspace);

    jest.spyOn(validations, 'validateAllInputs').mockReturnValue({
      valid: true,
      functionName: 'test-function',
      packageType: 'Zip',
      codeArtifactsDir: 'dist',
      region: 'us-east-1',
      parsedEnvironment: {}
    });

    zipFilesDuringUpdate = null;
    send = jest.fn().mockImplementation(async (command) => {
      if (command instanceof UpdateFunctionCodeCommand) {
        zipFilesDuringUpdate = zipFilesLeft();
      }
      return {
        PackageType: 'Zip',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:test-function'
      };
    });
    LambdaClient.mockImplementation(() => ({ send }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('should remove the ZIP after a successful deployment', async () => {
    await mainModule.run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(zipFilesDuringUpdate).toHaveLength(1);
    expect(zipFilesLeft()).toEqual([]);
  });

  test('should remove the ZIP when the deployment fails', async () => {
    send.mockImplementation(async (command) => {
      if (command instanceof UpdateFunctionCodeCommand) {
        zipFilesDuringUpdate = zipFilesLeft();
        throw new Error('Update failed');
      }
      return { PackageType: 'Zip' };
    });

    await mainModule.run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Update failed'));
    expect(zipFilesDuringUpdate).toHaveLength(1);
    expect(zipFilesLeft()).toEqual([]);
  });
});
