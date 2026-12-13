import assert from "node:assert/strict";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MoleculeView } from "./MoleculeView";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const curated = renderToStaticMarkup(
  createElement(MoleculeView, {
    smiles: "C",
    ionLabel: "[BMIM]",
    kind: "cation",
    label: "Cation",
  }),
);
assert.match(curated, /data-ion-source="curated"/);
assert.match(curated, /data-smiles="CCCCn1cc\[n\+\]\(C\)c1"/);
assert.doesNotMatch(curated, /data-smiles="C"/, "curated identity overrides a conflicting extracted SMILES");
assert.match(curated, /data-structure-state="loading"/);
assert.match(curated, /Loading structure…/);
assert.match(curated, /data-testid="loading-structure-cation"/);
assert.doesNotMatch(curated, /Structure not verified|Structure display failed|Structure unavailable/, "initial asynchronous drawing is not a verification or rendering failure");

const iodide = renderToStaticMarkup(
  createElement(MoleculeView, { ionLabel: "[I]", kind: "anion", label: "Anion" }),
);
assert.match(iodide, /data-testid="monatomic-ion-anion"/);
assert.match(iodide, /aria-label="I− ion"/);
assert.match(iodide, /data-structure-state="ready"/);
assert.doesNotMatch(iodide, /Loading structure/);

const unknown = renderToStaticMarkup(
  createElement(MoleculeView, { ionLabel: "[PET]", kind: "cation", label: "Cation" }),
);
assert.match(unknown, /data-ion-source="unresolved"/);
assert.match(unknown, /data-testid="unverified-structure-cation"/);
assert.match(unknown, /data-structure-state="missing"/);
assert.match(unknown, /Structure unavailable/);
assert.doesNotMatch(unknown, /Loading structure|Structure display failed/);
assert.doesNotMatch(unknown, /molecule-placeholder/, "unknown ions must not receive an invented molecular skeleton");

const raw = renderToStaticMarkup(
  createElement(MoleculeView, { ionLabel: "custom ion", smiles: "CC[NH3+]", kind: "cation", label: "Cation" }),
);
assert.match(raw, /data-ion-source="record"/);
assert.match(raw, /data-structure-state="loading"/);
assert.doesNotMatch(raw, /Structure display failed|Structure unavailable/);

for (const [ionLabel, kind, smiles] of [
  ["[C3C1pyrr]", "cation", "CCC[N+]1(C)CCCC1"],
  ["[C4 mpyrr]", "cation", "CCCC[N+]1(C)CCCC1"],
  ["[FSA]", "anion", "[N-](S(=O)(=O)F)S(=O)(=O)F"],
] as const) {
  const markup = renderToStaticMarkup(createElement(MoleculeView, { ionLabel, kind, label: kind }));
  assert.ok(markup.includes(`data-smiles="${smiles}"`), `${ionLabel} obtains an actual source-verified structure`);
  assert.match(markup, /data-structure-state="loading"/);
  assert.doesNotMatch(markup, /no verified SMILES/);
}

console.log("MoleculeView structure-safety tests passed");
