const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Ruff selected scan ownership", () => {
  it("does not report a stale selection after the project scanner is disposed", async (t) => {
    const ProjectScanner = require("../../lib/project-scanner");
    const scanner = new ProjectScanner({});
    let finishSelection;
    const selectedScanItemsResult = new Promise((resolve) => (finishSelection = resolve));
    t.mock.method(scanner, "selectedScanItems", () => selectedScanItemsResult);
    t.mock.method(lumine.notifications, "addWarning", () => {});

    const scanning = scanner.runSelectedScan();
    scanner.dispose();
    finishSelection([]);
    await scanning;

    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });
});
