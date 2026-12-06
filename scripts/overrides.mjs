// Re-file events whose source put them in the wrong category.
// Rules live in data/category-overrides.json: { rules: [{ title: "regex", location: "optional regex", category: "art" }] }.
export function applyCategoryOverrides(events, rules = []) {
  const res = rules.map((r) => ({ t: r.title ? new RegExp(r.title, 'i') : null, l: r.location ? new RegExp(r.location, 'i') : null, c: r.category }));
  let changed = 0;
  for (const ev of events) {
    for (const r of res) {
      if ((r.t || r.l) && (!r.t || r.t.test(ev.title)) && (!r.l || r.l.test(ev.location || '')) && ev.category !== r.c) {
        ev.category = r.c;
        changed += 1;
        break;
      }
    }
  }
  return changed;
}
