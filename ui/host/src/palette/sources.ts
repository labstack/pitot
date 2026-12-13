import { useQueries, useQuery } from "@tanstack/react-query";
import { schemaQuery } from "../alerts/api";

/** Read service names from each namespace's own schema, preserving the pairing. */
export function usePaletteServices(enabled: boolean) {
  const catalog = useQuery({ ...schemaQuery(), enabled, staleTime: 60_000 });
  const namespaces = catalog.data?.namespaces ?? [];
  const schemas = useQueries({ queries: namespaces.map(namespace => ({
    ...schemaQuery(namespace), enabled, staleTime: 60_000,
  })) });

  return {
    items: namespaces.flatMap((namespace, index) => (schemas[index].data?.services ?? []).map(service => ({ namespace, service }))),
    pending: catalog.isPending || schemas.some(schema => schema.isPending),
    error: catalog.isError || schemas.some(schema => schema.isError),
  };
}

export function serviceSearch(namespace: string, service: string) {
  const quoted = (value: string) => `"${value.replaceAll('"', '""')}"`;
  return { v: "1", q: `namespace:${quoted(namespace)}`, service };
}

export function traceSearch(traceID: string, now = Date.now()) {
  const to = new Date(now).toISOString();
  const from = new Date(now - 24 * 60 * 60_000).toISOString();
  return {
    v: "1",
    drill: { panel_id: "search", kind: "traces", from, to, window_from: from, window_to: to, dimensions: {}, trace_id: traceID },
  };
}
