import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCategories, validateCategories, isFormula, formulaTerms, formulaText } from "../extension/src/lib/categories.js";

const doc = () => ({
  version: 2,
  groups: [
    { id: "income", name: "Income", categories: [{ id: "pay", name: "Paycheck" }] },
    { id: "food", name: "Food", categories: [{ id: "groceries", name: "Groceries" }] },
    { id: "net", name: "Net", formula: [{ sign: 1, group: "income" }, { sign: -1, group: "food" }], categories: [] },
  ],
});

test("formula groups: terms, text, validation", () => {
  const d = doc();
  assert.equal(isFormula(d.groups[2]), true);
  assert.equal(isFormula(d.groups[0]), false);
  assert.deepEqual(formulaTerms(d.groups[2], d).map((t) => [t.sign, t.group.id]), [[1, "income"], [-1, "food"]]);
  assert.equal(formulaText(d.groups[2], d), "Income − Food");
  assert.equal(formulaText({ formula: [{ sign: -1, group: "food" }] }, d), "−Food");
  assert.equal(formulaText({ formula: [] }, d), "(empty)");
  assert.doesNotThrow(() => validateCategories(d));
  assert.doesNotThrow(() => validateCategories({ ...d, groups: [...d.groups.slice(0, 2), { ...d.groups[2], formula: [] }] }), "an empty formula is allowed");

  const bad = (mutate, re) => { const x = doc(); mutate(x); assert.throws(() => validateCategories(x), re); };
  bad((x) => { x.groups[2].formula[0].group = "nope"; }, /doesn't exist/);
  bad((x) => { x.groups[2].formula.push({ sign: 1, group: "net" }); }, /itself a formula/);
  bad((x) => { x.groups[2].formula[0].sign = 2; }, /isn't \+ or −/);
  bad((x) => { x.groups[2].categories.push({ id: "c", name: "C" }); }, /can't hold categories/);
  bad((x) => { x.groups[2].formula = "income - food"; }, /bad formula/);
  bad((x) => { x.groups[2].note = "x".repeat(2001); }, /too long/);
});

test("normalize gives a formula group saved without a category list an empty one", () => {
  const d = doc();
  d.groups[2] = { id: "net", name: "Net", formula: [] };
  assert.deepEqual(normalizeCategories(d).groups[2].categories, []);
});
