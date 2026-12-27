const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
describe("ide-ruff scan availability", () => {
  it("reads roots, service and passive tree selection without starting a scan", async (t) => {
    const main = (await lumine.packages.activatePackage("ide-ruff")).mainModule;

    attachToDOM(lumine.workspace.getElement());
    const target = document.createElement("div");
    target.className = "tree-view";
    lumine.workspace.getElement().appendChild(target);
    const available = (action) => lumine.commands.canDispatch(target, "ide-ruff:" + action);
    const getPathsResult = [];
    const roots = t.mock.method(lumine.project, "getPaths", () => getPathsResult);
    main.scanDelegate = null;
    assert.equal(available("lint-projects"), false);
    main.scanDelegate = {};
    const result = ["/project"];
    roots.mock.mockImplementation(() => result);
    assert.equal(available("lint-projects"), true);
    const selection = {
      getSelectionSnapshot: () => ({ count: 0 }),
      selectedPaths: mock.fn(),
    };
    const registration = lumine.packages.serviceHub.provide(
      "tree-view.selection",
      "1.0.0",
      selection,
    );
    t.after(() => registration.dispose());
    assert.equal(available("lint-selected"), false);
    selection.getSelectionSnapshot = () => ({ count: 1 });
    assert.equal(available("lint-selected"), true);
    assert.equal(selection.selectedPaths.mock.callCount(), 0);
    registration.dispose();
    assert.equal(available("lint-selected"), false);
    main.projectScanner = { controller: true, dispose() {} };
    assert.equal(available("lint-projects"), false);
    main.projectScanner = null;
    main.scanDelegate = null;
    target.remove();
    await lumine.packages.deactivatePackage("ide-ruff");
  });
});
