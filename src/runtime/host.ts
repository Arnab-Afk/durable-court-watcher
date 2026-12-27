import type { Context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";

export interface HostWriter {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
}
