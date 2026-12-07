/**
 * Person identity - one human, one key, one label.
 *
 * WHY THIS EXISTS
 * ---------------
 * Transaction rows store a *snapshot* of a person's name as free text
 * (`cashier_name`, `created_by_name`, `employee_name`, ...). Over time the same
 * person shows up under several spellings: their short display name
 * ("Sheillah K"), their full name ("Sheillah Kukundakwe"), their email
 * ("sheillahkukunda21@gmail.com"), or a casing/whitespace variant. Grouping by
 * the raw string splits one person into several entries in reports, filters,
 * receipts and staff statistics.
 *
 * The fix is one resolver, used everywhere:
 *   - a row that carries an id resolves to that id (exact, never guessed);
 *   - otherwise the text is matched against the employee register by email,
 *     exact name, or unique token prefix ("Sheillah K" -> "Sheillah Kukundakwe");
 *   - a match is only accepted when it is UNIQUE - two people named "John K"
 *     are never merged by guesswork;
 *   - the label is always the register's current display name, so renaming a
 *     person once updates every historical row.
 *
 * `AppLayout` loads the directory into the active slot (the same pattern as
 * `setActiveNumberFormat`), and `mappers.ts` resolves name snapshots as rows are
 * read - so every screen, export, receipt and PDF gets the same answer without
 * each one re-implementing the matching.
 */

export type PersonRecord = {
  id: string;
  /** Working/display name - what the app shows. */
  name?: string | null;
  /** Legal/formal name. */
  fullName?: string | null;
  username?: string | null;
  email?: string | null;
};

export type PersonDirectory = {
  /** Stable identity key for a raw name plus an optional id. */
  key(raw: string | null | undefined, id?: string | null): string;
  /** Current register label for a key. */
  label(key: string): string;
  /** True when the key is a registered person. */
  known(key: string): boolean;
  /** Convenience: the one label for a raw name. */
  name(raw: string | null | undefined, id?: string | null): string;
  /** True when both spellings resolve to the same person. */
  same(a: string | null | undefined, b: string | null | undefined): boolean;
};

/** Sentinel stored in the alias index when two people share a spelling. */
const AMBIGUOUS = "\u0000ambiguous";

type Entry = {
  id: string;
  label: string;
  /** Token lists of every registered spelling (display, full, username). */
  tokenLists: string[][];
};

