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

  it.each([
    [undefined, 2, 1],
    [120_000, 3, 1.5],
    [180_000, 2, 1],
    [60_000, null, null],
  ])("uses the covered seconds for request and call rates with freshness %s", (fresh_to_ms, requestRate, callRate) => {
    const frame: Frame = {
      columns: [
        ...["kind", "service", "caller", "callee"].map(name => ({
          name, type: "string" as const, role: "dimension" as const,
        })),
        { name: "requests", type: "number", role: "measure" },
        { name: "calls", type: "number", role: "measure" },
      ],
      values: [["node", "edge"], ["api", ""], ["", "api"], ["", "db"], [180, null], [null, 90]],
      rows: 2,
    };

    const window = { from_ms: 30_000, to_ms: 150_000, fresh_to_ms };
    const { nodes, edges } = serviceMapModel(frame, window);
    expect(nodes[0].request_rate).toBe(requestRate);
    expect(edges[0].request_rate).toBe(callRate);
  });
});
