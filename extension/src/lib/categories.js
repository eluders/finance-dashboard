// Category taxonomy: ordered groups, each with ordered categories.
//   categories.json v2: { version: 2, groups: [{ id, name, color?, sectionBreak?, note?, formula?, categories: [{ id, name, archivedFrom?, note?, formula? }] }] }
// A formula group (`formula: [{ sign: 1 | -1, group: <regular group id> }]`) holds no categories: on the
// Summary its row is the signed sum of those groups' totals (e.g. Income + Bills − Savings). It sits in
// the same list as the regular groups, so it's ordered, colored and section-broken the same way.
// A formula category (`formula: [{ sign: 1 | -1, category: <regular category id> }]`, in a regular group)
// holds no transactions: on the Summary its row is the signed sum of those categories' amounts, each as its
// own row shows it, put in its group's direction (money received in a money-in group like Income, money
// spent otherwise), and it counts in its group like any category. E.g. "Work investments" in Investments
// = the 401k contributions filed elsewhere. Never offered in dropdowns, filters or to the AI.
// archivedFrom ("YYYY-MM") retires a category from that month on: earlier months still show it, later
// months show it grayed out, and transactions still in it from then on are flagged for reassigning.
// pages (optional): [{ id, name, categories: [category id], formulas?: [formula group id] }]: the
// user's own Summary pages (e.g. one per person), each showing only the ticked categories (and formula rows).
// Category ids are stable (renames don't touch transactions). v1 (flat list with `group`) is migrated on read.
//
// Built-in "Archive" (id "archive"): not part of the user's groups. Archived transactions are hidden
// from the summary and from the transaction list unless the list is filtered to Archive.
export const ARCHIVE_ID = "archive";
export const ARCHIVE = { id: ARCHIVE_ID, name: "Archive", groupId: ARCHIVE_ID, groupName: "Archive" };

export function normalizeCategories(doc) {
  if (doc?.version === 2 && Array.isArray(doc.groups)) {
    for (const g of doc.groups) {
      delete g.side; // left over from the retired Minimize/Maximize split
      if (!Array.isArray(g.categories)) g.categories = [];
    }
    return doc;
  }
  const groups = [];
  const byName = new Map();
  for (const c of doc?.categories || []) {
    const gname = c.group || "Other";
    if (!byName.has(gname)) {
      const g = { id: uniqueId(gname, groups.map((x) => x.id)), name: gname, categories: [] };
      byName.set(gname, g);
      groups.push(g);
    }
    byName.get(gname).categories.push({ id: c.id, name: c.name });
  }
  return { version: 2, groups };
}

/** id -> { id, name, groupId, groupName } */
export function categoryIndex(doc) {
  const m = new Map();
  for (const g of doc?.groups || []) for (const c of g.categories) m.set(c.id, { ...c, groupId: g.id, groupName: g.name });
  m.set(ARCHIVE_ID, ARCHIVE);
  return m;
}

export const isFormula = (g) => Array.isArray(g?.formula);

/** The formula's terms with their groups looked up (terms naming a missing group are dropped). */
export function formulaTerms(g, doc) {
  const byId = new Map((doc?.groups || []).filter((x) => !isFormula(x)).map((x) => [x.id, x]));
  return (g?.formula || []).map((t) => ({ sign: t.sign < 0 ? -1 : 1, group: byId.get(t.group) })).filter((t) => t.group);
}

export const isFormulaCat = (c) => Array.isArray(c?.formula);

/** A formula category's terms with their categories looked up (missing or formula categories are dropped). */
export function catFormulaTerms(c, doc) {
  const byId = new Map((doc?.groups || []).filter((g) => !isFormula(g)).flatMap((g) => g.categories.filter((x) => !isFormulaCat(x)).map((x) => [x.id, x])));
  return (c?.formula || []).map((t) => ({ sign: t.sign < 0 ? -1 : 1, cat: byId.get(t.category) })).filter((t) => t.cat);
}

/** "Eli 401k + Julia work investments" */
export function catFormulaText(c, doc) {
  return catFormulaTerms(c, doc).map((t, i) => `${t.sign < 0 ? (i ? "− " : "−") : i ? "+ " : ""}${t.cat.name}`).join(" ") || "(empty)";
}

/** Categories a transaction can be put in (formula categories hold none). */
export const realCategories = (g) => g.categories.filter((c) => !isFormulaCat(c));

