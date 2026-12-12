import { percent } from "../format";
import type { Cell, Frame, PanelResult, Status } from "./types";

export const healthGlyph: Record<string, string> = { healthy: "●", degraded: "■", unhealthy: "◆", unknown: "○" };
type ServiceIdentity = { id: string; name: string; namespace: string; service: string };
export type ServiceNode = ServiceIdentity & { health: string; requests: number | null; p95_ms: number | null; error_rate: number | null; request_rate: number | null };
export type ServiceEdge = { id: string; caller: string; callee: string; edge_type: string; calls: number; average_ms: number | null; error_rate: number; request_rate: number | null; status: Status | null };
export type ServiceGraph = { nodes: ServiceNode[]; edges: ServiceEdge[] };
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function serviceIdentity(namespace: string, service: string): ServiceIdentity {
  const segment = encodeURIComponent(service);
  return {
    namespace, service,
    id: namespace ? `${encodeURIComponent(namespace)}/${segment}` : segment,
    name: namespace ? `${namespace}/${service}` : service,
  };
}

/** Pure graph/metric model. The host owns Dagre and rendering; no layout packages here.
 * Frame error rates are percentages: observability's 1% degraded / 5% unhealthy. */
export function serviceMapModel(frame: Frame, window: Pick<PanelResult, "from_ms" | "to_ms" | "fresh_to_ms"> = {}): ServiceGraph {
  const index = new Map(frame.columns.map((c, i) => [c.name, i]));
  const cell = (name: string, row: number) => frame.values[index.get(name) ?? -1]?.[row];
  const text = (name: string, row: number) => String(cell(name, row) ?? "");
  const num = (name: string, row: number) => { const n = cell(name, row); return typeof n === "number" && Number.isFinite(n) ? n : null; };
  // Rollup counts include minute buckets whose starts fall inside the window.
  const firstBucket = window.from_ms === undefined ? undefined : Math.ceil(window.from_ms / 60_000) * 60_000;
  const coveredEnd = window.to_ms === undefined ? undefined : Math.min(window.to_ms, window.fresh_to_ms ?? window.to_ms);
  const seconds = firstBucket !== undefined && coveredEnd !== undefined ? (coveredEnd - firstBucket) / 1000 : 0;
  const rate = (count: number | null) => seconds > 0 && count !== null ? count / seconds : null;
  const nodes = new Map<string, ServiceNode>(); const edges: ServiceEdge[] = [];
  for (let r = 0; r < frame.rows; r++) {
    const namespace = text("namespace", r);
    if (text("kind", r) === "node") {
      const identity = serviceIdentity(namespace, text("service", r));
      const requests = num("requests", r);
      nodes.set(identity.id, { ...identity, health: text("health", r) || "unknown", requests, p95_ms: num("p95_ms", r), error_rate: num("error_rate", r), request_rate: rate(requests) });
    } else if (text("kind", r) === "edge") {
      const endpoints = [serviceIdentity(namespace, text("caller", r)), serviceIdentity(namespace, text("callee", r))];
      for (const identity of endpoints) {
        if (!nodes.has(identity.id)) nodes.set(identity.id, { ...identity, health: "unknown", requests: null, p95_ms: null, error_rate: null, request_rate: null });
      }
      const [caller, callee] = endpoints.map(endpoint => endpoint.id);
      const edge_type = text("edge_type", r), calls = num("calls", r) ?? 0, error_rate = num("error_rate", r) ?? 0;
      edges.push({ id: JSON.stringify([caller, callee, edge_type]), caller, callee, edge_type, calls, average_ms: num("average_ms", r), error_rate, request_rate: rate(calls), status: error_rate >= 5 ? "bad" : error_rate >= 1 ? "warn" : null });
    }
  }
  return { nodes: [...nodes.values()].sort((a, b) => order(a.id, b.id)), edges: edges.sort((a, b) => order(a.id, b.id)) };
}

/** Q4: error-rate evidence uses Wilson's 95% lower bound, n >= 20.
 * Unsupported rows follow supported ones in descending sample count. */
export function worstHealthServices(rows: Record<string,Cell>[]) {
  const number=(value:Cell|undefined)=>typeof value==="number"&&Number.isFinite(value)?value:null;
  const wilson=(rate:number,n:number)=>{
    const p=Math.max(0,Math.min(1,rate/100)),z2=3.8416;
    return Math.max(0,(p+z2/(2*n)-1.96*Math.sqrt(p*(1-p)/n+z2/(4*n*n)))/(1+z2/n));
  };
  return rows.filter(r=>typeof r.service==="string").map(r=>{
    const n=Math.max(0,number(r.requests)??0),error=number(r.error_rate);
    const eligible=n>=20&&error!==null;
    return {...serviceIdentity(String(r.namespace??""),String(r.service)),health:String(r.health??"unknown"),n,eligible,errorRate:error,
      requests:number(r.requests),requestErrors:number(r.request_errors),p95:number(r.p95_ms),
      score:eligible?wilson(error!,n):0,metric:error!==null?percent(error / 100):"—"};
  }).sort((a,b)=>Number(b.eligible)-Number(a.eligible)||(a.eligible?b.score-a.score:0)||b.n-a.n||order(a.id,b.id)).slice(0,4);
}
