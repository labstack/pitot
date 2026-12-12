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

  it("uses the time covered by rollup buckets for request and call rates", () => {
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

    const { nodes, edges } = serviceMapModel(frame, { from_ms: 30_000, to_ms: 150_000 });
    expect(nodes[0].request_rate).toBe(2);
    expect(edges[0].request_rate).toBe(1);
  });
});
