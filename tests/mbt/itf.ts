import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ItfBigInt {
  "#bigint": string;
}

export interface ItfVariant<Tag extends string = string, Value = unknown> {
  tag: Tag;
  value: Value;
}

export interface ItfSet<T = unknown> {
  "#set": T[];
}

export interface ItfTrace<State extends Record<string, unknown>> {
  vars: string[];
  states: State[];
}

export function itfInt(value: ItfBigInt): number {
  return Number(value["#bigint"]);
}

export function itfOptInt(value: ItfVariant<"NoneInt" | "SomeInt", unknown>): number | null {
  if (value.tag === "NoneInt") return null;
  return itfInt(value.value as ItfBigInt);
}

export function itfIntSet(value: ItfSet<ItfBigInt>): number[] {
  return value["#set"].map(itfInt).sort((a, b) => a - b);
}

export function loadItfTraces<State extends Record<string, unknown>>(
  dir: string,
  prefix: string,
): { file: string; trace: ItfTrace<State> }[] {
  const files = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".itf.json"))
    .sort();
  if (files.length === 0) {
    throw new Error(`No ITF trace files found in ${dir} matching prefix "${prefix}"`);
  }
  return files.map((file) => ({
    file,
    trace: JSON.parse(readFileSync(join(dir, file), "utf8")) as ItfTrace<State>,
  }));
}
