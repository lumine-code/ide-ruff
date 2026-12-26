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
    main.treeViewSelection = {
      getSelectionSnapshot: () => ({ count: 0 }),
      selectedPaths: mock.fn(),
    };
    assert.equal(available("lint-selected"), false);
    main.treeViewSelection.getSelectionSnapshot = () => ({ count: 1 });
    assert.equal(available("lint-selected"), true);
    assert.equal(main.treeViewSelection.selectedPaths.mock.callCount(), 0);
    main.projectScanner = { controller: true, dispose() {} };
    assert.equal(available("lint-projects"), false);
    main.projectScanner = null;
    main.scanDelegate = null;
    target.remove();
    await lumine.packages.deactivatePackage("ide-ruff");
  });
});
