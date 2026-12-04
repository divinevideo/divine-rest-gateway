// Test-only. The query fixture imports this before the Worker, so it sees the
// wasm instance that the Worker and its RelayPool share.
const RealInstance = WebAssembly.Instance;
let instance;

function CapturingInstance(module, imports) {
  instance = new RealInstance(module, imports);
  return instance;
}
CapturingInstance.prototype = RealInstance.prototype;
WebAssembly.Instance = CapturingInstance;

/// The length of the table where wasm-bindgen keeps the JS values that Rust
/// holds. A slot is reused once Rust drops its value, so the table only grows
/// while held values pile up.
export function externrefSlots() {
  const table = instance?.exports.__wbindgen_externrefs;
  if (!(table instanceof WebAssembly.Table)) {
    throw new Error("the Worker's wasm module exports no __wbindgen_externrefs table");
  }
  return table.length;
}
