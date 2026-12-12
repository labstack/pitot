import { serviceMapModel } from "./rollups";
import type { Frame } from "./types";

describe("serviceMapModel", () => {
  it("keeps nodes with the same service in different namespaces separate", () => {
    const frame: Frame = {
      columns: ["kind", "namespace", "service", "health"].map(name => ({
        name, type: "string", role: "dimension",
      })),
      values: [["node", "node"], ["monk", "orbit"], ["server", "server"], ["degraded", "healthy"]],
      rows: 2,
    };

    expect(serviceMapModel(frame).nodes.map(node => [node.id, node.health])).toEqual([
      ["monk/server", "degraded"],
      ["orbit/server", "healthy"],
    ]);
  });
});
