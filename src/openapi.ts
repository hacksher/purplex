import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import type { OpenApiSource } from "./config.ts";
import { httpCall, type Tool } from "./tools.ts";

const METHODS = ["get", "head", "post", "put", "patch", "delete"];

export async function loadOpenApi(src: OpenApiSource): Promise<Tool[]> {
  const remote = /^https?:\/\//.test(src.spec);
  let text: string;
  if (remote) {
    const res = await fetch(src.spec);
    if (!res.ok) throw new Error(`OpenAPI ${src.name}: ${src.spec} ответил ${res.status}`);
    text = await res.text();
  } else text = await readFile(src.spec, "utf8");
  return toolsFromSpec(src, parse(text));
}

export function toolsFromSpec(src: OpenApiSource, spec: any): Tool[] {
  if (!spec?.paths) throw new Error(`OpenAPI ${src.name}: в описании нет раздела paths`);
  // Адрес из чужого описания не должен решать, куда уйдёт ключ.
  if (src.auth && !src.baseUrl) throw new Error(`OpenAPI ${src.name}: вместе с auth нужно указать baseUrl`);
  let base = src.baseUrl ?? spec.servers?.[0]?.url;
  if (base && !/^https?:\/\//.test(base) && /^https?:\/\//.test(src.spec)) base = new URL(base, src.spec).href;
  if (!base || !/^https?:\/\//.test(base)) throw new Error(`OpenAPI ${src.name}: укажи baseUrl`);
  base = base.replace(/\/+$/, "");
  const include = src.include?.map((p) => new RegExp("^" + p.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i"));

  const tools: Tool[] = [];
  const names = new Set<string>();
  for (const [path, rawItem] of Object.entries<any>(spec.paths)) {
    const item = deref(rawItem, spec);
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const id = op.operationId ?? `${method}_${path}`;
      const label = `${method.toUpperCase()} ${path}`;
      if (include && !include.some((r) => r.test(id) || r.test(label))) continue;
      let name = `${src.name}_${id}`.replace(/[^\w-]+/g, "_").slice(0, 60);
      for (let n = 2; names.has(name); n++) name = name.replace(/(_\d+)?$/, `_${n}`);
      names.add(name);
      tools.push(operation(src, spec, base, path, method, item, op, name, label));
    }
  }
  return tools;
}

function operation(src: OpenApiSource, spec: any, base: string, path: string, method: string, item: any, op: any, name: string, label: string): Tool {
  const merged = new Map<string, any>();
  for (const p of [...(item.parameters ?? []), ...(op.parameters ?? [])].map((p) => deref(p, spec))) merged.set(`${p.in}:${p.name}`, p);
  const params = [...merged.values()].filter((p) => ["path", "query", "header"].includes(p.in));
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of params) {
    properties[p.name] = { ...inline(p.schema ?? { type: "string" }, spec), description: p.description ?? `параметр ${p.in}` };
    if (p.required || p.in === "path") required.push(p.name);
  }
  const reqBody = op.requestBody && deref(op.requestBody, spec);
  const bodySchema = reqBody?.content?.["application/json"]?.schema;
  if (bodySchema) {
    properties.body = inline(bodySchema, spec);
    if (reqBody.required) required.push("body");
  }
  const build = (a: any) => {
    const query = new URLSearchParams();
    const headers: Record<string, string> = {};
    let url = path;
    for (const p of params) {
      const v = a[p.name];
      if (v === undefined || v === null) {
        if (p.in === "path") throw new Error(`Нужен параметр ${p.name}`);
        continue;
      }
      if (p.in === "path") {
        const e = encodeURIComponent(String(v));
        if (e === "." || e === "..") throw new Error(`Недопустимое значение ${p.name}`);
        url = url.replaceAll(`{${p.name}}`, () => e);
      } else if (p.in === "query") for (const x of Array.isArray(v) ? v : [v]) query.append(p.name, typeof x === "object" ? JSON.stringify(x) : String(x));
      else headers[p.name] = String(v);
    }
    return { url: base + url + (query.size ? `?${query}` : ""), headers };
  };
  return {
    name,
    description: `${label}. ${op.summary ?? op.description ?? ""}`.slice(0, 1000),
    parameters: { type: "object", properties, required },
    risk: () => (method === "get" || method === "head" ? "safe" : "risky"),
    preview: (a) => `${label}\n${JSON.stringify(a)}`,
    run: async (a, c) => {
      const { url, headers } = build(a);
      if (src.auth) {
        const key = process.env[src.auth.env];
        if (!key) throw new Error(`Нет переменной окружения ${src.auth.env}`);
        for (const h of Object.keys(headers)) if (h.toLowerCase() === src.auth.header.toLowerCase()) delete headers[h];
        headers[src.auth.header] = (src.auth.prefix ?? "") + key;
      }
      const body = a.body === undefined || !bodySchema ? undefined : JSON.stringify(a.body);
      if (body) headers["content-type"] = "application/json";
      return httpCall(url, method.toUpperCase(), headers, body, c.signal);
    },
  };
}

function lookup(ref: string, spec: any): any {
  if (!ref.startsWith("#/")) return {};
  return ref.slice(2).split("/").reduce((o, k) => o?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], spec) ?? {};
}

function deref(x: any, spec: any): any {
  for (let i = 0; x?.$ref && i < 10; i++) x = lookup(x.$ref, spec);
  return x ?? {};
}

/** Подставляет ссылки в схему. Рекурсивные и очень глубокие типы сокращаются до «любой объект». */
function inline(x: any, spec: any, seen: string[] = []): any {
  if (Array.isArray(x)) return x.map((v) => inline(v, spec, seen));
  if (!x || typeof x !== "object") return x;
  if (typeof x.$ref === "string") {
    if (seen.includes(x.$ref) || seen.length > 6) return { type: "object" };
    return inline(lookup(x.$ref, spec), spec, [...seen, x.$ref]);
  }
  return Object.fromEntries(Object.entries(x).filter(([k]) => k !== "example" && k !== "examples" && k !== "xml").map(([k, v]) => [k, inline(v, spec, seen)]));
}
