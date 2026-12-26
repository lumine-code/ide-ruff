const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("ide-ruff initialization cleanup", () => {
  let pack;

  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded("ide-ruff"))
      await lumine.packages.unloadPackage("ide-ruff", { serialize: false });
    pack = lumine.packages.loadPackage("ide-ruff");
    pack.initializeForExternalUse("workspace restoration");
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("ide-ruff"))
      await lumine.packages.unloadPackage("ide-ruff", { serialize: false });
  });

  it("deactivates before activation and can activate again", async () => {
    const scope = pack.lifecycleContext.subscriptions;
    assert.equal(pack.mainActivationStarted, false);
    await assert.doesNotReject(pack.deactivate());
    assert.equal(scope.disposed, true);
    pack = await lumine.packages.activatePackage("ide-ruff");
    assert.equal(pack.mainActivated, true);
    assert.notEqual(pack.lifecycleContext.subscriptions, scope);
  });

  it("unloads before activation starts", async () => {
    assert.equal(pack.mainInitialized, true);
    assert.equal(pack.mainActivationStarted, false);
    await assert.doesNotReject(lumine.packages.unloadPackage("ide-ruff", { serialize: false }));
    assert.equal(lumine.packages.isPackageLoaded("ide-ruff"), false);
  });
});