/** "Income + Bills − Savings" */
export function formulaText(g, doc) {
  return formulaTerms(g, doc).map((t, i) => `${t.sign < 0 ? (i ? "− " : "−") : i ? "+ " : ""}${t.group.name}`).join(" ") || "(empty)";
}

/** Is category `c` archived at `date` ("YYYY-MM-DD" or "YYYY-MM")? */
export function archivedAt(c, date) {
  return !!(c?.archivedFrom && date && String(date).slice(0, 7) >= c.archivedFrom);
}

export function uniqueId(name, taken) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "cat";
  const set = new Set(taken);
  let id = base, i = 2;
  while (set.has(id)) id = `${base}_${i++}`;
  return id;
}

/** Throws if the taxonomy is malformed (duplicate ids, blank names). */
export function validateCategories(doc) {
  if (doc?.version !== 2 || !Array.isArray(doc.groups)) throw new Error("Bad categories document.");
  const ids = new Set();
  const regular = new Set(doc.groups.filter((g) => !isFormula(g)).map((g) => g.id));
  const realCats = new Set(doc.groups.flatMap((g) => g.categories || []).filter((c) => !isFormulaCat(c)).map((c) => c.id));
  for (const g of doc.groups) {
    if (!g.name?.trim()) throw new Error("Every group needs a name.");
    if (g.color != null && !/^#[0-9a-f]{6}$/i.test(g.color)) throw new Error(`Group "${g.name}" has a bad color "${g.color}".`);
    if (g.note != null && (typeof g.note !== "string" || g.note.length > 2000)) throw new Error(`The note on "${g.name}" is too long (2000 characters max).`);
    if (!Array.isArray(g.categories)) throw new Error(`Group "${g.name}" has no category list.`);
    if (g.formula != null) {
      if (!isFormula(g)) throw new Error(`Formula group "${g.name}" has a bad formula.`);
      if (g.categories.length) throw new Error(`Formula group "${g.name}" can't hold categories.`);
      for (const t of g.formula) {
        if (t?.sign !== 1 && t?.sign !== -1) throw new Error(`Formula group "${g.name}" has a term that isn't + or −.`);
        if (!regular.has(t.group)) throw new Error(`Formula group "${g.name}" uses a group that doesn't exist (or is itself a formula).`);
      }
    }
    for (const c of g.categories) {
      if (!c.name?.trim()) throw new Error(`A category in "${g.name}" has no name.`);
      if (ids.has(c.id)) throw new Error(`Duplicate category id ${c.id}.`);
      if (c.archivedFrom != null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(c.archivedFrom)) throw new Error(`"${c.name}" has a bad archive month "${c.archivedFrom}".`);
      if (c.note != null && (typeof c.note !== "string" || c.note.length > 2000)) throw new Error(`The note on "${c.name}" is too long (2000 characters max).`);
      if (c.id === ARCHIVE_ID) throw new Error(`"${c.name}" uses the id reserved for the built-in Archive.`);
      if (c.formula != null) {
        if (!isFormulaCat(c)) throw new Error(`Formula category "${c.name}" has a bad formula.`);
        for (const t of c.formula) {
          if (t?.sign !== 1 && t?.sign !== -1) throw new Error(`Formula category "${c.name}" has a term that isn't + or −.`);
          if (!realCats.has(t.category)) throw new Error(`Formula category "${c.name}" uses a category that doesn't exist (or is itself a formula).`);
        }
      }
      ids.add(c.id);
    }
  }
  if (doc.pages != null) {
    if (!Array.isArray(doc.pages)) throw new Error("Bad page list.");
    const pids = new Set();
    for (const p of doc.pages) {
      if (typeof p?.id !== "string" || !p.id || pids.has(p.id)) throw new Error("Every page needs its own id.");
      if (typeof p.name !== "string" || !p.name.trim()) throw new Error("Every page needs a name.");
      if (!Array.isArray(p.categories) || p.categories.some((x) => typeof x !== "string")) throw new Error(`Page "${p.name}" has a bad category list.`);
      if (p.formulas != null && (!Array.isArray(p.formulas) || p.formulas.some((x) => typeof x !== "string"))) throw new Error(`Page "${p.name}" has a bad formula list.`);
      pids.add(p.id);
    }
  }
  return doc;
}