/** Trim and collapse whitespace. Never returns null. */
export function personText(value: string | null | undefined): string {
  return (value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
}

/** Lowercase words with punctuation removed: "Sheillah  K." -> ["sheillah","k"]. */
function personTokens(value: string | null | undefined): string[] {
  return personText(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** The address when the text is an email, else "". */
function emailOf(value: string | null | undefined): string {
  const text = personText(value).toLowerCase();
  return text.includes("@") ? text : "";
}

/** Local part with dots/spaces removed, so "a.b" and "a b" meet. */
function localKey(value: string): string {
  return personTokens(value).join("");
}

/**
 * Is `short` a plausible abbreviation of `long`?
 * "Sheillah K" -> ["Sheillah","Kukundakwe"]: a surname initial is allowed,
 * the first name must match exactly (or be a real 3+ letter abbreviation).
 * Never used alone to merge - the caller requires a unique candidate.
 */
function isShortFor(short: string[], long: string[]): boolean {
  if (short.length > long.length) return false;
  return short.every((token, i) => {
    const target = long[i];
    if (token === target) return true;
    if (i === 0) {
      return (
        short.length === 1 && token.length >= 3 && target.startsWith(token)
      );
    }
    return target.startsWith(token);
  });
}

export function buildPersonDirectory(
  people: readonly PersonRecord[] = []
): PersonDirectory {
  const byId = new Map<string, Entry>();
  /** Exact spelling (tokens joined) -> id, or AMBIGUOUS. */
  const alias = new Map<string, string>();
  /** Email local part (compact) -> id, or AMBIGUOUS. */
  const byLocalPart = new Map<string, string>();
  /** First token -> every person whose registered name starts with it. */
  const byFirstToken = new Map<string, Set<string>>();
  /** First spelling seen for an unregistered name, kept for display. */
  const fallbackLabel = new Map<string, string>();

  const claim = (index: Map<string, string>, key: string, id: string) => {
    if (!key) return;
    const prev = index.get(key);
    if (prev && prev !== id) index.set(key, AMBIGUOUS);
    else index.set(key, id);
  };

  for (const person of people) {
    const id = person?.id;
    if (!id || byId.has(id)) continue;

    const label =
      personText(person.name) ||
      personText(person.fullName) ||
      personText(person.username) ||
      personText(person.email) ||
      "Unknown";
    const entry: Entry = { id, label, tokenLists: [] };
    byId.set(id, entry);

    for (const raw of [person.name, person.fullName, person.username]) {
      const tokens = personTokens(raw);
      if (!tokens.length) continue;
      entry.tokenLists.push(tokens);
      claim(alias, tokens.join(" "), id);
      if (!byFirstToken.has(tokens[0])) byFirstToken.set(tokens[0], new Set());
      byFirstToken.get(tokens[0])!.add(id);
    }

    const email = emailOf(person.email);
    if (email) {
      claim(alias, email, id);
      const local = localKey(email.split("@")[0]);
      if (local) claim(byLocalPart, local, id);
    }
  }

  const resolveId = (raw: string | null | undefined): string | null => {
    const text = personText(raw);
    if (!text) return null;

    const email = emailOf(text);
    if (email) {
      const exact = alias.get(email);
      if (exact) return exact === AMBIGUOUS ? null : exact;
      const local = byLocalPart.get(localKey(email.split("@")[0]));
      return local && local !== AMBIGUOUS ? local : null;
    }

    const tokens = personTokens(text);
    if (!tokens.length) return null;

    const joined = tokens.join(" ");
    const exact = alias.get(joined);
    if (exact) return exact === AMBIGUOUS ? null : exact;

    const local = tokens.length === 1 ? byLocalPart.get(tokens[0]) : undefined;
    if (local) return local === AMBIGUOUS ? null : local;

    const candidates = new Set<string>();
    for (const id of byFirstToken.get(tokens[0]) ?? []) {
      const entry = byId.get(id);
      if (!entry) continue;
      if (
        entry.tokenLists.some(
          (list) => isShortFor(tokens, list) || isShortFor(list, tokens)
        )
      ) {
        candidates.add(id);
      }
    }
    return candidates.size === 1 ? [...candidates][0] : null;
  };

  const key = (
    raw: string | null | undefined,
    id?: string | null
  ): string => {
    if (id && byId.has(id)) return `id:${id}`;
    const resolved = resolveId(raw);
    if (resolved) return `id:${resolved}`;
    const text = personText(raw);
    const normalised = text.toLowerCase() || "unknown";
    if (text && !fallbackLabel.has(normalised)) {
      fallbackLabel.set(normalised, text);
    }
    return `name:${normalised}`;
  };

  const label = (k: string): string => {
    if (k.startsWith("id:")) {
      const id = k.slice(3);
      return byId.get(id)?.label ?? id;
    }
    const text = k.slice(5);
    return fallbackLabel.get(text) ?? text;
  };

  return {
    key,
    label,
    known: (k) => k.startsWith("id:") && byId.has(k.slice(3)),
    name: (raw, id) => label(key(raw, id)),
    same: (a, b) => {
      if (!personText(a) || !personText(b)) return false;
      return key(a) === key(b);
    },
  };
}

/* ------------------------------------------------------------------------- *
 * Active directory - set once by AppLayout, read anywhere (same pattern as
 * setActiveNumberFormat in lib/numberFormat).
 * ------------------------------------------------------------------------- */

let activeDirectory: PersonDirectory = buildPersonDirectory([]);
let activeSource: readonly PersonRecord[] | null = null;

/** Install the register for the current session. Cheap when unchanged. */
export function setActivePersonDirectory(
  people: readonly PersonRecord[] | null | undefined
): PersonDirectory {
  if (!Array.isArray(people)) return activeDirectory;
  if (people !== activeSource) {
    activeSource = people;
    activeDirectory = buildPersonDirectory(people);
  }
  return activeDirectory;
}

export function getActivePersonDirectory(): PersonDirectory {
  return activeDirectory;
}

/** One label for a raw snapshot name (and optional id). "" when there is nothing to show. */
export function personLabel(
  raw: string | null | undefined,
  id?: string | null
): string {
  const directory = activeDirectory;
  const text = personText(raw);
  if (!text && !(id && directory.known(`id:${id}`))) return "";
  return directory.label(directory.key(raw, id));
}

/** One identity key for a raw snapshot name (and optional id). */
export function personKey(
  raw: string | null | undefined,
  id?: string | null
): string {
  return activeDirectory.key(raw, id);
}

/** True when two spellings are the same person in the active register. */
export function samePerson(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  return activeDirectory.same(a, b);
}
