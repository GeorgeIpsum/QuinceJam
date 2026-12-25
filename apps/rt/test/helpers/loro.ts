import { LoroDoc } from "loro-crdt/web";
import { ensureLoro } from "../../src/sync/loro-wasm";

export function newDoc(peer: number): LoroDoc {
  ensureLoro();
  const doc = new LoroDoc();
  doc.setPeerId(BigInt(peer));
  return doc;
}

/** Appends to the text container "t" and returns the update that holds only this edit. */
export function edit(doc: LoroDoc, text: string): Uint8Array {
  const from = doc.oplogVersion();
  const container = doc.getText("t");
  container.insert(container.length, text);
  doc.commit();
  return doc.export({ mode: "update", from });
}

export function textOf(parts: Uint8Array[]): string {
  ensureLoro();
  const doc = new LoroDoc();
  doc.importBatch(parts);
  return doc.getText("t").toString();
}
