import type { Context } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";

export interface HostWriter {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
}

export interface BindableWriter extends HostWriter {
  /** Points the writer at an open Harness. Call before `resume()`. */
  bind(writer: HostWriter): void;
}

/** A HostWriter the runner binds after the Harness opens, as the design requires. */
export function createBindableWriter(): BindableWriter {
  let bound: HostWriter | undefined;
  return {
    bind(writer) {
      bound = writer;
    },
    commit(change, context) {
      if (bound === undefined) throw new Error("Host writer is not bound");
      return bound.commit(change, context);
    },
  };
}
